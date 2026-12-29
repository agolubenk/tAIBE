"""SE-174: роль в меню лимита Claude Code после сброса — закрыть меню и продолжить работу без владельца.

После повторных отказов по лимиту Claude Code открывает меню «What do you want to do?» (`/rate-limit-options`). Пока
оно открыто, сессия не читает ни Monitor, ни тап Нерва: `limit.resume` до неё не доходит. В момент сброса демон Нерва
(`actions.poll_budget`) зовёт `unstick`. Он проходит по панелям ролей сервера `tmux -L agents` и закрывает меню.

Что в коде Claude Code (2.1.326 и 2.1.327, проверено по исходнику в бинарнике):
- порядок пунктов меню не постоянный (пункты «extra usage», «upgrade» бывают первыми) — цифру не нажимаем;
- Esc — `onCancel` меню: меню закрывается; если автопродолжение взведено и ввод пуст, в ввод кладётся `continue`;
- Esc в диалоге разрешения — отказ, не одобрение: ложное совпадение не открывает обход одобрения владельца;
- файл сессии `~/.claude/sessions/<pid>.json`: открыто меню — `status: waiting`, `waitingFor: "dialog open"`;
  диалог разрешения — `waitingFor: "permission prompt"` (так же — любой диалог без своей записи).

Условия линзы Контроля (комментарий `qn4fghzaj96l19z0woc27s92` на SE-174):
- S1: меню — нижний блок видимого экрана (`capture-pane -p` без истории): заголовок, после него только пункты и
  подсказка клавиш; плюс у единственной интерактивной сессии claude на tty панели `waitingFor` = «dialog open».
- S2: одна клавиша (Esc) по совпадению. Потом снова экран и статус: меню нет, сессия не ждёт диалога, внизу строка
  ввода. В ней `continue` — Enter; пусто — текст TEXT и Enter; что-то другое — больше ничего.
- S3: вводится только константа (PREFILL от самого Claude Code или TEXT), `send-keys -l`; с экрана — ничего.
- S4: триггер — сброс в самом демоне (ключ `limit:resume:<сброс>`), не событие журнала; не больше одного Esc на
  панель за сброс — `fresh(line)` у вызывающего (ключ журнала `limit:unstick:<сброс>:<линия>`).
- S5: только панели из записей линий `~/.claude/lineage/*.json` (`terminal: tmux`), у которых панель, tty, pid
  пусковой оболочки и сервер те же, что при открытии (как `tmux_host.close_pane`). Окна владельца записей не имеют.
- S6: CLI нет; зовёт только демон Нерва. Журнал — sha256 совпавших строк, не текст экрана (N1).

SE-187, условие 2 линзы Контроля (`s3e5xjxp…`): панель в режиме tmux (`#{pane_in_mode}` ≠ 0 — copy-mode после
колеса мыши, `set -g mouse on` в `tmux_host.py`) получает клавиши как команды режима: Esc выходит из copy-mode vi, а
Enter уходит в Claude Code или копирует выделение. Поэтому режим проверяется перед каждой клавишей, не один раз за
проход. Если панель в режиме, клавиши нет, исход — `in-mode`. Повтора в этот сброс нет (ключ S4): строку исхода видит
coord.

SE-187 (дизайн — комментарий на карточке 19.11 15:12): ответ — каждая панель ролей с путём (`pane_current_path`, по
нему Нерв выбирает журнал продукта) и исходом; у панели без меню — почему клавиш нет (итог на подъём). D: сессия
`idle` после отказа по лимиту (меню закрыл владелец, ввод пуст) — TEXT и Enter, без Esc. Признак «стоит из-за лимита»
даёт код Нерва (`stuck`, транскрипт читает он); здесь — только статус, экран и клавиши.

SE-219 (coord tAIBE стоял 02.12 16:31–00:37: после Esc в строке ввода был текст, «input not empty», клавиш больше нет):
- Строка из одних констант Нерва (PREFILL, TEXT, их повтор) — свой текст прошлого подъёма: только Enter (условие 1).
- Чужой текст — в тайник Claude Code, не в журнал и не на экран: Ctrl+S (`chat:stash`), TEXT и Enter. После отправки
  Claude Code сам возвращает черновик в строку ввода («draft restored»): текст владельца не теряется и не уходит
  модели. Проверено по исходнику в бинарнике 2.1.334: Ctrl+S — `chat:stash` в контексте Chat (в других контекстах —
  поиск по истории, плагины, агенты, без отправки и одобрения); при непустом вводе `stash()` кладёт текст, режим и
  вставки в тайник и очищает ввод; тайник один — второй Ctrl+S его перезаписал бы; отправка не-команды при тайнике —
  `popStash`; признак тайника под строкой ввода — «draft stashed».
- Условия: версия сессии из её файла не ниже STASH_FROM; ctrl+s не назначен заново в `~/.claude/keybindings.json`
  (линза backend N1 на #575: иначе Ctrl+S сделал бы другое действие); под строкой ввода нет «draft stashed» (тайник
  занят — клавиш нет); после Ctrl+S строка пуста и признак есть, иначе дальше клавиш нет; Enter — только на TEXT
  (условие 1). Каждая клавиша — через `press` (режим панели перед каждой). С экрана по-прежнему ничего не вводится (S3).
- OPS-121: серая подсказка Claude Code в пустой строке ввода — не текст: Ctrl+S прятать нечего, и подъём вставал на
  «stash; not confirmed». Снимок берётся с атрибутами (`capture-pane -e`): тусклый (SGR 2) текст строки ввода — пусто.
- SE-234: Mac проспал сброс дольше ~30 мин — Claude Code сам не продолжает: внизу экрана «Your usage limit has reset»,
  он ждёт Enter (документация, interactive-mode). Строка есть, ввод пуст — один Enter; осталась — TEXT и Enter.
  Сессия стоит на лимите (`stuck`), а статус не `idle` — клавиш нет, но строка идёт в журнал и в дозор.
- Импорт: под `python3 -I` папки скрипта в sys.path нет — она добавляется до `import lineage` (как в tmux_host).
"""
import hashlib
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))  # SE-219: соседние модули и под python3 -I
import lineage as L  # noqa: E402
import tmux_host as T  # noqa: E402

