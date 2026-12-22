#!/usr/bin/env python3
"""Log of the GLM adversarial funnel 3 -> 2 -> 1 for one week (owner 16.12: log the data for a week, then check it).

A GLM role runs it around each check (process/prompts/GLM-ROLE.md):
  start --pr N [--card KEY]   before round 1; prints the check id. Writes the quota snapshot to the glm_quota ledger
                              ("funnel-<id>:start", so `glm_quota.py cost --kind funnel` works) and a row to
                              ~/.local/state/taibe/glm/funnel.jsonl.
  end ID --verdict accept|changes|aborted --found N --accepted N --rejected N [--measured N] [--rounds N]
         [--note TEXT]        after the arbiter (aborted: the check stopped, e.g. on a limit). Quota snapshot
                              "funnel-<id>:end"; tokens of this session and its subagents between start and end, by
                              model, from the transcripts (exact: other roles do not add to them); row to funnel.jsonl.
  report [--days 7]           summary in Russian for the owner: checks, time, credits, tokens, peak share, findings.

Credits are the weekly counter at end minus start: an upper bound, because other GLM sessions add to the same counter.
A check is "clean" when one GLM session was live at start and at end. The session id is CLAUDE_CODE_SESSION_ID (set by
Claude Code); transcripts are <GLM home>/projects/*/<id>.jsonl and <id>/subagents/*.jsonl. Quota unknown (no key,
network) -> the row has no credits, the log still works. Writes only the two logs.
"""
import datetime as dt
import json
import os
import secrets
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import glm_quota as Q  # noqa: E402

LOG = Path(os.environ.get("GLM_FUNNEL_LOG", "~/.local/state/taibe/glm/funnel.jsonl")).expanduser()
VERDICTS = ("accept", "changes", "aborted")
COUNTS = ("found", "accepted", "rejected", "measured", "rounds")


def glm_home() -> Path:
    return Path(os.environ.get("GLM_CODE_HOME") or Path.home() / ".glm-code")


def live_glm_sessions(home: Path | None = None) -> int:
    n = 0
    for f in ((home or glm_home()) / "sessions").glob("*.json"):
        try:
            os.kill(int(f.stem), 0)
            n += 1
        except (ValueError, ProcessLookupError):
            continue
        except PermissionError:
            n += 1
    return n


