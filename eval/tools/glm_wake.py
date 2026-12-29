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
REWAKE = 3600            # с: та же ошибка после побудки (текст без id запроса) — будить снова не раньше
REVIVED = ("⏺", "❯")    # начало ответа модели и отправленного ввода
ZAI_TZ = timezone(timedelta(hours=8))
ERR_RE = re.compile(r"^\W*API Error\b")  # строка вывода claude («⎿ API Error: …»), не цитата в ответе модели
LIMIT_RE = re.compile(r"\[(1308|1310)\]")
WEEK_RE = re.compile(r"\[1310\]")  # недельный лимит: роли стоят до сброса — пункт владельцу (16.12)
MSK = timezone(timedelta(hours=3))
POISON_RE = re.compile(r"\[1210\]")
# Временный сбой — будить; прочие ошибки API (400, 401, …) клавишами не лечатся: владелец.
RETRY_RE = re.compile(r"API Error:?\s*(5\d\d|529)\b|overloaded|Connection error|ECONNRESET|timed? ?out", re.I)
RESET_RE = re.compile(r"reset at (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)")
RESET_TIGHT = re.compile(r"resetat(\d{4}-\d\d-\d\d)(\d\d:\d\d:\d\d)")  # перенос строки внутри времени (узкая панель)


def state_path():
    return T.conf_dir() / "glm-wake.json"


def load():
    d = L.read_json(state_path())
    return d if isinstance(d, dict) else {}


def error_block(shown):
    """Текст последней ошибки API, если она — последний вывод над строкой ввода; иначе None. Строка с ⏺ (ответ)
    или ❯ (ввод) после ошибки — роль уже ожила: короткий ответ не вытесняет ошибку из ERR_SCAN строк, а новый текст
    блока дал бы новый sha и лишнюю побудку мимо REWAKE."""
    lines = LU.bottom(shown)[-ERR_SCAN:]
    hits = [i for i, ln in enumerate(lines) if ERR_RE.search(ln)]
    if not hits:
        return None
    block = []
    for i, ln in enumerate(lines[hits[-1]:]):
        if LU.rule(ln):  # рамка строки ввода: ошибка кончилась
            break
        if i and ln.lstrip()[:1] in REVIVED:
            return None
        block.append(LU.tidy(ln))
    return " ".join(x for x in block if x) or None


def reset_at(text):
    """Время сброса лимита Z.AI (UTC) из текста ошибки; None — нет или не разобрать."""
    m = RESET_RE.search(text)
    stamp = m.group(1) if m else None
    if not stamp and (m := RESET_TIGHT.search(re.sub(r"\s+", "", text))):
        stamp = f"{m.group(1)} {m.group(2)}"
    if not stamp:
        return None
    try:
        return datetime.strptime(stamp, "%Y-%m-%d %H:%M:%S").replace(tzinfo=ZAI_TZ).astimezone(timezone.utc)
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
    if RETRY_RE.search(text):
        return now - seen >= WAKE_GAP, "api error"
    return False, "api error, not a limit: owner"


def glm_session(sess):
    pid = sess.get("pid")
    return isinstance(pid, int) and (L.glm_home() / "sessions" / f"{pid}.json").is_file()


def week_note(st, text, now, note):
    """Недельный лимит [1310]: один пункт владельцу на время сброса (решение владельца 16.12). Запись живёт до
    сброса, а не KEEP: неделя длиннее двух суток."""
    if not (note and WEEK_RE.search(text)):
        return
    when = reset_at(text)
    if when and when.timestamp() <= now:
        return  # сброс прошёл: роли с этим экраном ещё будятся по одной, пункт не нужен (линза корректности 16.12)
    if any(k.startswith("week:") and isinstance(v, dict) and v.get("until", 0) > now for k, v in st.items()):
        return  # пункт на эту неделю уже есть, в том числе с экрана без времени сброса
    key = f"week:{when:%Y-%m-%dT%H:%M}" if when else "week:?"
    until = when.timestamp() if when else now + KEEP
    st[key] = {"seen": now, "until": until}
    at = f"{when.astimezone(MSK):%d.%m %H:%M} МСК" if when else "время сброса не указано"
    note(f"GLM исчерпан на неделю — до {at}",
         f"Роли GLM Code стоят на лимите Z.AI [1310] до {at}. После сброса glm_wake будит их сам, по одной за проход.\n"
         "Варианты: переключить исполнителя — «Разработка ВЫКЛ», затем «Разработка ВКЛ» → Claude; или ждать сброса.\n"
         "Остаток: python3 -I .claude/scripts/glm_quota.py quota")


def wake(sx=None, sleep=time.sleep, now=None, log=print, note=None):
    """Один проход по панелям ролей; [{line, role, pane, action, woke}] — панели с ошибкой API. Будит не больше
    одной роли за проход (сторож — раз в 10 мин): после сброса роли встают по очереди, а не съедают окно кредитов
    разом холодным контекстом (линза ресурсов 16.12: ~165–196 кредитов на роль за первый вызов после паузы).
    note(title, body) — пункт владельцу о недельном лимите (week_note)."""
    sx, now = sx or L.Sys(), time.time() if now is None else now
    st, out, woken = load(), [], False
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
        week_note(st, text, now, note)
        if rec.get("woke") and now - rec["woke"] < REWAKE:
            continue
        go, why = due(text, rec["seen"], now)
        if go and woken:
            go, why = False, "one wake per pass"
        got = LU.wake_idle(pane, sleep, sessions[0]) if go else {"action": "no keys: " + why, "woke": False}
        if go:
            rec["woke"], woken = now, True
        out.append({"line": line, "role": role, "pane": pane, "action": got["action"], "woke": got["woke"]})
        log(f"glm-wake: {role or line} — {got['action']}")
    st = {k: v for k, v in st.items()
          if isinstance(v, dict) and (now - v.get("seen", 0) < KEEP or v.get("until", 0) > now)}
    T.write_private(state_path(), json.dumps(st, ensure_ascii=False))
    return out
