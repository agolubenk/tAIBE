#!/usr/bin/env python3
"""Credits of the owner's GLM Coding Plan (owner 08.12): quota, gate before a job, cost ledger.

Commands:
  quota [--json] [--log LABEL [--size N]]
                               5-hour and weekly credits, reset times (MSK), peak flag. --log also writes the
                               snapshot (and the job size, e.g. diff chars) to ~/.local/state/taibe/glm/quota.jsonl.
                               --json: one JSON line {level, h5, week, peak, at} — the z.ai panel of the headroom
                               dashboard reads it (infra/headroom/zai_window); quota unknown — {"error": …}, exit 1.
  can [--kind pr] [--need N | --size CHARS] [--peak-ok]
                               exit 0 if the plan has the credits for one job, 3 if not (the reason and the reset time
                               go to stderr). Need: N; with --size: credits per 1000 chars learned from the ledger
                               (need_of); else the median job; x3 in peak hours. A batch kind (pr) does not start in
                               peak hours without --peak-ok. Quota unknown (network, no key, new answer shape):
                               interactive kinds exit 0 with a note; a batch kind (pr) is refused, exit 3 (OPS-125).
  cost [--kind pr]             credits per finished job: count, median, max, credits per 1000 chars.
  run [--kind pr] [--size N | --need N] [--peak-ok] [--label L] -- CMD...
                               one GLM job at a time on this Mac (lock ~/.local/state/taibe/glm/glm-job.lock; a
                               second job waits up to GLM_LOCK_WAIT_S, 4 h), then the `can` check on fresh numbers,
                               then CMD with the ledger rows "L:start" / "L:end". Exit: 3 = not started, else CMD's.
                               08.12: three GLM jobs at once slowed calls to 105-335 s; #617 hit the 45 min ceiling.

Key: env ZAI_CODING_API_KEY, env ZAI_API_KEY, Keychain (infra/scripts/dev-ai/mcp-secret.sh), <host>/.continue/.env.
The key goes only to curl stdin; it is never printed and never put in argv. This module writes only the ledger.
Plan numbers (docs.z.ai/devpack): credits per 5 hours and per week; GLM-5.3 costs 3x in peak hours (Mon-Fri
14:00-18:00 UTC+8), Flash 0.4x off-peak. Quota endpoint: not documented, verified 08.12 (unit 3 = 5 hours, 6 = week).
The launcher of the GLM helper session is glm_helper.py next to this file.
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
LEDGER = Path(os.environ.get("GLM_LEDGER", "~/.local/state/taibe/glm/quota.jsonl")).expanduser()
MSK = dt.timezone(dt.timedelta(hours=3))
PEAK_UTC = (6, 10)  # 14:00-18:00 UTC+8 = 06:00-10:00 UTC = 09:00-13:00 MSK, Mon-Fri
BATCH_KINDS = ("pr",)
DEFAULT_NEED = {"pr": 300}  # no size known
DEFAULT_RATE = 11.0  # credits per 1000 diff chars of a PR review, 4 lenses; 08.12 #617: 451 for 41 084 chars
PEAK_FACTOR = 3  # GLM-5.3 in peak hours
RESERVE = 0.10  # share of the 5-hour credits that a batch leaves to the interactive helper
TIMEOUT_S = 20
LOCK = LEDGER.parent / "glm-job.lock"
_WAIT = os.environ.get("GLM_LOCK_WAIT_S", "").strip()
LOCK_WAIT_S = float(_WAIT) if _WAIT.isdigit() else 4 * 3600.0  # a batch waits for the job ahead; not a number -> 4 h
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


def helper_path() -> Path:
    """Helper рядом с этим файлом — копия в ~/.local/bin (OPS-128, dev_power.py install), иначе основной checkout."""
    near = HERE / "mcp-secret.sh"
    return near if near.exists() else LAYER / "infra/scripts/dev-ai/mcp-secret.sh"


def _launchd_skip(path: Path, env=os.environ) -> bool:
    """Под launchd (XPC_SERVICE_NAME) папки Desktop/Documents/Downloads закрыты TCC для интерпретатора uv: open() там
    висит или даёт EPERM (OPS-128). Такие файлы не читаем — ключ возьмём из env или Keychain."""
    if not env.get("XPC_SERVICE_NAME"):
        return False
    home = os.path.normpath(os.path.expanduser(env.get("HOME") or "~"))
    target = os.path.normpath(str(path))
    if not target.startswith(home + os.sep):
        return False
    return target[len(home) + 1:].split(os.sep, 1)[0] in ("Desktop", "Documents", "Downloads")


def read_key(env=os.environ, helper: "Path | None" = None, host=None) -> str:
    for name in KEY_NAMES:
        if env.get(name, "").strip():
            return env[name].strip()
    helper = helper if helper is not None else helper_path()
    if helper and Path(helper).exists():
        try:  # a locked Keychain can wait for a dialog: no answer in TIMEOUT_S -> the next source
            r = subprocess.run(["bash", str(helper), KEY_NAMES[0]], capture_output=True, text=True,
                               timeout=TIMEOUT_S, env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
                                                       "HOME": env.get("HOME", "")})
            if r.returncode == 0 and r.stdout.strip():
                return r.stdout.strip()
        except subprocess.TimeoutExpired:
            pass
    env_file = (host or host_root(env)) / ".continue/.env"
    values = {} if _launchd_skip(env_file, env) else dotenv(env_file)
    return next((values[n] for n in KEY_NAMES if values.get(n)), "")


def _first(d: dict, *names):
    for name in names:
        if isinstance(d, dict) and d.get(name) is not None:
            return d[name]
    return None


def _limit_name(lim: dict):
    unit = lim.get("unit")
    if unit in (3, "3", "5h", "h5", "five_hour", "session"):
        return "h5"
    if unit in (6, "6", "week", "weekly", "week_7d", "7d"):
        return "week"
    label = str(lim.get("name") or lim.get("type") or "").lower()
    if any(k in label for k in ("5h", "5 h", "five", "session", "hour")):
        return "h5"
    if any(k in label for k in ("week", "7d", "7 d", "weekly")):
        return "week"
    return None


def _reset_at(lim: dict):
    value = _first(lim, "nextResetTime", "resetTime", "nextResetAt", "resetAt", "reset_at", "reset")
    if value in (None, ""):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number / 1000 if number > 1e12 else number


def _limits_of(data):
    if isinstance(data, list):
        return data
    for key in ("limits", "usage", "quotas", "items"):
        value = data.get(key) if isinstance(data, dict) else None
        if isinstance(value, list):
            return value
    return []


def parse_quota(raw: str) -> dict:
    """The answer of QUOTA_URL -> {"level", "h5", "week"}. The endpoint is not documented: fields are looked up
    by several names, and a shape we do not know raises ValueError with a raw preview (OPS-125)."""
    try:
        d = json.loads(raw)
    except json.JSONDecodeError as e:
        raise ValueError(f"unknown answer shape (JSONDecodeError: {e}) raw={raw[:200]!r}") from e
    try:
        if not isinstance(d, dict):
            raise ValueError("answer is not an object")
        if d.get("success") is False:
            raise ValueError(str(d.get("msg") or "no success")[:120])
        data = d.get("data") if d.get("data") is not None else d
        out = {"level": "?"}
        if isinstance(data, dict):
            out["level"] = data.get("level") or data.get("plan") or "?"
        for lim in _limits_of(data):
            if not isinstance(lim, dict):
                continue
            name = _limit_name(lim)
            if not name:
                continue
            used = _first(lim, "currentValue", "used", "current", "value", "usedCredits")
            total = _first(lim, "usage", "total", "limit", "max", "totalCredits")
            if used is None or total is None:
                continue
            try:
                used, total = int(used), int(total)
                left = _first(lim, "remaining", "left", "available", "remainingCredits")
                left = int(left) if left is not None else total - used
                pct = _first(lim, "percentage", "pct", "percent")
                pct = int(pct) if pct is not None else (round(used * 100 / total) if total else 0)
            except (TypeError, ValueError):
                continue
            out[name] = {"used": used, "total": total, "left": left, "pct": pct,
                         # окно 5 ч ещё не начато (0 потрачено) — без nextResetTime: сброса нет (16.12)
                         "reset": _reset_at(lim)}
    except (KeyError, TypeError, AttributeError) as e:
        raise ValueError(f"unknown answer shape ({type(e).__name__}: {e}) raw={raw[:200]!r}") from e
    if "h5" not in out or "week" not in out:
        raise ValueError(f"no 5-hour or weekly limit in the answer, raw={raw[:200]!r}")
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


def msk(ts: "float | None", now: float) -> str:
    if ts is None:
        return "— (окно не начато)"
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


def _quota_or_none(key: str):
    if not key:
        print("glm_quota: нет ключа Coding Plan (ZAI_CODING_API_KEY: env, Keychain или .continue/.env хоста)",
              file=sys.stderr)
        return None
    try:
        return fetch_quota(key)
    except (ValueError, KeyError, TypeError) as e:
        print(f"glm_quota: квота неизвестна ({e})", file=sys.stderr)
        return None


def to_int(text: str) -> int:
    return int(text) if str(text).isdigit() else 0


def take_lock(path: Path = LOCK, wait_s: float = LOCK_WAIT_S, poll_s: float = 5.0, label: str = ""):
    """The machine lock of GLM jobs (fcntl): one review at a time. Returns the open file (the lock lives while it is
    open) or None after wait_s. The holder line "pid label time" is in the file; a waiter prints it once."""
    import fcntl
    path.parent.mkdir(parents=True, exist_ok=True)
    fh = open(path, "a+", encoding="utf-8")
    start, told = time.monotonic(), False
    while True:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            if not told:
                fh.seek(0)
                print(f"glm_quota: GLM занят ({fh.read().strip() or '?'}) — ждём: одно ревью GLM за раз",
                      file=sys.stderr)
                told = True
            if time.monotonic() - start >= wait_s:
                fh.close()
                return None
            time.sleep(poll_s)
    fh.seek(0)
    fh.truncate()
    fh.write(f"pid {os.getpid()} {label} {dt.datetime.now(MSK):%H:%M} МСК\n")
    fh.flush()
    return fh


def run_locked(cmd: list, kind: str, label: str, size: int, need: int, peak_ok: bool, quota_of, now_of,
               lock_path: Path = LOCK, wait_s: float = LOCK_WAIT_S, ledger: Path = LEDGER, call=subprocess.call) -> int:
    """Lock -> fresh credit check -> ledger start -> cmd -> ledger end. 3 = not started (no credits or the lock
    did not free in wait_s). Quota unknown -> the job runs without the check and without the ledger."""
    fh = take_lock(lock_path, wait_s, label=label)
    if fh is None:
        print(f"glm_quota: GLM занят дольше {round(wait_s / 60)} мин — работа не начата", file=sys.stderr)
        return 3
    try:
        q = quota_of()
        if q is not None:
            n, src = need_of(kind, ledger_rows(ledger), need, size)
            ok, why = decide(q, n, kind, now_of(), peak_ok)
            print(f"glm_quota: {why} ({src})", file=sys.stderr)
            if not ok:
                return 3
            log(f"{label}:start", q, ledger, size=size)
        elif kind in BATCH_KINDS:
            print(f"glm_quota: квота неизвестна — пакетная работа {kind} не начата (OPS-125)", file=sys.stderr)
            return 3
        else:
            print("glm_quota: квота неизвестна — работа идёт без проверки", file=sys.stderr)
        rc = call(cmd)
        if q is not None:
            q2 = quota_of()
            if q2 is not None:
                log(f"{label}:end", q2, ledger)
        return rc
    finally:
        fh.close()


def main(argv: list) -> int:
    cmd, args = (argv[0] if argv else "quota"), argv[1:]
    opt = lambda name, default="": args[args.index(name) + 1] if name in args and args.index(name) + 1 < len(args) \
        else default  # noqa: E731
    now = dt.datetime.now(dt.timezone.utc)
    if cmd == "run":
        if "--" not in args or args.index("--") == len(args) - 1:
            print("glm_quota: run … -- <команда>", file=sys.stderr)
            return 2
        sep = args.index("--")
        args, job = args[:sep], args[sep + 1:]
        kind = opt("--kind", "pr")
        label = opt("--label") or f"{kind}-{os.getpid()}"
        key = read_key()
        return run_locked(job, kind, label, to_int(opt("--size")), to_int(opt("--need")), "--peak-ok" in args,
                          lambda: _quota_or_none(key), lambda: dt.datetime.now(dt.timezone.utc))
    if cmd == "cost":
        done = costs(opt("--kind", "pr"), ledger_rows())
        c = [x for x, _ in done]
        rates = [x * 1000 / s for x, s in done if s]
        print(f"{len(c)} работ; медиана {statistics.median(c) if c else '-'}, максимум {max(c) if c else '-'} кредитов; "
              f"на 1000 симв. — {round(statistics.median(rates), 1) if rates else DEFAULT_RATE} "
              f"({'по ' + str(len(rates)) + ' работам' if rates else 'по умолчанию'})")
        return 0
    key = read_key()
    q = _quota_or_none(key)
    if cmd == "quota":
        if "--json" in args:
            print(json.dumps({**q, "peak": peak(now), "at": now.timestamp()} if q else {"error": "quota unknown"}))
            return 0 if q else 1
        if q is None:
            return 1
        if opt("--log"):
            log(opt("--log"), q, size=to_int(opt("--size")))
        print(summary(q, now))
        return 0
    if cmd == "can":
        kind = opt("--kind", "pr")
        if q is None:
            if kind in BATCH_KINDS:
                print("glm_quota: квота неизвестна — пакетная работа (--kind pr) не стартует (OPS-125)",
                      file=sys.stderr)
                return 3
            print("glm_quota: квота неизвестна — работа идёт без проверки (остановка по квоте — ошибкой 1308)",
                  file=sys.stderr)
            return 0
        need, src = need_of(kind, ledger_rows(), to_int(opt("--need")), to_int(opt("--size")))
        ok, why = decide(q, need, kind, now, "--peak-ok" in args)
        print(f"glm_quota: {why} ({src})", file=sys.stderr)
        return 0 if ok else 3
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
