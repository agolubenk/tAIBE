"""GLM-роль стоит после отказа API — разбудить после сброса (владелец 16.12: беспрерывная работа на glm-code).

Claude Code на GLM не открывает меню лимита (SE-174, limit_unstick.py): Z.AI отвечает 429 с кодом [1308] (окно 5 ч)
или [1310] (неделя), сессия печатает «API Error: 429 … Your limit will reset at <время>» и ждёт ввода. Сбой сети и
5xx — так же, без времени. Нерв таких сессий не видит: его счётчик лимита читает транскрипты Claude (~/.claude).

Зовёт сторож команды (`team_plan.py up`, раз в 10 мин) при исполнителе glm-code. Условия — как у D в limit_unstick
(SE-187, SE-219), ключи — те же функции:
- только панели ролей из записей линий (S5, `limit_unstick.role_panes`), сессия — GLM (её sessions/<pid>.json в доме
  glm-code), одна, idle, из терминала;
- последний блок экрана — ошибка API (ERR_SCAN нижних строк, выше строки ввода ничего нового);
- лимит — время сброса прошло (+ RESET_PAD); время Z.AI — пекинское (UTC+8, сверено 13.12: отказ 14:43 UTC, сброс
  «00:48» — через 2 ч, окно 5 ч); без времени — прошло WAKE_GAP с первого снимка ошибки;
- 400 [1210] (отравленная история, SE-233) — клавиш нет: повтор упадёт так же, роль ждёт владельца;
- одна побудка на снимок ошибки (sha строк ошибки — в glm-wake.json, текст экрана не пишется).
Клавиши — `limit_unstick.wake_idle`: пустая строка ввода — TEXT и Enter, свой текст — Enter, чужой — через тайник.
"""
import hashlib
import json
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lineage as L  # noqa: E402
import limit_unstick as LU  # noqa: E402
import tmux_host as T  # noqa: E402

ERR_SCAN = 14            # нижних непустых строк экрана: ошибка, рамка ввода и строки статуса
WAKE_GAP = 15 * 60       # с: сбой без времени сброса — будить не раньше
RESET_PAD = 120          # с после времени сброса Z.AI
KEEP = 2 * 24 * 3600     # с: записи старше — из состояния вон
ZAI_TZ = timezone(timedelta(hours=8))
ERR_RE = re.compile(r"API Error\b")
LIMIT_RE = re.compile(r"\[(1308|1310)\]")
POISON_RE = re.compile(r"\[1210\]")
RESET_RE = re.compile(r"reset at (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)")


def state_path():
    return T.conf_dir() / "glm-wake.json"


def load():
    d = L.read_json(state_path())
    return d if isinstance(d, dict) else {}


def error_block(shown):
    """Текст последней ошибки API, если она — последний вывод над строкой ввода; иначе None."""
    lines = LU.bottom(shown)[-ERR_SCAN:]
    hits = [i for i, ln in enumerate(lines) if ERR_RE.search(ln)]
    if not hits:
        return None
    block = []
    for ln in lines[hits[-1]:]:
        if LU.rule(ln):  # рамка строки ввода: ошибка кончилась
            break
        block.append(LU.tidy(ln))
    return " ".join(x for x in block if x) or None


def reset_at(text):
    """Время сброса лимита Z.AI (UTC) из текста ошибки; None — нет или не разобрать."""
    m = RESET_RE.search(text)
    if not m:
        return None
    try:
        return datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S").replace(tzinfo=ZAI_TZ).astimezone(timezone.utc)
    except ValueError:
        return None


def due(text, seen, now):
    """(будить ли, почему). seen — когда этот снимок ошибки увидели впервые (эпоха, с)."""
    if POISON_RE.search(text):
        return False, "400 [1210]: history poisoned, owner"
    if LIMIT_RE.search(text):
        when = reset_at(text)
        if when is None:
            return now - seen >= WAKE_GAP, "limit, no reset time"
        left = when.timestamp() + RESET_PAD - now
        return left <= 0, f"limit until {when:%H:%M} UTC" if left > 0 else "limit reset passed"
    return now - seen >= WAKE_GAP, "api error"


def glm_session(sess):
    pid = sess.get("pid")
    return isinstance(pid, int) and (L.glm_home() / "sessions" / f"{pid}.json").is_file()


def wake(sx=None, sleep=time.sleep, now=None, log=print):
    """Один проход по панелям ролей; [{line, role, pane, action, woke}] — панели с ошибкой API."""
    sx, now = sx or L.Sys(), time.time() if now is None else now
    st, out = load(), []
    panes = LU.role_panes()
    procs = sx.procs() if panes else None
    for line, role, pane, tty, _path in panes:
        sessions = LU.sessions_on(sx, tty, procs)
        if not (LU.idle_cli(sessions) and glm_session(sessions[0])):
            continue
        shown = LU.screen(pane)
        text = error_block(shown) if shown else None
        if not text:
            st.pop(line, None)
            continue
        sha = hashlib.sha256(text.encode("utf-8")).hexdigest()
        prev = st.get(line)
        rec = prev if isinstance(prev, dict) and prev.get("sha") == sha else {"sha": sha, "seen": now}
        st[line] = rec
        if rec.get("woke"):
            continue
        go, why = due(text, rec["seen"], now)
        got = LU.wake_idle(pane, sleep, sessions[0]) if go else {"action": "no keys: " + why, "woke": False}
        if go:
            rec["woke"] = now
        out.append({"line": line, "role": role, "pane": pane, "action": got["action"], "woke": got["woke"]})
        log(f"glm-wake: {role or line} — {got['action']}")
    st = {k: v for k, v in st.items() if isinstance(v, dict) and now - v.get("seen", 0) < KEEP}
    T.write_private(state_path(), json.dumps(st, ensure_ascii=False))
    return out
