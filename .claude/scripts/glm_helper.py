#!/usr/bin/env python3
"""GLM helper: Claude Code on the GLM Coding Plan of the owner, and the credits of that plan (owner 08.12).

Commands:
  quota [--log LABEL [--size N]]
                               5-hour and weekly credits, reset times (MSK), peak flag. --log also writes the
                               snapshot (and the job size, e.g. diff chars) to ~/.local/state/taibe/glm/quota.jsonl.
  can [--kind pr] [--need N | --size CHARS] [--peak-ok]
                               exit 0 if the plan has the credits for one job, 3 if not (the reason and the reset time
                               go to stderr). Need: N; with --size: credits per 1000 chars learned from the ledger
                               (need_of); else the median job; x3 in peak hours. A batch kind (pr) does not start in
                               peak hours without --peak-ok. Quota unknown (network, no key, new answer shape): exit 0
                               and a note — the gate is advisory; the review still stops on the quota error 1308.
  cost [--kind pr]             credits per finished job: count, median, max, credits per 1000 chars.
  launch [claude args]         check the credits, prepare ~/.claude-glm, run `claude` on GLM in the current folder;
                               after it, put back .claude/settings.json if the run only re-serialized it.

Key: env ZAI_CODING_API_KEY, env ZAI_API_KEY, Keychain (infra/scripts/dev-ai/mcp-secret.sh), <host>/.continue/.env.
The key goes only to curl stdin and to the env of `claude`; it is never printed and never put in argv.
Own config dir (CLAUDE_CONFIG_DIR): GLM transcripts stay out of ~/.claude/projects (Nerve prices that folder as Claude
spend) and the claude.ai login of the owner is not touched. Shared by links: SHARED and the auto-memory of the project.
Plan numbers (docs.z.ai/devpack): credits per 5 hours and per week; GLM-5.3 costs 3x in peak hours (Mon-Fri
14:00-18:00 UTC+8), Flash 0.4x off-peak. Quota endpoint: not documented, verified 08.12 (unit 3 = 5 hours, 6 = week).
"""
import datetime as dt
import json
import os
import re
import statistics
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
LAYER = HERE.parent.parent
QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit"
BASE_URL = "https://api.z.ai/api/anthropic"
MODEL, FAST_MODEL = "glm-5.3", "glm-5.3-flash"
# Claude Code does not know glm-5.3 and assumes a 1M window: the context would not compact and every turn would resend
# all of it. A turn costs credits by its input size, so the small window is also the cheap one.
COMPACT_WINDOW = 128000
GLM_DIR = Path(os.environ.get("GLM_CLAUDE_DIR", "~/.claude-glm")).expanduser()
MAIN_DIR = Path("~/.claude").expanduser()
LEDGER = Path(os.environ.get("GLM_LEDGER", "~/.local/state/taibe/glm/quota.jsonl")).expanduser()
CARD = LAYER / "process/prompts/GLM-HELPER.md"
MSK = dt.timezone(dt.timedelta(hours=3))
PEAK_UTC = (6, 10)  # 14:00-18:00 UTC+8 = 06:00-10:00 UTC = 09:00-13:00 MSK, Mon-Fri
BATCH_KINDS = ("pr",)
DEFAULT_NEED = {"pr": 300}  # no size known
DEFAULT_RATE = 11.0  # credits per 1000 diff chars of a PR review, 4 lenses; 08.12 #617: 451 for 41 084 chars
PEAK_FACTOR = 3  # GLM-5.3 in peak hours
RESERVE = 0.10  # share of the 5-hour credits that a batch leaves to the interactive helper
SHARED = ("CLAUDE.md", "rules", "skills", "hooks", "plugins", "agents", "commands", "keybindings.json")
COPIED = ("settings.json",)  # a copy on each launch: a write of the GLM session (permissions, hooks) stays in its dir
TIMEOUT_S = 20
KEEP_TOP = ("hasCompletedOnboarding", "lastOnboardingVersion", "mcpServers", "installMethod", "theme",
            "shiftEnterKeyBindingInstalled", "optionAsMetaKeyInstalled", "migrationVersion")
KEEP_PROJECT = ("allowedTools", "mcpServers", "enabledMcpjsonServers", "disabledMcpjsonServers",
                "hasTrustDialogAccepted", "hasClaudeMdExternalIncludesApproved",
                "hasClaudeMdExternalIncludesWarningShown")
KEY_NAMES = ("ZAI_CODING_API_KEY", "ZAI_API_KEY")


def dotenv(path: Path) -> dict:
    out = {}
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return out
    for line in lines:
        m = re.match(r"\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$", line)
        if m:
            out[m.group(1)] = m.group(2).strip().strip("'\"")
    return out


