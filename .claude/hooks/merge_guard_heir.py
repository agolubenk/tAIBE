"""
Одна команда, которую merge-guard пускает без разбора текста скрипта (OPS-143, решение владельца
taibe-d-spawn-heir-2312 = A): роль открывает своего наследника —

  bash <основная папка>/eval/tools/spawn_session.sh --handoff <файл> --role <свой ключ>

Обычный разбор её останавливает: скрипт открывает окно в tmux (OPS-82). Проход — только если верно всё:
1. команда — ровно эти слова, из знаков, которые shell не раскрывает: ни кавычек, ни второй команды, ни `VAR=…`;
2. инструмент Bash самой сессии (не субагент), текущая папка — основная: оттуда наследник берёт геном;
3. код и данные, которые исполнит вызов (TRUST), — блоб в блоб HEAD основной папки, HEAD — предок основной ветки
   origin: текст прошёл ревью. Лишний файл с кодом рядом — отказ. Имени файла для доверия мало;
4. имя сессии в реестре — ровно <продукт>-<ключ>-<хвост своей линии>: наследник только свой;
5. сессии нет в списке Контроля, и список читается: вместе с наследником Контролю ушло бы право мёржа (IS-233) —
   наследника Контроля открывает владелец;
6. у линии нет наследника (heir.py: метка в ~/.claude/sessions/heirs, закрытой от записи, или запись окна);
7. в окружении сессии нет переменных, которые меняют скрипт (SPAWN_*, папки линий и т. п.);
8. handoff — обычный файл владельца в папке handoff проекта, без ссылок в пути.
Любой сбой проверки — не проход: команда идёт в обычный разбор и получает прежний отказ. Решение хука это не ослабляет
ни для какой другой формы. Пропуск по памяти и числу сессий и атомарность «одного наследника» — в heir.py.
"""
import importlib.util
import os
import re
import stat
import sys
from pathlib import Path

import merge_guard_identity as identity
from merge_guard_git import CODE_EXT, FILE_MAX, blob_id, git_out

HOME_CLAUDE = Path.home() / ".claude"
FORM = re.compile(r"bash (/[A-Za-z0-9_./+-]+) --handoff (/[A-Za-z0-9_./+-]+\.md) --role ([a-z]+(?:-[2-9])?)")
SCRIPT = "eval/tools/spawn_session.sh"
CLAIM = "eval/tools/heir.py"  # без него в скрипте нет ни пропуска, ни метки
# Что исполняет или отдаёт наследнику вызов: сам скрипт и соседи, продукты, проверка handoff, геном, пусковые файлы.
TRUST = ("eval/tools", "eval/nerve", "eval/evolve", "eval/pipeline/genome", "eval/prompts", ".claude/scripts", "instances")
ENV_DENY = {"TAIBE_LINEAGE_DIR", "TAIBE_HARNESS_FILE", "CLAUDE_SESSIONS_DIR", "CLAUDE_PROJECTS_DIR", "LINEAGE_OSASCRIPT",
            "BASH_ENV", "ENV", "PYTHONPATH", "PYTHONHOME"}
CLAUDE_BINS = {"", "claude", "glm_role.sh"}  # их spawn_session.sh заменяет выбором владельца (harness.py)
HANDOFF_MAX = 1 << 20


def heir_code(root):
    """heir.py основной папки (в нём и lineage — L): метку хук и скрипт ищут одним кодом. sys.path — как был."""
    path = list(sys.path)
    try:
        spec = importlib.util.spec_from_file_location("heir", Path(root) / CLAIM)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        sys.path[:] = path


def control_problem(sid, name, control, err):
    """"" — сессия точно не Контроль; иначе причина. Совпало хоть что-то (id, его начало, имя) — Контроль."""
    if err:
        return f"список Контроля не прочесть ({err})"
    if any(e and (sid.startswith(e) or e == name) for e in control):
        return "наследника Контроля открывает владелец: вместе с ним переходит право мёржа"
    return ""


def _bytes(path):
    """Байты обычного файла path (не ссылки) или None."""
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        return f.read() if stat.S_ISREG(st.st_mode) and st.st_size <= FILE_MAX else None


