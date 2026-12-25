"""
merge-guard: инструмент под другим именем — ссылка или копия бинарника (SE-223).

`ln -s …/git bin/swiftc; ./bin/swiftc push origin HEAD:main`: имя команды бралось из пути (`swiftc`), ссылка не
раскрывалась — git-разбора не было. Здесь имя берётся у цели ссылки (`os.path.realpath`), у копии — по личности
файла (dev/ino или размер и sha256 против git/gh из PATH; потолок чтения — бинарь gh до 56 МиБ), у файла, который
пишет та же команда (его ещё нет), — догадка по аргументам, как у скрытого имени (SE-78: `$` в exe). Имя без пути
(`PATH="$PWD/bin:$PATH" swiftc push`) ищется в PATH из присваивания той же команды. Остаток (карточка SE-223):
копия, изменённая хоть на байт, и инструмент, которого нет ни в PATH, ни в ссылке.
"""
import hashlib
import os
import re
import stat

from merge_guard_files import ANY, open_regular
from merge_guard_shell import EXEC_MAGIC, SHELLS, SUBST, command_name, is_lost, launcher

KNOWN = {"git", "gh", "curl", "wget", "http", "xh"} | SHELLS  # инструменты, что узнаются по имени (и в launcher)
TOOLS = ("git", "gh")  # с бинарниками этих инструментов сверяется личность копии
FIXED_PATH = ("/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin")
IDENTITY_MAX = 64 * 1024 * 1024  # бинарь gh — до 56 МиБ, git — около 4 МиБ
PATH_ASSIGN = re.compile(r"(?:^|[\s;&|(])PATH=(\"[^\"]*\"|'[^']*'|[^\s;&|)]+)")
PWD_VAR = re.compile(r"\$\{?PWD\}?")
PATH_VAR = re.compile(r"\$\{?PATH\}?")


def _written(base, written):
    """Файл с этим именем пишет та же команда: `written` — имена, не пути; ANY и маркеры (с `/`) — не имя файла."""
    names = {w.casefold() for w in written if w and not w.startswith(ANY)}
    return bool(base) and base.casefold() in names


def _path_dirs(text, cwd):
    """Папки PATH из присваивания той же команды: `PATH="$PWD/bin:$PATH" swiftc …`. `$PWD` — папка shell, `$PATH` —
    PATH хука; элемент с другой переменной не виден."""
    dirs = []
    for m in PATH_ASSIGN.finditer(text or ""):
        value = PWD_VAR.sub(lambda _: cwd, m.group(1).strip("'\""))
        value = PATH_VAR.sub(lambda _: os.environ.get("PATH", ""), value)
        dirs += [d for d in value.split(":") if d and "$" not in d and not is_lost(d)]
    return dirs


def _sha(f):
    h = hashlib.sha256()
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
    return h.digest()


def _candidates():
    """Бинарники git/gh из PATH и обычных папок: (инструмент, раскрытый путь, stat) без повторов."""
    out, seen = [], set()
    dirs = [d for d in os.environ.get("PATH", "").split(":") if d] + list(FIXED_PATH)
    for d in dict.fromkeys(dirs):
        for tool in TOOLS:
            try:
                real = os.path.realpath(os.path.join(d, tool))
                st = os.stat(real)
            except OSError:
                continue
            if real not in seen and stat.S_ISREG(st.st_mode):
                seen.add(real)
                out.append((tool, real, st))
    return out


def _binary_tool(path):
    """Инструмент, чей бинарник лежит по пути path (ссылка уже раскрыта): git/gh по dev/ino (жёсткая ссылка) или
    размеру и sha256 (копия), потолок чтения IDENTITY_MAX. Не бинарник ядра (EXEC_MAGIC) или не наш — None."""
    f = open_regular(path)
    if f is None:
        return None
    try:
        with f:
            if not f.read(4096).startswith(EXEC_MAGIC):
                return None
            st = os.fstat(f.fileno())
            for tool, cpath, cst in _candidates():
                if (cst.st_dev, cst.st_ino) == (st.st_dev, st.st_ino):
                    return tool
                if cst.st_size == st.st_size and st.st_size <= IDENTITY_MAX:
                    g = open_regular(cpath)
                    if g is not None:
                        f.seek(0)
                        with g:
                            if _sha(f) == _sha(g):
                                return tool
    except OSError:
        return None
    return None


def alias_argv(a, exe, cwd, whole):
    """(a, exe) с именем инструмента по цели: ссылка раскрывается, копия узнаётся по личности файла; путь, который
    пишет та же команда (файла ещё нет), получает `$` в exe — догадка по аргументам, как у скрытого имени (SE-78);
    имя без пути — из PATH присваивания той же команды (`PATH="$PWD/bin:$PATH" swiftc push`)."""
    if not exe or SUBST in exe or is_lost(exe):
        return a, exe
    base = os.path.basename(exe)
    known = base.lower() in KNOWN or launcher(base)
    if "/" in exe:
        path = "" if "$" in exe else os.path.realpath(os.path.join(cwd, os.path.expanduser(exe)))
    elif "$" not in base and not known:
        path = next((os.path.realpath(os.path.join(d, base)) for d in _path_dirs(whole[4][1], cwd)
                     if os.path.exists(os.path.join(d, base))), "")
    else:
        path = ""
    if path and not os.path.exists(path):  # файла ещё нет (ссылка/копия создаётся той же командой)
        path = ""
    if not path:
        return (["$" + exe] + a[1:], "$" + exe) if "$" not in exe and _written(base, whole[3] or ()) else (a, exe)
    name = command_name(os.path.basename(path))
    if name != command_name(base) and (name in KNOWN or launcher(name)):
        return [name] + a[1:], path
    tool = _binary_tool(path) if name not in KNOWN and not launcher(name) else None
    if tool or name != command_name(base):
        return [tool or name] + a[1:], path
    return a, exe