def host_root(env=os.environ) -> Path:
    if env.get("TAIBE_HOST_ROOT"):
        return Path(env["TAIBE_HOST_ROOT"])
    try:
        r = subprocess.run([sys.executable, "-I", str(LAYER / "eval/nerve/products.py"), "get", "default",
                            "repo_root"], capture_output=True, text=True, timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return LAYER
    return Path(r.stdout.strip()) if r.returncode == 0 and r.stdout.strip() else LAYER


def read_key(env=os.environ, helper: "Path | None" = LAYER / "infra/scripts/dev-ai/mcp-secret.sh", host=None) -> str:
    for name in KEY_NAMES:
        if env.get(name, "").strip():
            return env[name].strip()
    if helper and Path(helper).exists():
        try:  # a locked Keychain can wait for a dialog: no answer in TIMEOUT_S -> the next source
            r = subprocess.run(["bash", str(helper), KEY_NAMES[0]], capture_output=True, text=True,
                               timeout=TIMEOUT_S, env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
                                                       "HOME": env.get("HOME", "")})
            if r.returncode == 0 and r.stdout.strip():
                return r.stdout.strip()
        except subprocess.TimeoutExpired:
            pass
    values = dotenv((host or host_root(env)) / ".continue/.env")
    return next((values[n] for n in KEY_NAMES if values.get(n)), "")


def parse_quota(raw: str) -> dict:
    """The answer of QUOTA_URL -> {"level", "h5", "week"}. Any other shape -> ValueError (the endpoint is not
    documented: a change of it must not crash the callers)."""
    try:
        d = json.loads(raw)
        if not d.get("success"):
            raise ValueError(str(d.get("msg") or "no success")[:120])
        out = {"level": d["data"].get("level") or "?"}
        for lim in d["data"].get("limits") or []:
            name = {3: "h5", 6: "week"}.get(lim.get("unit"))
            if name:
                out[name] = {"used": int(lim["currentValue"]), "total": int(lim["usage"]),
                             "left": int(lim["remaining"]), "pct": int(lim["percentage"]),
                             "reset": float(lim["nextResetTime"]) / 1000}
    except (KeyError, TypeError, AttributeError) as e:
        raise ValueError(f"unknown answer shape ({type(e).__name__}: {e})") from e
    if "h5" not in out or "week" not in out:
        raise ValueError("no 5-hour or weekly limit in the answer")
    return out


def fetch_quota(key: str, timeout: int = TIMEOUT_S) -> dict:
    try:
        r = subprocess.run(["curl", "-s", "-S", "-m", str(timeout), "-w", "\n%{http_code}", "-K", "-", QUOTA_URL],
                           input=f'header = "Authorization: Bearer {key}"\n', capture_output=True, text=True,
                           timeout=timeout + 5)
    except subprocess.TimeoutExpired as e:
        raise ValueError("curl timeout") from e
    body, _, code = r.stdout.rpartition("\n")
    if r.returncode != 0 or code != "200":
        raise ValueError(f"curl rc {r.returncode}, HTTP {code or '-'}: {(r.stderr or body).strip()[:120]}")
    return parse_quota(body)


def peak(now: dt.datetime) -> bool:
    u = now.astimezone(dt.timezone.utc)
    return u.weekday() < 5 and PEAK_UTC[0] <= u.hour < PEAK_UTC[1]


def msk(ts: float, now: float) -> str:
    t = dt.datetime.fromtimestamp(ts, MSK)
    return t.strftime("%H:%M") if ts - now < 20 * 3600 else t.strftime("%d.%m %H:%M")


def summary(q: dict, now: dt.datetime) -> str:
    h, w, n = q["h5"], q["week"], now.timestamp()
    return (f"GLM Coding Plan ({q['level']}): 5 ч — {h['used']}/{h['total']} ({h['pct']} %), осталось {h['left']}, "
            f"сброс {msk(h['reset'], n)} МСК; неделя — {w['used']}/{w['total']} ({w['pct']} %), сброс "
            f"{msk(w['reset'], n)}; час пик (GLM-5.3 ×3): {'да' if peak(now) else 'нет'}")


def ledger_rows(path: Path = LEDGER) -> list:
    """Rows of the ledger; a broken line (a cut write) is skipped, not the whole file."""
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    rows = []
    for ln in lines:
        try:
            row = json.loads(ln)
        except ValueError:
            continue
        if isinstance(row, dict) and isinstance(row.get("week"), int):
            rows.append(row)
    return rows


def log(label: str, q: dict, path: Path = LEDGER, size: int = 0) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    row = {"at": round(time.time()), "label": label, "h5": q["h5"]["used"], "week": q["week"]["used"]}
    if size:
        row["size"] = size
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row) + "\n")