TITLE = "What do you want to do?"
STOP_RE = re.compile(r"\d+\.\s+Stop(?: and wait for limit to reset)?")
WAIT_RE = re.compile(r"\d+\.\s+(?:Wait here, then continue automatically\b.*|Don.t continue automatically)")
OPTION_RE = re.compile(r"\d+\.\s+\S.*")
GUIDE_RE = re.compile(r".*\b(?:Esc|Enter)\b.*\b(?:cancel|confirm|select)\b.*", re.I)
PROMPT_RE = re.compile(r"[>❯](?:\s(?P<draft>.*))?")
CSI_RE = re.compile(r"\x1b\[([0-9;:]*)[ -/]*([@-~])")            # атрибуты в снимке `capture-pane -e`
OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x0e\x0f]")  # гиперссылки и смена набора знаков
HINT_RE = re.compile(r"[│┃\s]*[>❯]\s")
FRAME = "│┃╭╮╰╯─━┌┐└┘❯› \t"
RULE = set("─━-╭╮╰╯┌┐└┘")
NAMED_RULE_RE = re.compile(r"[─━]{8,}\s+[^─━│┃\s][^─━│┃]{0,63}?\s+[─━]{1,8}")  # «──── taibe-plan-czc6 ─» (живой снимок)
MENU_MAX = 12        # строк в блоке меню после заголовка — больше не бывает
INPUT_ZONE = 8       # линия, строка ввода, линия и до 5 строк статуса (живой экран — 2)
PREFILL = "continue"
TEXT = "лимит снят: продолжай с work_state"
OWN_RE = re.compile(rf"(?:\s*(?:{re.escape(TEXT)}|{re.escape(PREFILL)}))+\s*")  # SE-219: свой текст прошлых подъёмов
ASLEEP = "Your usage limit has reset"  # SE-234: сброс прошёл во сне, Claude Code ждёт Enter
STASH_KEY = "C-s"    # SE-219: `chat:stash` Claude Code
STASH_FROM = (2, 1, 334)  # версия, где тайник проверен по исходнику
STASHED = "draft stashed"  # признак тайника под строкой ввода
CTRL_S_RE = re.compile(r"(?<![a-z0-9])(?:ctrl|control)\s*[+-]\s*s(?![a-z0-9])", re.I)  # ctrl+s в keybindings.json
SETTLE = 1.5         # с: экран после клавиши
NO_MATCH = "no keys: status menu, screen differs"
NO_SCREEN = "no keys: status menu, no screen"
IN_MODE = "no keys: in-mode"
AFTER = "no keys: after limit, "  # SE-234: стоит на лимите, статус не idle
IDLE = "idle after limit: "  # D (SE-187): начало действия у сессии idle после отказа по лимиту


