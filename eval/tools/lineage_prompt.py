"""Линия сессии из первого промпта её транскрипта: правило чтения, дома транскриптов и замыкание (TB-242).

Вынесено из lineage.py (лимит 500 строк, .claude/rules/01-base.md): prompt_text, first_prompt_line,
transcript_line, session_line и всё, от чего они зависят. Только stdlib; lineage.py импортирует и реэкспортирует
эти имена (L.first_prompt_line, L.session_line, L.session_json и т. д.). Обратного импорта lineage.py нет.

Потолок строки строгий: readline(PROMPT_MAX_BYTES + 1); строка не уместилась — None, хвост строки не читается.
"""
import json
import os
import re
from pathlib import Path

LINE_RE = re.compile(r"^r(\.[a-z0-9]+)*$")
# Линия в первом сообщении spawn_session.sh: « Линия: <линия> (поколение N) — метка session …». Якорь на хвост: цитата
# чужой линии («Линия: r.x» из handoff) без него не совпадает (TB-122, как HR #602).
LINE_ARG_RE = re.compile(r"Линия: (r(?:\.[a-z0-9]+)+) \(поколение \d+\) — метка session")
# Начало первого сообщения spawn_session.sh (first_message: роль с пусковым файлом, роль-наследник, наследник без
# роли). Из транскрипта линия читается только из первой строки первого промпта, которая так начинается: вставленный
# handoff с цитатой чужого первого сообщения начинается иначе.
SPAWN_HEAD_RE = re.compile(r"Сборка Т3, ключ реестра [a-z0-9_-]+, роль \d+[,.] |Наследник сессии\. Handoff: ")
PROMPT_MAX_BYTES = 1 << 20      # строка транскрипта длиннее — вывод инструмента или картинка, не первое сообщение
TRANSCRIPT_MAX_BYTES = 8 << 20  # потолок чтения транскрипта на вызов


def sessions_dir():
    return Path(os.environ.get("CLAUDE_SESSIONS_DIR") or Path.home() / ".claude" / "sessions")


def projects_dir():
    return Path(os.environ.get("CLAUDE_PROJECTS_DIR") or Path.home() / ".claude" / "projects")


# Харнесс-агностичность (владелец 16.12, eval/tools/harness.py): роль на GLM — тот же Claude Code с
# CLAUDE_CONFIG_DIR=~/.glm-code, её sessions/<pid>.json и транскрипты лежат там. Живые сессии, линии и сторожа
# смотрят все дома; переменные CLAUDE_SESSIONS_DIR / CLAUDE_PROJECTS_DIR (тесты, ручной разбор) — только свой.
def glm_home():
    """Конфиг-дом glm-code (CLAUDE_CONFIG_DIR его сессий): GLM_CODE_HOME или ~/.glm-code."""
    return Path(os.environ.get("GLM_CODE_HOME") or Path.home() / ".glm-code")


def homes():
    """Конфиг-дома харнессов: ~/.claude (claude) и дом glm-code. Первый — основной."""
    return [Path.home() / ".claude", glm_home()]


def sessions_dirs():
    return [sessions_dir()] if os.environ.get("CLAUDE_SESSIONS_DIR") else [h / "sessions" for h in homes()]


def projects_dirs():
    return [projects_dir()] if os.environ.get("CLAUDE_PROJECTS_DIR") else [h / "projects" for h in homes()]


def session_files():
    """Файлы sessions/*.json всех домов, по имени внутри дома."""
    return [f for d in sessions_dirs() if d.is_dir() for f in sorted(d.glob("*.json"))]


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def session_json(pid):
    """sessions/<pid>.json сессии pid из любого дома. Файл есть в двух домах (старый pid в одном, живой в другом) —
    свежий по mtime: живая сессия пишет свой файл при каждой смене статуса."""
    found = []
    for d in sessions_dirs():
        f = d / f"{pid}.json"
        try:
            found.append((f.stat().st_mtime, f))
        except OSError:
            continue
    return read_json(max(found)[1]) if found else None


def norm(s):
    return " ".join(str(s or "").split())


def valid_line(line):
    return bool(line) and LINE_RE.match(line) is not None


def prompt_text(row):
    """Текст промпта пользователя из строки транскрипта; "" — служебная строка или только tool_result. Блоки — через
    перевод строки: склейка пробелом собирала бы якорь из хвоста одного блока и начала другого."""
    if not isinstance(row, dict) or row.get("type") != "user" or row.get("isMeta"):
        return ""
    msg = row.get("message")
    c = msg.get("content") if isinstance(msg, dict) else None
    if isinstance(c, str):
        return c
    return "\n".join(str(x.get("text", "")) for x in c or [] if isinstance(x, dict) and x.get("type") == "text")


def capped_line(fh, cap=PROMPT_MAX_BYTES, piece=1 << 16):
    """Строка файла до cap + 1 байта: куски по piece, чтобы пик памяти не зависел от длины строки (TB-242).
    Не уместилась — возвращается cap + 1 байт без перевода строки, хвост строки из файла не читается."""
    out = bytearray()
    while len(out) <= cap:
        chunk = fh.readline(min(piece, cap + 1 - len(out)))
        if not chunk:
            break
        out += chunk
        if chunk.endswith(b"\n"):
            break
    return out


def first_prompt_line(path, max_lines=400):
    """Линия из первой строки первого промпта с текстом, если строка — первое сообщение spawn_session.sh
    (SPAWN_HEAD_RE); иначе None. Две разные линии в ней — None: какая своя, не понять. Строка транскрипта длиннее
    PROMPT_MAX_BYTES — None без чтения её хвоста: capped_line берёт не больше PROMPT_MAX_BYTES + 1 байта (TB-242)."""
    seen = 0
    with open(path, "rb") as fh:
        for _ in range(max_lines):
            raw = capped_line(fh)
            if not raw:
                break
            seen += len(raw)
            if seen > TRANSCRIPT_MAX_BYTES:
                break
            if len(raw) > PROMPT_MAX_BYTES:
                return None
            if b'"user"' not in raw:
                continue
            try:
                text = prompt_text(json.loads(raw.decode("utf-8", errors="replace")))
            except ValueError:
                continue
            if not text.strip():
                continue
            first = text.lstrip().split("\n", 1)[0]  # только первый промпт: дальше линии чужих сессий в цитатах
            if not SPAWN_HEAD_RE.match(first):
                return None
            found = set(LINE_ARG_RE.findall(first))
            return found.pop() if len(found) == 1 else None
    return None


def transcript_line(session_id):
    """Линия из первого промпта транскрипта: у сессии, поднятой через --resume, нет ни TAIBE_LINEAGE, ни первого
    сообщения в аргументах (так 05.11 воскресили роли после лимита). Правило чтения — first_prompt_line (TB-122)."""
    if not re.fullmatch(r"[0-9a-f-]{36}", str(session_id or "")):
        return None
    for f in [f for d in projects_dirs() for f in sorted(d.glob(f"*/{session_id}.jsonl"))]:
        try:
            return first_prompt_line(f)
        except OSError:
            continue
    return None


def session_line(sx, p):
    """Линия сессии p: окружение → «Линия:» в аргументах → первый промпт транскрипта (sessions/<pid>.json того же
    старта, иначе pid уже у другого процесса)."""
    line = sx.env_line(p.pid)
    if valid_line(line or ""):
        return line
    m = LINE_ARG_RE.search(p.command)
    if m:
        return m.group(1)
    d = session_json(p.pid)
    if isinstance(d, dict) and norm(d.get("procStart")) == norm(p.start):
        return transcript_line(d.get("sessionId"))
    return None