def costs(kind: str, rows: list) -> list:
    """(credits, size) of finished jobs of `kind`: weekly counter at "<kind>-<id>:end" minus that at ":start";
    size = the "size" of the start row (diff chars of a PR) or 0.

    The weekly counter does not reset inside a job (the 5-hour one can); a negative delta (weekly reset) is dropped.
    Other GLM users at the same time (the helper, the hook) add to the delta: the number is an upper bound.
    """
    starts, out = {}, []
    for row in rows:
        m = re.fullmatch(rf"{re.escape(kind)}-(.+):(start|end)", str(row.get("label")))
        if not m:
            continue
        if m.group(2) == "start":
            starts[m.group(1)] = row
        elif m.group(1) in starts:
            st = starts.pop(m.group(1))
            d = row["week"] - st["week"]
            if d >= 0:
                out.append((d, int(st.get("size") or 0)))
    return out


def need_of(kind: str, rows: list, explicit: int = 0, size: int = 0) -> tuple:
    """(credits, source). With `size`: 1.25 x the median credits per 1000 chars of the last 10 sized jobs (3 or
    more) x size, else DEFAULT_RATE x size. Without: 1.25 x the median of the last 10 jobs, else DEFAULT_NEED."""
    if explicit:
        return explicit, "задано"
    done = costs(kind, rows)
    if size:
        rates = [c * 1000 / s for c, s in done if s][-10:]
        rate, src = (statistics.median(rates), f"ставка {len(rates)} работ") if len(rates) >= 3 else \
            (DEFAULT_RATE, "ставка по умолчанию")
        return int(rate * size / 1000 * 1.25) + 1, f"{src}, {size} симв."
    c = [c for c, _ in done][-10:]
    return (int(statistics.median(c) * 1.25) + 1, f"медиана {len(c)} работ") if len(c) >= 3 else \
        (DEFAULT_NEED.get(kind, 100), "по умолчанию")


def decide(q: dict, need: int, kind: str, now: dt.datetime, peak_ok: bool = False) -> tuple:
    h, w, n = q["h5"], q["week"], now.timestamp()
    if peak(now):
        need *= PEAK_FACTOR
    reserve = int(h["total"] * RESERVE) if kind in BATCH_KINDS else 0
    if h["left"] - reserve < need:
        return False, (f"мало кредитов окна 5 ч: осталось {h['left']}, нужно {need} + запас {reserve}; "
                       f"сброс {msk(h['reset'], n)} МСК")
    if w["left"] < need:
        return False, f"мало недельных кредитов: осталось {w['left']}, нужно {need}; сброс {msk(w['reset'], n)} МСК"
    if kind in BATCH_KINDS and peak(now) and not peak_ok:
        return False, "час пик Z.AI (пн–пт 09:00–13:00 МСК): GLM-5.3 списывает ×3 — пакет ждёт 13:00"
    return True, f"можно: нужно ~{need}, осталось {h['left']} (5 ч) и {w['left']} (неделя)"


def merge_config(main: dict, cur: "dict | None" = None) -> dict:
    """The global config of the GLM dir: `cur` plus KEEP_TOP keys of `main` and KEEP_PROJECT keys of each project of
    `main` (no login). Projects and keys that only the GLM dir has stay."""
    out = dict(cur or {})
    out.update({k: main[k] for k in KEEP_TOP if k in main})
    projects = {p: dict(v) for p, v in (out.get("projects") or {}).items() if isinstance(v, dict)}
    for p, v in (main.get("projects") or {}).items():
        if isinstance(v, dict):
            projects.setdefault(p, {}).update({k: v[k] for k in KEEP_PROJECT if k in v})
    out["projects"] = projects
    return out


def prepare(cwd: Path, glm_dir: Path = GLM_DIR, main_dir: Path = MAIN_DIR,
            main_json: Path = Path("~/.claude.json").expanduser()) -> None:
    glm_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name in SHARED:
        src, dst = main_dir / name, glm_dir / name
        if src.exists() and not dst.exists() and not dst.is_symlink():
            dst.symlink_to(src)
    for name in COPIED:
        src, dst = main_dir / name, glm_dir / name
        if dst.is_symlink():
            dst.unlink()
        if src.is_file():
            write_private(dst, src.read_text(encoding="utf-8"))
    slug = re.sub(r"[^A-Za-z0-9]", "-", str(cwd))
    src, dst = main_dir / "projects" / slug / "memory", glm_dir / "projects" / slug / "memory"
    if src.is_dir() and not dst.exists() and not dst.is_symlink():
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.symlink_to(src)
    target = glm_dir / ".claude.json"
    try:
        cur = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cur = {}
    try:
        cur = merge_config(json.loads(main_json.read_text(encoding="utf-8")), cur)
    except (OSError, ValueError):
        cur.setdefault("hasCompletedOnboarding", True)
    write_private(target, json.dumps(cur, ensure_ascii=False, indent=1))