def tidy(line):
    return line.strip(FRAME)


def bottom(screen):
    return [ln.rstrip() for ln in screen.splitlines() if ln.strip()]


def menu_lines(screen):
    """Строки меню, если оно — нижний блок экрана (S1), иначе None."""
    lines = bottom(screen)
    heads = [i for i, ln in enumerate(lines) if tidy(ln) == TITLE]
    if not heads:
        return None
    # Линии (и с именем сессии внизу) и пустые строки рамки — не строки меню. Строка ввода «❯» остаётся и не проходит.
    block = [tidy(ln) for ln in lines[heads[-1] + 1:] if not rule(ln) and ln.strip("│┃ \t")]
    if not block or len(block) > MENU_MAX:
        return None
    if not all(OPTION_RE.fullmatch(x) or GUIDE_RE.fullmatch(x) for x in block):
        return None
    if not any(STOP_RE.fullmatch(x) for x in block) or not any(WAIT_RE.fullmatch(x) for x in block):
        return None
    return lines[heads[-1]:]


def rule(line):
    """Линия рамки: только знаки линии или линия с именем сессии внутри (живой снимок 18.11)."""
    s = line.strip()
    return len(s) >= 8 and set(s) <= RULE or bool(NAMED_RULE_RE.fullmatch(s))


def draft(screen):
    """Текст строки ввода Claude Code внизу экрана: '' — пусто, None — строки ввода не видно. Строка ввода — одна
    строка «> текст» или «❯ текст» между двумя нижними линиями (рамкой) в последних INPUT_ZONE строках. Цитата
    выше этой рамки не берётся, а другой ввод в рамке (режим bash «! …», черновик в несколько строк) — None."""
    lines = bottom(screen)[-INPUT_ZONE:]
    rules = [i for i, ln in enumerate(lines) if rule(ln)]
    if len(rules) < 2 or rules[-1] - rules[-2] != 2:
        return None
    m = PROMPT_RE.fullmatch(lines[rules[-1] - 1].strip("│┃ \t"))
    return (m.group("draft") or "").strip() if m else None


def own(text):
    """SE-219: в строке ввода только константы Нерва (PREFILL, TEXT) и их повтор — свой ввод прошлого подъёма."""
    return bool(text) and bool(OWN_RE.fullmatch(text))


def stashed(screen):
    """SE-219: признак тайника Claude Code — «draft stashed» под нижней линией рамки ввода (не в переписке выше)."""
    lines = bottom(screen)[-INPUT_ZONE:]
    rules = [i for i, ln in enumerate(lines) if rule(ln)]
    return bool(rules) and any(STASHED in ln for ln in lines[rules[-1] + 1:])


def slept(screen):
    """SE-234: внизу экрана (у рамки ввода) строка ASLEEP — Claude Code ждёт Enter."""
    return any(tidy(ln).startswith(ASLEEP) for ln in bottom(screen)[-INPUT_ZONE:])


def version(sess):
    """Версия Claude Code из файла сессии, например (2, 1, 334); нет или не разобрать — ()."""
    parts = str(sess.get("version") or "").split(".")
    return tuple(int(p) for p in parts) if len(parts) == 3 and all(p.isdigit() for p in parts) else ()


def role_panes():
    """[(линия, роль, панель, tty, путь)] панелей ролей этого сервера: запись линии и живая панель совпали (S5). Путь —
    `pane_current_path` (метаданные `list-panes`, не экран; в пути бывают пробелы — он последний)."""
    r = T.tmux("list-panes", "-a", "-F", "#{pane_id} #{pane_tty} #{pane_pid} #{pane_current_path}")
    rows = {p[0]: p[1:] for p in (ln.split(None, 3) for ln in r.stdout.splitlines()) if len(p) >= 3}
    server = T.server_info()
    out = []
    for path in sorted(L.ldir().glob("*.json")):
        rec = L.read_json(path)
        if not isinstance(rec, dict) or rec.get("terminal") != "tmux" or not L.valid_line(rec.get("line")):
            continue
        pane = str(rec.get("pane") or "")
        want = [str(rec.get("tty") or ""), str(rec.get("pane_pid") or "")]
        if server and pane in rows and rows[pane][:2] == want and rec.get("server") == server:
            out.append((rec["line"], rec.get("role") or "", pane, want[0], (rows[pane][2:] or [""])[0]))
    return out