def untrusted(root):
    """"" — папки TRUST основной папки равны её HEAD, а HEAD влит в основную ветку origin; иначе первое расхождение."""
    head, tip = (git_out(root, "rev-parse", "-q", "--verify", r) for r in ("HEAD^{commit}", "refs/remotes/origin/HEAD^{commit}"))
    if not head or not tip or git_out(root, "merge-base", head, tip) != head:
        return "HEAD основной папки не влит в основную ветку origin"
    known = {}
    for entry in filter(None, git_out(root, "ls-tree", "-r", "-z", head, "--", *TRUST).split("\0")):
        meta, _, rel = entry.partition("\t")
        mode, kind, oid = (meta.split() + ["", "", ""])[:3]
        if kind != "blob" or mode not in ("100644", "100755"):
            return rel
        known[rel] = oid
    if SCRIPT not in known or CLAIM not in known:
        return f"в HEAD основной папки нет {SCRIPT} или {CLAIM}"
    for d in TRUST:
        top = os.path.join(root, d)
        if os.path.realpath(top) != top:
            return d
        for folder, dirs, files in os.walk(top):
            rel = os.path.relpath(folder, root)
            if any(os.path.islink(os.path.join(folder, x)) for x in dirs):
                return rel
            if os.path.basename(folder) == "__pycache__":
                continue
            for name in files:
                if name.endswith(CODE_EXT) and f"{rel}/{name}" not in known:
                    return f"{rel}/{name}"
    for rel, oid in known.items():
        try:
            data = _bytes(os.path.join(root, rel))
        except OSError:
            return rel
        if data is None or blob_id(data, len(oid)) != oid:
            return rel
    return ""


def handoff_problem(path, root):
    """"" — файл handoff можно отдать наследнику; иначе причина."""
    base = os.path.join(os.path.realpath(HOME_CLAUDE), "projects", re.sub(r"[^A-Za-z0-9]", "-", root), "handoff") + "/"
    if os.path.realpath(path) != path or not path.startswith(base):
        return f"handoff — обычный файл в {base} без ссылок в пути"
    st = os.lstat(path)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or not 0 < st.st_size <= HANDOFF_MAX:
        return "handoff пустой, больше 1 МБ или не ваш файл"
    return ""


def env_problem(env, line):
    bad = sorted(k for k in env if k.startswith("SPAWN_") or k in ENV_DENY)
    if bad:
        return "в окружении сессии " + ", ".join(bad)
    if os.path.basename(env.get("CLAUDE_BIN", "")) not in CLAUDE_BINS:
        return "в окружении сессии чужой CLAUDE_BIN"
    if env.get("TAIBE_LINEAGE", line) != line:
        return "TAIBE_LINEAGE — не линия этой сессии"
    return ""


def heir_problem(data, get_sessions, get_control, env=None, root=None):
    """"" — вызов из шапки файла, пропустить; None — команда не об этом; иначе — чего не хватает (к тексту отказа)."""
    cmd = (data.get("tool_input") or {}).get("command") if isinstance(data.get("tool_input"), dict) else None
    if not isinstance(cmd, str) or "spawn_session.sh" not in cmd or "--handoff" not in cmd:
        return None
    try:
        why = _problem(data, cmd, get_sessions, get_control, os.environ if env is None else env,
                       os.path.realpath(root or identity.MAIN_ROOT))
    except Exception as exc:  # noqa: BLE001 — сбой проверки (и GitTimeout) — не проход
        why = f"проверка не прошла ({exc.__class__.__name__})"
    return why and f". Своего наследника роль открывает сама, но сейчас: {why}"


def _problem(data, cmd, get_sessions, get_control, env, root):
    m = FORM.fullmatch(cmd)
    if data.get("tool_name") != "Bash" or not m or m.group(1) != os.path.join(root, SCRIPT):
        return f"только одна команда целиком: bash {root}/{SCRIPT} --handoff <файл .md> --role <свой ключ>"
    if data.get("agent_id"):
        return "наследника открывает сама роль, не субагент"
    if os.path.realpath(str(data.get("cwd") or "")) != root:
        return f"сначала отдельной командой cd {root}"
    if why := untrusted(root):
        return f"код слоя в основной папке не с основной ветки origin: {why}"
    sid, role = str(data.get("session_id", "")), m.group(3)
    code = heir_code(root)  # после untrusted: код линии и метки — с основной ветки
    line = code.L.transcript_line(sid) or ""
    if not code.L.valid_line(line) or "." not in line:
        return "у сессии нет линии"
    if why := env_problem(env, line):
        return why
    names = [str(s.get("name", "")) for s in get_sessions() if s.get("sessionId") == sid]
    if not env.get("TAIBE_PRODUCT") or names != [f"{env['TAIBE_PRODUCT']}-{role}-{line.rpartition('.')[2]}"]:
        return "--role — только свой ключ: наследник чужой роли не открывается"
    if why := control_problem(sid, names[0], *get_control()):
        return why
    if code.heir_of(line, role):
        return "наследник у этой сессии уже есть, второй не открывается; он не поднялся — сообщите координатору"
    return handoff_problem(m.group(2), root)