def write_private(target: Path, text: str) -> None:
    """Atomic write, mode 0600; the tmp name has the pid: two launches at once do not share a tmp file."""
    tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, target)


def child_env(key: str, base=os.environ, glm_dir: Path = GLM_DIR) -> dict:
    env = {k: v for k, v in base.items()
           if not k.startswith("ANTHROPIC_") and k not in KEY_NAMES + ("CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR")}
    env.update(CLAUDE_CONFIG_DIR=str(glm_dir), ANTHROPIC_BASE_URL=BASE_URL, ANTHROPIC_AUTH_TOKEN=key,
               ANTHROPIC_MODEL=MODEL, ANTHROPIC_DEFAULT_OPUS_MODEL=MODEL, ANTHROPIC_DEFAULT_SONNET_MODEL=MODEL,
               ANTHROPIC_DEFAULT_HAIKU_MODEL=FAST_MODEL, API_TIMEOUT_MS="3000000",
               CLAUDE_CODE_AUTO_COMPACT_WINDOW=str(COMPACT_WINDOW),
               CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", GLM_HELPER="1")
    return env


def keep_bytes(path: Path, before) -> bool:
    """Put back the bytes of `path` if a run only re-serialized it (same JSON, other bytes). True if put back.

    08.12: a Claude Code run on GLM rewrote the project .claude/settings.json with other key order and the same
    content; in the main checkout that is a local change that can block `git pull`. Real edits stay.
    """
    if before is None or not path.is_file():
        return False
    after = path.read_bytes()
    try:
        same = after != before and json.loads(after) == json.loads(before)
    except ValueError:
        return False
    if same:
        path.write_bytes(before)
    return same


def _quota_or_none(key: str):
    if not key:
        print("glm_helper: нет ключа Coding Plan (ZAI_CODING_API_KEY: env, Keychain или .continue/.env хоста)",
              file=sys.stderr)
        return None
    try:
        return fetch_quota(key)
    except (ValueError, KeyError, TypeError) as e:
        print(f"glm_helper: квота неизвестна ({e})", file=sys.stderr)
        return None


def to_int(text: str) -> int:
    return int(text) if str(text).isdigit() else 0


def main(argv: list) -> int:
    cmd, args = (argv[0] if argv else "quota"), argv[1:]
    opt = lambda name, default="": args[args.index(name) + 1] if name in args and args.index(name) + 1 < len(args) \
        else default  # noqa: E731
    now = dt.datetime.now(dt.timezone.utc)
    if cmd == "cost":
        done = costs(opt("--kind", "pr"), ledger_rows())
        c = [x for x, _ in done]
        rates = [x * 1000 / s for x, s in done if s]
        print(f"{len(c)} работ; медиана {statistics.median(c) if c else '-'}, максимум {max(c) if c else '-'} кредитов; "
              f"на 1000 симв. — {round(statistics.median(rates), 1) if rates else DEFAULT_RATE} "
              f"({'по ' + str(len(rates)) + ' работам' if rates else 'по умолчанию'})")
        return 0
    key = read_key()
    if cmd == "launch":
        if not key:
            _quota_or_none(key)
            return 1
        q = _quota_or_none(key)
        if q:
            print(summary(q, now))
            if q["h5"]["left"] < 100:
                print("Внимание: кредитов окна почти нет — помощник встанет до сброса.")
        if not CARD.exists():
            print(f"glm_helper: нет карточки роли {CARD}", file=sys.stderr)
            return 1
        cwd = Path.cwd()
        prepare(cwd)
        settings = cwd / ".claude/settings.json"
        before = settings.read_bytes() if settings.is_file() else None
        try:
            rc = subprocess.call(["claude", "--model", MODEL, "--name", "glm-helper",
                                  "--append-system-prompt-file", str(CARD), *args], env=child_env(key))
        except KeyboardInterrupt:
            rc = 130
        if keep_bytes(settings, before):
            print("glm_helper: .claude/settings.json — порядок ключей возвращён (Claude Code на GLM пересохранил файл)",
                  file=sys.stderr)
        return rc
    q = _quota_or_none(key)
    if cmd == "quota":
        if q is None:
            return 1
        if opt("--log"):
            log(opt("--log"), q, size=to_int(opt("--size")))
        print(summary(q, now))
        return 0
    if cmd == "can":
        if q is None:
            print("glm_helper: квота неизвестна — работа идёт без проверки (остановка по квоте — ошибкой 1308)",
                  file=sys.stderr)
            return 0
        kind = opt("--kind", "pr")
        need, src = need_of(kind, ledger_rows(), to_int(opt("--need")), to_int(opt("--size")))
        ok, why = decide(q, need, kind, now, "--peak-ok" in args)
        print(f"glm_helper: {why} ({src})", file=sys.stderr)
        return 0 if ok else 3
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