def sessions_on(sx, tty, procs=None):
    """Файлы сессий интерактивных claude на tty (дочерние `claude -p` той же панели не в счёт)."""
    out = []
    for p in (procs or sx.procs()).values():
        if L.argv0(p) == "claude" and "/dev/" + p.tty == tty:
            d = L.session_json(p.pid)
            if isinstance(d, dict) and d.get("kind", "interactive") == "interactive":
                out.append(d)
    return out


def in_menu(sessions):
    return len(sessions) == 1 and sessions[0].get("status") == "waiting" and \
        sessions[0].get("waitingFor") == "dialog open"


# Статусы реестра, при которых сессия ждёт ввода: «shell» — то же ожидание, но в фоне идёт shell (Bash в фоне, Monitor).
# 19.12: Контроль r.vs7t с фоновым наблюдателем мёржей после 429 [1308] стоял 3 ч — glm_wake пропускал его как занятого.
WAITING = ("idle", "shell")


def idle_cli(sessions):
    """D1: на tty одна сессия claude из терминала (`entrypoint` cli, не SDK), и она ждёт ввода (WAITING)."""
    return len(sessions) == 1 and sessions[0].get("status") in WAITING and \
        sessions[0].get("entrypoint", "cli") == "cli"


def status_of(sessions):
    """Почему у панели нет меню — для итога подъёма (SE-187 C)."""
    if len(sessions) != 1:
        return f"{len(sessions)} claude sessions" if sessions else "no claude session"
    s = sessions[0]
    return f"status {s.get('status') or '?'}" + (f" ({s['waitingFor']})" if s.get("waitingFor") else "")


def sgr(params, dim, cursor):
    """(тусклый, инверсия) после SGR с этими параметрами. 38/48/58 — цвет: их «2» и «5» — не атрибуты."""
    p = params.split(";")
    i = 0
    while i < len(p):
        n = p[i]
        if n in ("38", "48", "58"):
            i += 4 if p[i + 1:i + 2] == ["2"] else 2
        elif n in ("", "0"):
            dim = cursor = False
        elif n in ("2", "22"):
            dim = n == "2"
        elif n in ("7", "27"):
            cursor = n == "7"
        i += 1
    return dim, cursor


def plain(raw):
    """Снимок `capture-pane -e` → текст экрана. OPS-121: подсказка в строке ввода — весь текст после «❯» тусклый, а
    первый знак может быть под курсором (инверсия) — выброшена; остальное — как без атрибутов."""
    out, dim, cursor = [], False, False
    for ln in OSC_RE.sub("", raw).split("\n"):
        text, marks, pos = "", [], 0
        for m in CSI_RE.finditer(ln):
            text += ln[pos:m.start()]
            marks += [(dim, cursor)] * (m.start() - pos)
            pos = m.end()
            if m.group(2) == "m":
                dim, cursor = sgr(m.group(1), dim, cursor)
        text += ln[pos:]
        marks += [(dim, cursor)] * (len(ln) - pos)
        m = HINT_RE.match(text)
        seen = [marks[i] for i in range(m.end(), len(text)) if not text[i].isspace()] if m else []
        if len(seen) > 1 and any(seen[0]) and all(d for d, _ in seen[1:]):
            text = text[:m.end()]
        out.append(text)
    return "\n".join(out)


def screen(pane):
    r = T.tmux("capture-pane", "-p", "-e", "-t", pane)
    return plain(r.stdout) if r.returncode == 0 else None


def keys(pane, *args):
    return T.tmux("send-keys", "-t", pane, *args).returncode == 0


def in_mode(pane):
    """Панель в режиме tmux (copy-mode, выбор): клавиша ушла бы в команды режима. Нет ответа — тоже режим."""
    r = T.tmux("display-message", "-p", "-t", pane, "#{pane_in_mode}")
    return r.returncode != 0 or r.stdout.strip() != "0"


def press(pane, *args):
    """Клавиша вне режима tmux: 'ok', 'in-mode' (клавиши не было) или 'failed'."""
    if in_mode(pane):
        return "in-mode"
    return "ok" if keys(pane, *args) else "failed"


def digest(lines):
    return hashlib.sha256(json.dumps(lines, ensure_ascii=False).encode("utf-8")).hexdigest()


