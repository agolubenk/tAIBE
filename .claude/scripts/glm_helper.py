#!/usr/bin/env python3
"""GLM helper: Claude Code on the GLM Coding Plan of the owner, and the credits of that plan (owner 08.12).

Commands:
  quota [--log LABEL]          5-hour and weekly credits, reset times (MSK), peak flag. --log also writes the
                               snapshot to the ledger ~/.local/state/taibe/glm/quota.jsonl.
  can [--kind pr] [--need N] [--peak-ok]
                               exit 0 if the plan has the credits for one job, 3 if not (the reason and the reset time
                               go to stderr). Need: N; else 1.25 x the median cost of the last 10 jobs of the kind in
                               the ledger (3 jobs or more); else DEFAULT_NEED. A batch kind (pr) does not start in peak
                               hours without --peak-ok. Quota unknown (network, no key): exit 0 and a note.
  cost [--kind pr]             credits per finished job of the kind: pairs "<kind>-<id>:start" / ":end" of the ledger.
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
DEFAULT_NEED = {"pr": 200}  # 08.12: one Lite window (2000) gave 12 full PR reviews + 7 cut ones
RESERVE = 0.10  # share of the 5-hour credits that a batch leaves to the interactive helper
SHARED = ("CLAUDE.md", "settings.json", "rules", "skills", "hooks", "plugins", "agents", "commands", "keybindings.json")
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
    r = subprocess.run([sys.executable, "-I", str(LAYER / "eval/nerve/products.py"), "get", "default", "repo_root"],
                       capture_output=True, text=True)
    return Path(r.stdout.strip()) if r.returncode == 0 and r.stdout.strip() else LAYER


def read_key(env=os.environ, helper: "Path | None" = LAYER / "infra/scripts/dev-ai/mcp-secret.sh", host=None) -> str:
    for name in KEY_NAMES:
        if env.get(name, "").strip():
            return env[name].strip()
    if helper and Path(helper).exists():
        r = subprocess.run(["bash", str(helper), KEY_NAMES[0]], capture_output=True, text=True,
                           env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": env.get("HOME", "")})
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip()
    values = dotenv((host or host_root(env)) / ".continue/.env")
    return next((values[n] for n in KEY_NAMES if values.get(n)), "")


def parse_quota(raw: str) -> dict:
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
    if "h5" not in out or "week" not in out:
        raise ValueError("no 5-hour or weekly limit in the answer")
    return out


def fetch_quota(key: str, timeout: int = 20) -> dict:
    r = subprocess.run(["curl", "-s", "-m", str(timeout), "-K", "-", QUOTA_URL],
                       input=f'header = "Authorization: Bearer {key}"\n', capture_output=True, text=True)
    return parse_quota(r.stdout)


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
    try:
        return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    except (OSError, ValueError):
        return []


def log(label: str, q: dict, path: Path = LEDGER) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"at": round(time.time()), "label": label, "h5": q["h5"]["used"],
                             "week": q["week"]["used"]}) + "\n")


def costs(kind: str, rows: list) -> list:
    """Credits of finished jobs of `kind`: weekly counter at "<kind>-<id>:end" minus that at ":start".

    The weekly counter does not reset inside a job (the 5-hour one can); a negative delta (weekly reset) is dropped.
    Other GLM users at the same time (the helper, the hook) add to the delta: the number is an upper bound.
    """
    starts, out = {}, []
    for row in rows:
        m = re.fullmatch(rf"{re.escape(kind)}-(.+):(start|end)", str(row.get("label")))
        if not m:
            continue
        if m.group(2) == "start":
            starts[m.group(1)] = row["week"]
        elif m.group(1) in starts:
            d = row["week"] - starts.pop(m.group(1))
            if d >= 0:
                out.append(d)
    return out


def need_of(kind: str, rows: list, explicit: int = 0) -> int:
    if explicit:
        return explicit
    c = costs(kind, rows)[-10:]
    return int(statistics.median(c) * 1.25) + 1 if len(c) >= 3 else DEFAULT_NEED.get(kind, 100)


def decide(q: dict, need: int, kind: str, now: dt.datetime, peak_ok: bool = False) -> tuple:
    h, w, n = q["h5"], q["week"], now.timestamp()
    reserve = int(h["total"] * RESERVE) if kind in BATCH_KINDS else 0
    if h["left"] - reserve < need:
        return False, (f"мало кредитов окна 5 ч: осталось {h['left']}, нужно {need} + запас {reserve}; "
                       f"сброс {msk(h['reset'], n)} МСК")
    if w["left"] < need:
        return False, f"мало недельных кредитов: осталось {w['left']}, нужно {need}; сброс {msk(w['reset'], n)} МСК"
    if kind in BATCH_KINDS and peak(now) and not peak_ok:
        return False, "час пик Z.AI (пн–пт 09:00–13:00 МСК): GLM-5.3 списывает ×3 — пакет ждёт 13:00"
    return True, f"можно: нужно ~{need}, осталось {h['left']} (5 ч) и {w['left']} (неделя)"


def merge_config(main: dict) -> dict:
    """The global config for the GLM dir: only KEEP_TOP keys and KEEP_PROJECT keys of each project (no login)."""
    out = {k: main[k] for k in KEEP_TOP if k in main}
    out["projects"] = {p: {k: v[k] for k in KEEP_PROJECT if k in v}
                       for p, v in (main.get("projects") or {}).items() if isinstance(v, dict)}
    return out


def prepare(cwd: Path, glm_dir: Path = GLM_DIR, main_dir: Path = MAIN_DIR,
            main_json: Path = Path("~/.claude.json").expanduser()) -> None:
    glm_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name in SHARED:
        src, dst = main_dir / name, glm_dir / name
        if src.exists() and not dst.exists() and not dst.is_symlink():
            dst.symlink_to(src)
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
        cur.update(merge_config(json.loads(main_json.read_text(encoding="utf-8"))))
    except (OSError, ValueError):
        cur.setdefault("hasCompletedOnboarding", True)
    tmp = target.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(cur, fh, ensure_ascii=False, indent=1)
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


def main(argv: list) -> int:
    cmd, args = (argv[0] if argv else "quota"), argv[1:]
    opt = lambda name, default="": args[args.index(name) + 1] if name in args and args.index(name) + 1 < len(args) \
        else default  # noqa: E731
    now = dt.datetime.now(dt.timezone.utc)
    if cmd == "cost":
        c = costs(opt("--kind", "pr"), ledger_rows())
        print(f"{len(c)} работ; медиана {statistics.median(c) if c else '-'}, максимум {max(c) if c else '-'} кредитов")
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
            log(opt("--log"), q)
        print(summary(q, now))
        return 0
    if cmd == "can":
        if q is None:
            return 0
        kind = opt("--kind", "pr")
        ok, why = decide(q, need_of(kind, ledger_rows(), int(opt("--need", "0") or 0)), kind, now,
                         "--peak-ok" in args)
        print(f"glm_helper: {why}", file=sys.stderr)
        return 0 if ok else 3
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
