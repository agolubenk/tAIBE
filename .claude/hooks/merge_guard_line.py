"""Линия сессии для merge-guard (OPS-88, TB-120): своё чтение первого промпта транскрипта и защита кода линии.

Своё чтение в защищённой папке хуков: merge-guard не исполняет `eval/tools/lineage.py` основной папки — правка
этого файла меняла бы вердикт хука. Правила те же, что у `lineage_prompt.first_prompt_line` (TB-242; паритет —
`test_merge_guard_line.py`), включая строгий потолок: строка транскрипта длиннее PROMPT_MAX_BYTES любого типа —
None без чтения хвоста. Код линии (`eval/tools/lineage.py`, `lineage_*.py`) в основной папке хук не даёт править
мимо PR; копию в worktree — можно: хук её не исполняет.
"""
import fnmatch
import json
import os
import re
from pathlib import Path

from merge_guard_home import realpath

GUARDED_CLAUDE_FILES = {"settings.json", "settings.local.json", "merge-guard.json", "merge-guard.local.json"}
GUARDED_CLAUDE_DIRS = ("rules", "hooks")
LINEAGE_FILES = ("lineage.py",)
LINEAGE_GLOB = "lineage_*.py"
# Путь к коду линии собран из частей: 'eval', 'tools', 'lineage.py' (os.path.join, склейка строк) — как JOINED_CLAUDE.
JOINED_LINEAGE = re.compile(r"""['"](?:eval|tools)[^\n]{0,160}?lineage[\w]*\.py['"]""", re.S | re.I)

# Линия в первом сообщении spawn_session.sh: « Линия: <линия> (поколение N) — метка session …». Якорь на хвост: цитата
# чужой линии («Линия: r.x» из handoff) без него не совпадает (TB-122, как HR #602).
LINE_ARG_RE = re.compile(r"Линия: (r(?:\.[a-z0-9]+)+) \(поколение \d+\) — метка session")
# Начало первого сообщения spawn_session.sh: роль с пусковым файлом, роль-наследник, наследник без роли.
SPAWN_HEAD_RE = re.compile(r"Сборка Т3, ключ реестра [a-z0-9_-]+, роль \d+[,.] |Наследник сессии\. Handoff: ")
PROMPT_MAX_BYTES = 1 << 20      # строка транскрипта длиннее — вывод инструмента или картинка, не первое сообщение
TRANSCRIPT_MAX_BYTES = 8 << 20  # потолок чтения транскрипта на вызов


def lineage_path(root, f):
    """f (путь в casefold) — код линии в основной папке: eval/tools/lineage.py и lineage_*.py. root — основная папка
    или worktree: берётся её основная папка до /worktrees/, копию в worktree хук не исполняет и не защищает."""
    main = realpath(root).split("/worktrees/", 1)[0]
    d = os.path.join(main, "eval", "tools").casefold()
    name = os.path.basename(f)
    return os.path.dirname(f) == d and (name in LINEAGE_FILES or fnmatch.fnmatchcase(name, LINEAGE_GLOB))


def prompt_text(row):
    """Текст промпта пользователя из строки транскрипта; \"\" — служебная строка или только tool_result. Блоки — через
    перевод строки: склейка пробелом собирала бы якорь из хвоста одного блока и начала другого."""
    if not isinstance(row, dict) or row.get("type") != "user" or row.get("isMeta"):
        return ""
    msg = row.get("message")
    c = msg.get("content") if isinstance(msg, dict) else None
    if isinstance(c, str):
        return c
    return "\n".join(str(x.get("text", "")) for x in c or [] if isinstance(x, dict) and x.get("type") == "text")


def first_prompt_line(path, max_lines=400):
    """Линия из первой строки первого промпта с текстом, если строка — первое сообщение spawn_session.sh
    (SPAWN_HEAD_RE); иначе None. Две разные линии в ней — None: какая своя, не понять. Строка транскрипта длиннее
    PROMPT_MAX_BYTES — None без чтения её хвоста (readline берёт только PROMPT_MAX_BYTES + 1 байт)."""
    seen = 0
    with open(path, "rb") as fh:
        for _ in range(max_lines):
            raw = fh.readline(PROMPT_MAX_BYTES + 1)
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


def projects_dirs():
    """Папки проектов транскриптов: ~/.claude/projects и дом glm-code; CLAUDE_PROJECTS_DIR (тесты) — только свой."""
    if os.environ.get("CLAUDE_PROJECTS_DIR"):
        return [Path(os.environ["CLAUDE_PROJECTS_DIR"])]
    homes = [Path.home() / ".claude", Path(os.environ.get("GLM_CODE_HOME") or Path.home() / ".glm-code")]
    return [h / "projects" for h in homes]


def transcript_line(session_id):
    """Линия из первого промпта транскрипта сессии (--resume не несёт TAIBE_LINEAGE); None — линии нет или не прочесть."""
    if not re.fullmatch(r"[0-9a-f-]{36}", str(session_id or "")):
        return None
    for f in [f for d in projects_dirs() for f in sorted(d.glob(f"*/{session_id}.jsonl"))]:
        try:
            return first_prompt_line(f)
        except OSError:
            continue
    return None


_CLAUDE_DIRS = {}


def claude_dirs(roots, home_claude, home_glm):
    """Папки .claude корней/домов (casefold realpath) — кэш на решение (SE-193)."""
    key = tuple(roots)
    if key not in _CLAUDE_DIRS:
        _CLAUDE_DIRS[key] = {os.path.join(os.path.realpath(r), ".claude").casefold() for r in roots} | {
            os.path.realpath(home_claude).casefold(), os.path.realpath(home_glm).casefold()}
    return _CLAUDE_DIRS[key]