def finish(pane, want):
    """Условие 1 линзы Контроля на SE-187: Enter — только если строка ввода сейчас равна want. Между прошлым снимком
    и клавишей владелец мог начать печатать: тогда Enter нет, текст остаётся в строке. (хвост исхода, был ли Enter)."""
    shown = screen(pane)
    if shown is None:
        return "; no screen, no enter", False
    if draft(shown) != want:
        return "; typed, no enter", False
    return {"ok": (", enter", True), "in-mode": ("; in-mode, no enter", False),
            "failed": ("; enter failed", False)}[press(pane, "Enter")]


def type_text(pane, sleep):
    """TEXT в пустую строку ввода, затем Enter по условию 1. (хвост исхода, был ли Enter)."""
    got = press(pane, "-l", TEXT)
    if got != "ok":
        return ("; in-mode, no text" if got == "in-mode" else "; text failed"), False
    sleep(SETTLE / 3)
    tail, woke = finish(pane, TEXT)
    return ", text" + tail, woke


def ctrl_s_rebound():
    """SE-219 (backend N1 на #575): '' — в keybindings.json Claude Code нет ctrl+s (файла нет — тоже), иначе причина.
    Файл — CLAUDE_KEYBINDINGS (тесты) или ~/.claude/keybindings.json; любое упоминание ctrl+s — отказ."""
    path = os.environ.get("CLAUDE_KEYBINDINGS") or os.path.join(os.path.expanduser("~"), ".claude", "keybindings.json")
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except FileNotFoundError:
        return ""
    except (OSError, UnicodeError):
        return "keybindings unreadable"
    return "ctrl+s rebound" if CTRL_S_RE.search(text) else ""


def stash_wake(pane, sess, shown, text, sleep):
    """SE-219: чужой текст в строке ввода (shown — снимок, где он виден). Ctrl+S — черновик в тайник, TEXT и Enter по
    условию 1; после отправки Claude Code возвращает черновик в строку ввода. (хвост исхода, был ли Enter); хвост
    начинается с «; input not empty»."""
    tail = "; input not empty"
    if version(sess) < STASH_FROM:
        return tail + f", no keys: no stash in claude {sess.get('version') or '?'}", False
    why = ctrl_s_rebound()
    if why:
        return tail + ", no keys: " + why, False
    if stashed(shown):  # второй Ctrl+S перезаписал бы прежний тайник
        return tail + ", no keys: stash taken", False
    got = press(pane, STASH_KEY)
    if got != "ok":
        return tail + ("; in-mode, no stash" if got == "in-mode" else "; stash failed"), False
    sleep(SETTLE / 3)
    now = screen(pane)
    if now is None or draft(now) != "" or not stashed(now):
        return tail + ", stash; not confirmed, no text", False
    more, woke = type_text(pane, sleep)
    if not woke:
        return tail + ", stash" + more + "; draft in stash", False
    sleep(SETTLE)
    back = screen(pane)
    return tail + ", stash" + more + ("; draft restored" if back is not None and draft(back) == text
                                      else "; draft not seen"), True


def row(kind, action, sha="", woke=False):
    return {"kind": kind, "action": action, "sha256": sha, "woke": woke}


def unstick_pane(sx, pane, tty, sleep, procs=None, stuck=None, wake=True):
    """Одна панель: {kind, action, sha256, woke} или None — ни меню, ни D, клавиш не было. kind: "menu" — статус меню
    (клавиши или строка без клавиш), "idle" — D, None — клавиш нет, строка только в итог. sha256 — строк меню; если
    статус — меню, а экран не совпал или не снят, — нижнего блока экрана (или ''). woke — был Enter: роль работает.
    stuck(сессия) — D2 (код Нерва): '' — сессия стоит из-за лимита этого подъёма, 'no-transcript' — не проверить,
    None — не из-за лимита. wake — у роли открытое задание или это coord (D7): иначе меню закрывается без Enter."""
    sessions = sessions_on(sx, tty, procs)
    if not in_menu(sessions):
        if not (stuck and idle_cli(sessions)):
            return other_status(sessions, stuck, wake)
        why = stuck(sessions[0])
        if why is None:
            return None
        if why or not wake:
            return row(None, "no keys: status idle, " + (why or "no open task"))
        return wake_idle(pane, sleep, sessions[0])
    before = screen(pane)
    if before is None:
        return row("menu", NO_SCREEN)
    menu = menu_lines(before)
    if menu is None:  # живая раскладка не та, что в тестах: приёмка отличит это от «меню не было»
        return row("menu", NO_MATCH, digest(bottom(before)[-MENU_MAX:]))
    sha = digest(menu)
    got = press(pane, "Escape")
    if got != "ok":
        return row("menu", IN_MODE if got == "in-mode" else "esc failed", sha)
    sleep(SETTLE)
    after = screen(pane)
    if after is None or menu_lines(after) is not None:
        return row("menu", "esc; menu stayed", sha)
    if any(s.get("status") == "waiting" for s in sessions_on(sx, tty, procs)):
        return row("menu", "esc; another dialog", sha)
    if not wake:
        return row("menu", "esc; no open task", sha)
    text = draft(after)
    if own(text):  # PREFILL от Claude Code или TEXT прошлого подъёма — только Enter
        tail, woke = finish(pane, text)
    elif text == "":
        tail, woke = type_text(pane, sleep)
    elif text:
        tail, woke = stash_wake(pane, sessions[0], after, text, sleep)
    else:
        tail, woke = "; no input line", False
    return row("menu", "esc" + tail, sha, woke)


