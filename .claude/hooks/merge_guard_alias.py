"""
merge-guard: инструмент под другим именем — ссылка или копия бинарника (SE-223).

`ln -s …/git bin/swiftc; ./bin/swiftc push origin HEAD:main`: имя команды бралось из пути (`swiftc`), ссылка не
раскрывалась — git-разбора не было. Здесь имя берётся у цели ссылки (`os.path.realpath`), у копии — по личности
файла (dev/ino или размер и sha256 против git/gh из PATH; потолок чтения — бинарь gh до 56 МиБ), у файла, имя
которого по словам команды пишет она сама (личность его до запуска неизвестна), — догадка по аргументам, как у
скрытого имени (SE-78: `$` в exe). Имя без пути (`PATH="$PWD/bin:$PATH" swiftc push`) ищется в PATH из присваивания
той же команды. Остаток (карточка SE-223): копия, изменённая хоть на байт, инструмент вне PATH и обычных папок,
запись файла интерпретатором (`python3 -c 'os.symlink(…)' && ./x push`) — её `written` пуст.
"""
import hashlib
import os
import re
import stat
from functools import lru_cache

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


@lru_cache(maxsize=16)
def _path_dirs(text, cwd):
    """Папки PATH из присваивания той же команды: `PATH="$PWD/bin:$PATH" swiftc …`. `$PWD` — папка shell, `$PATH` —
    PATH хука; элемент с другой переменной не виден. Один текст команды — один поиск (SE-170)."""
    if "PATH=" not in (text or ""):
        return []
    dirs = []
    for m in PATH_ASSIGN.finditer(text):
        value = PWD_VAR.sub(lambda _: cwd, m.group(1).strip("'\""))
        value = PATH_VAR.sub(lambda _: os.environ.get("PATH", ""), value)
        dirs += [d for d in value.split(":") if d and "$" not in d and not is_lost(d)]
    return dirs


def _sha(f):
    h = hashlib.sha256()
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
    return h.digest()


_cands = {}  # строка PATH → [(инструмент, раскрытый путь, stat)]: один скан на значение PATH
_tool_of = {}  # (dev, ino, размер, mtime) → инструмент или None: та же копия не хэшируется дважды


def _candidates():
    """Бинарники git/gh из PATH и обычных папок: (инструмент, раскрытый путь, stat) без повторов."""
    path = os.environ.get("PATH", "")
    if path not in _cands:
        out, seen = [], set()
        for d in dict.fromkeys([d for d in path.split(":") if d] + list(FIXED_PATH)):
            for tool in TOOLS:
                try:
                    real = os.path.realpath(os.path.join(d, tool))
                    st = os.stat(real)
                except OSError:
                    continue
                if real not in seen and stat.S_ISREG(st.st_mode):
                    seen.add(real)
                    out.append((tool, real, st))
        _cands[path] = out
    return _cands[path]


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
            key = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
            if key not in _tool_of:
                _tool_of[key] = next((tool for tool, cpath, cst in _candidates() if _same(f, st, cpath, cst)), None)
            return _tool_of[key]
    except OSError:
        return None


def _same(f, st, cpath, cst):
    """Тот же бинарник: dev/ino (жёсткая ссылка) или размер и sha256 (копия) в пределах IDENTITY_MAX."""
    if (cst.st_dev, cst.st_ino) == (st.st_dev, st.st_ino):
        return True
    if cst.st_size != st.st_size or st.st_size > IDENTITY_MAX:
        return False
    g = open_regular(cpath)
    if g is None:
        return False
    f.seek(0)
    with g:
        return _sha(f) == _sha(g)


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
        path = next((os.path.realpath(os.path.join(cwd, d, base)) for d in _path_dirs(whole[4][1], cwd)
                     if os.path.exists(os.path.join(cwd, d, base))), "")
    else:
        path = ""
    if path and not os.path.exists(path):  # файла ещё нет (ссылка/копия создаётся той же командой)
        path = ""
    if path:
        name = command_name(os.path.basename(path))
        if name != command_name(base) and (name in KNOWN or launcher(name)):  # имя цели: ссылка или копия
            return [name] + a[1:], path
        tool = _binary_tool(path) if name not in KNOWN and not launcher(name) else None
        if tool:  # копия или жёсткая ссылка на бинарник git/gh
            return [tool] + a[1:], path
    if "$" not in exe and _written(base, whole[3] or ()):  # тот же файл пишет та же команда — личность не видна
        return ["$" + exe] + a[1:], "$" + exe
    return a, exe