def _ts(text: str) -> float:
    try:
        return dt.datetime.fromisoformat(str(text).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def session_tokens(sid: str, t0: float, t1: float, home: Path | None = None) -> dict:
    """{model: {"in", "cache", "out", "calls"}} of assistant messages of the session and its subagents in [t0, t1].
    A message written in parts is counted once (by message id)."""
    if not sid:
        return {}
    files = []
    for proj in ((home or glm_home()) / "projects").glob("*"):
        files += [proj / f"{sid}.jsonl", *sorted((proj / sid / "subagents").glob("*.jsonl"))]
    seen, out = {}, {}
    for f in files:
        try:
            lines = f.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for ln in lines:
            if '"usage"' not in ln:
                continue
            try:
                row = json.loads(ln)
            except ValueError:
                continue
            msg = row.get("message") or {}
            if row.get("type") != "assistant" or not isinstance(msg.get("usage"), dict):
                continue
            if not t0 <= _ts(row.get("timestamp", "")) <= t1:
                continue
            seen[msg.get("id") or f"{f}:{ln[:40]}"] = (msg.get("model") or "?", msg["usage"])
    for model, u in seen.values():
        acc = out.setdefault(model, {"in": 0, "cache": 0, "out": 0, "calls": 0})
        acc["in"] += int(u.get("input_tokens") or 0) + int(u.get("cache_creation_input_tokens") or 0)
        acc["cache"] += int(u.get("cache_read_input_tokens") or 0)
        acc["out"] += int(u.get("output_tokens") or 0)
        acc["calls"] += 1
    return out


def _quota():
    try:
        key = Q.read_key()
    except Exception:  # noqa: BLE001 — the log must not fail on the key lookup
        return None
    return Q._quota_or_none(key) if key else None


def _append(row: dict, path: Path = LOG) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def rows(path: Path = LOG) -> list:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    out = []
    for ln in lines:
        try:
            r = json.loads(ln)
        except ValueError:
            continue
        if isinstance(r, dict) and r.get("id"):
            out.append(r)
    return out


def start(pr: str, card: str, quota=_quota, now=time.time, path: Path = LOG) -> str:
    cid = f"{time.strftime('%m%d%H%M')}-{secrets.token_hex(2)}"
    q, t = quota(), now()
    if q:
        Q.log(f"funnel-{cid}:start", q, path=Q.LEDGER)
    _append({"ev": "start", "id": cid, "at": round(t), "pr": pr, "card": card,
             "session": os.environ.get("CLAUDE_CODE_SESSION_ID", ""), "week": q["week"]["used"] if q else None,
             "h5": q["h5"]["used"] if q else None, "glm_live": live_glm_sessions(),
             "peak": Q.peak(dt.datetime.fromtimestamp(t, dt.timezone.utc))}, path)
    return cid


def end(cid: str, verdict: str, counts: dict, note: str = "", quota=_quota, now=time.time, path: Path = LOG) -> dict:
    st = next((r for r in rows(path) if r.get("ev") == "start" and r["id"] == cid), None)
    if st is None:
        raise SystemExit(f"glm_funnel_log: нет начала проверки {cid}")
    q, t = quota(), now()
    if q:
        Q.log(f"funnel-{cid}:end", q, path=Q.LEDGER)
    sid = st.get("session") or os.environ.get("CLAUDE_CODE_SESSION_ID", "")
    week = q["week"]["used"] if q else None
    row = {"ev": "end", "id": cid, "at": round(t), "verdict": verdict, **counts, "note": note[:200],
           "seconds": round(t - st["at"]), "glm_live": live_glm_sessions(),
           "credits": week - st["week"] if week is not None and st.get("week") is not None
           and week >= st["week"] else None,
           "tokens": session_tokens(sid, st["at"] - 1, t + 1)}
    _append(row, path)
    return row


def _med(xs):
    return round(statistics.median(xs)) if xs else "—"


def _p90(xs):
    return round(sorted(xs)[max(0, int(len(xs) * 0.9 + 0.5) - 1)]) if xs else "—"


OPEN_WINDOW = 3 * 3600  # проверка без end: токены — от start до следующего start сессии, не дольше 3 ч


def report(days: int = 7, path: Path = LOG, now=time.time, home: Path | None = None) -> str:
    since = now() - days * 86400
    rs = [r for r in rows(path) if r.get("at", 0) >= since]
    starts = {r["id"]: r for r in rs if r.get("ev") == "start"}
    ends = {r["id"]: r for r in rs if r.get("ev") == "end" and r["id"] in starts}
    if not starts:
        return f"Воронка GLM: за {days} дн. проверок нет ({path})."
    done = list(ends.values())
    real = [e for e in done if e.get("verdict") != "aborted"]
    first = dt.datetime.fromtimestamp(min(s["at"] for s in starts.values()), Q.MSK).strftime("%d.%m")
    last = dt.datetime.fromtimestamp(max(r["at"] for r in rs), Q.MSK).strftime("%d.%m")
    cr = [e["credits"] for e in real if e.get("credits") is not None]
    clean = [e["credits"] for e in real if e.get("credits") is not None
             and e.get("glm_live") == 1 and starts[e["id"]].get("glm_live") == 1]
    mins = [e["seconds"] / 60 for e in real]
    found = sum(int(e.get("found") or 0) for e in real)
    acc = sum(int(e.get("accepted") or 0) for e in real)
    lines = [f"Воронка GLM 3 → 2 → 1, {first}–{last}: начато {len(starts)}, закончено {len(real)}, "
             f"прервано {len(done) - len(real)}, без конца {len(starts) - len(done)}.",
             f"Время на проверку: медиана {_med(mins)} мин, p90 {_p90(mins)} мин.",
             f"Кредиты на проверку (верхняя граница — счётчик недели общий): медиана {_med(cr)}, p90 {_p90(cr)}, "
             f"сумма {sum(cr)} из 60 000 в неделю; чистых замеров (одна сессия GLM) {len(clean)}, медиана {_med(clean)}.",
             f"В час пик (GLM-5.3 ×3): {sum(1 for e in real if starts[e['id']].get('peak'))} из {len(real)}."]
    models = sorted({m for e in real for m in (e.get("tokens") or {})})
    for m in models:
        per = [e["tokens"][m] for e in real if m in (e.get("tokens") or {})]
        lines.append(f"Токены {m} на проверку (медиана): вход {_med([p['in'] for p in per])}, кэш "
                     f"{_med([p['cache'] for p in per])}, выход {_med([p['out'] for p in per])}, вызовов "
                     f"{_med([p['calls'] for p in per])} — по {len(per)} проверкам.")
    lost = sorted((s for i, s in starts.items() if i not in ends), key=lambda s: s["at"])
    if lost:  # роль не вызвала end (лимит, обрыв сессии): токены всё равно есть в транскриптах (линза-девиант 16.12)
        nxt = {}
        for s in sorted(starts.values(), key=lambda s: s["at"]):
            for prev in [x for x in lost if x.get("session") == s.get("session") and x["at"] < s["at"]]:
                nxt.setdefault(prev["id"], s["at"])
        tok = [session_tokens(s.get("session", ""), s["at"], min(nxt.get(s["id"], 1e18), s["at"] + OPEN_WINDOW,
                                                                 now()), home) for s in lost]
        out = sum(v["out"] for t in tok for v in t.values())
        lines.append(f"Без end: {len(lost)} (PR {', '.join(str(s.get('pr') or 0) for s in lost[:10])}); выход токенов "
                     f"за их окна (до 3 ч) — {out}: проверки, которые роль не закрыла, в расчёт выше не вошли.")
    lines.append(f"Находки: {found}, принято {acc} ({round(100 * acc / found) if found else 0} %), отклонено "
                 f"{sum(int(e.get('rejected') or 0) for e in real)}; проверок с принятой находкой "
                 f"{sum(1 for e in real if int(e.get('accepted') or 0) > 0)} из {len(real)}; вердикт changes — "
                 f"{sum(1 for e in real if e.get('verdict') == 'changes')}.")
    return "\n".join(lines)


def main(argv: list) -> int:
    cmd, args = (argv[0] if argv else ""), argv[1:]
    def opt(name: str, default: str = "") -> str:  # значение — следующее слово, если это не другой флаг
        i = args.index(name) + 1 if name in args else len(args)
        return args[i] if i < len(args) and not args[i].startswith("--") else default
    if cmd == "start":
        print(start(opt("--pr"), opt("--card")))
        return 0
    if cmd == "end" and args and not args[0].startswith("--"):
        verdict = opt("--verdict")
        if verdict not in VERDICTS:
            print(f"glm_funnel_log: --verdict {'|'.join(VERDICTS)}", file=sys.stderr)
            return 2
        counts = {k: Q.to_int(opt(f"--{k}")) for k in COUNTS if opt(f"--{k}")}
        row = end(args[0], verdict, counts, opt("--note"))
        print(f"glm_funnel_log: {args[0]} — {row['seconds'] // 60} мин, кредиты {row['credits']}")
        return 0
    if cmd == "report":
        print(report(Q.to_int(opt("--days", "7")) or 7))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