def other_status(sessions, stuck, wake):
    """SE-234: сессия стоит на лимите этого подъёма, а статус — не меню и не idle. Клавиш нет (в диалоге Enter — ответ),
    но роль с заданием не молчит: строка в журнал, и дозор проверит, ответила ли она."""
    if not (stuck and wake and len(sessions) == 1 and sessions[0].get("entrypoint", "cli") == "cli"):
        return None
    return row("idle", AFTER + status_of(sessions)) if stuck(sessions[0]) == "" else None


def wake_idle(pane, sleep, sess):
    """D (SE-187): меню закрыто, сессия ждёт ввода. На экране нет меню лимита (D3). Пустая строка ввода — TEXT и Enter;
    в строке PREFILL — его Claude Code кладёт сам после Esc в меню (так ждёт и роль, отложенная D7) — только Enter.
    Esc нет: вне меню он ничего не закрывает, а в чужом диалоге — отказ. SE-219: TEXT прошлого подъёма — только Enter;
    чужой текст — через тайник (stash_wake)."""
    shown = screen(pane)
    if shown is None:
        return row("idle", IDLE + "no keys, no screen")
    if menu_lines(shown) is not None:  # статус не меню, а меню на экране — не наш случай
        return row("idle", IDLE + "no keys, menu on screen", digest(menu_lines(shown)))
    text = draft(shown)
    if own(text):
        tail, woke = finish(pane, text)
        return row("idle", IDLE + (PREFILL if text == PREFILL else "own text") + tail, "", woke)
    if text is None:
        return row("idle", IDLE + "no keys, no input line")
    if text == "" and slept(shown):
        tail, woke = finish(pane, "")
        if woke:
            sleep(SETTLE)
            after = screen(pane)
            if after is not None and draft(after) == "" and slept(after):  # Enter не принят — обычный путь
                tail += "; still waits" + type_text(pane, sleep)[0]
        return row("idle", IDLE + "slept" + tail, "", woke)
    tail, woke = stash_wake(pane, sess, shown, text, sleep) if text else type_text(pane, sleep)
    return row("idle", IDLE + tail[2:], "", woke)


def owner_paused():
    """Пауза владельца (`team_plan.py pause` или ответ «pause» в очереди): очередь подъёма стоит (SE-187, требование
    владельца 3). Те же файлы, что у сторожа ролей."""
    import team_plan as TP
    return TP.pause_path().exists() or TP.queue_pause_path().exists()


def unstick(fresh, sx=None, sleep=time.sleep, stuck=None, only=None, wake=True):
    """Панели ролей этого сервера; only — только эти линии (очередь подъёма — по одной). fresh(линия) — ключа этой
    линии за подъём ещё нет (S4); stuck — D2; wake — D7 (см. unstick_pane). [{line, role, pane, path, kind, action,
    sha256, woke}] — каждая свежая панель; kind None — клавиш нет, action — почему (итог подъёма, ключ не тратит)."""
    sx = sx or L.Sys()
    out = []
    panes = [p for p in role_panes() if fresh(p[0]) and (only is None or p[0] in only)]
    procs = sx.procs() if panes else None  # один `ps -A` на вызов
    for line, role, pane, tty, path in panes:
        try:
            got = unstick_pane(sx, pane, tty, sleep, procs, stuck, wake) or \
                row(None, "no keys: " + status_of(sessions_on(sx, tty, procs)))
        except Exception as e:  # noqa: BLE001 — клавиши прошлых панелей уже нажаты: их строки и ключи не теряются
            got = row("menu", f"error: {type(e).__name__}")
        out.append({"line": line, "role": role, "pane": pane, "path": path, **got})
    return out
