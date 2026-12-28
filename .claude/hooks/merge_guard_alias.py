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
import shutil
import stat
import sys
from functools import lru_cache

from merge_guard_files import ANY, open_regular, rewritten
from merge_guard_shell import EXEC_MAGIC, SHELLS, SUBST, command_name, is_lost, launcher, strip_prefix
from merge_guard_vars import ASSIGN, DECLARE, substitute, words

_name = command_name  # так зовут её правила SE-90 п. 1–4

KNOWN = {"git", "gh", "curl", "wget", "http", "xh"} | SHELLS  # инструменты, что узнаются по имени (и в launcher)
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


def _sha_fh(f):
    h = hashlib.sha256()
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
    return h.digest()


_cands = {}  # строка PATH → [(инструмент, раскрытый путь, stat)]: один скан на значение PATH
_tool_of = {}  # (dev, ino, размер, mtime) → инструмент или None: та же копия не хэшируется дважды


def _shim():
    """Личность /usr/bin/git на macOS: это шим xcrun (тот же файл у /usr/bin/swiftc, python3, …), не git."""
    try:
        st = os.stat("/usr/bin/git")
    except OSError:
        return None
    return (st.st_dev, st.st_ino) if sys.platform == "darwin" and stat.S_ISREG(st.st_mode) else None


def _candidates():
    """Бинарники git/gh из PATH и обычных папок: (инструмент, раскрытый путь, stat) без повторов. На macOS
    /usr/bin/git — заглушка xcrun, общий inode со всеми /usr/bin-заглушками (`swiftc`, `python3`…): не git."""
    path = os.environ.get("PATH", "")
    if path not in _cands:
        shim, out, seen = _shim(), [], set()
        for d in dict.fromkeys([d for d in path.split(":") if d] + list(FIXED_PATH)):
            for tool in TOOLS:
                try:
                    real = os.path.realpath(os.path.join(d, tool))
                    st = os.stat(real)
                except OSError:
                    continue
                if (st.st_dev, st.st_ino) == shim:
                    continue  # шим xcrun — не личность git (иначе swiftc с PATH=…:$PATH — «git»)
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
        return _sha_fh(f) == _sha_fh(g)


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


# --- SE-90 п. 1–4: идентичность, метки копирования, папки PATH ---
TOOLS = ("git", "gh", "curl", "wget", "http", "xh")
MARK = "\0tool/"  # в written: имя, под которым та же команда кладёт инструмент (`\0` в имени файла не бывает)
ANY_TOOL = MARK + "*"  # то же, но имя не видно (`cp "$G" bin/`)
PATH_KEY = "\0path"  # ключ env: папки PATH, заданные текстом
HIDDEN = "\0hidden"  # папка PATH, которую разбор не видит
COPIERS = {"ln", "cp", "install", "ditto", "rsync", "mv", "gln", "gcp", "ginstall"}
ENV_VALUED = {"-u", "-P", "-C", "-S"}  # опции env со значением в следующем слове (BSD и GNU)
WROTE = "\0wrote"  # в written: текст запускает интерпретатор — его записей разбор не видит
DEVICES = {"null", "zero", "stdin", "stdout", "stderr", "tty"}  # имена из `2>/dev/null`, `>/dev/stderr`: не запись файла
VALUED = {"-m", "-o", "-g", "-B", "-S", "-M", "-e", "-f", "--arch", "--mode", "--owner", "--group", "--rsh", "--chmod",
          "--suffix", "--exclude", "--include", "--filter"}  # значение — следующий аргумент, не источник
GIT_HOMES = ("/Library/Developer/CommandLineTools/usr/bin/git", "/Applications/Xcode.app/Contents/Developer/usr/bin/git")
_cache = {}


def _stat(path):
    try:
        st = os.stat(path)
    except (OSError, ValueError):
        return None
    return st if stat.S_ISREG(st.st_mode) else None


def members():
    """[(инструмент, путь, (dev, inode), размер)] — набор идентичности (п. 1); один раз за вызов хука."""
    if "members" not in _cache:
        dev = os.environ.get("DEVELOPER_DIR")
        shim = _shim()
        found = {t: [shutil.which(t)] for t in TOOLS}
        found["git"] += list(GIT_HOMES) + ([os.path.join(dev, "usr/bin/git")] if dev else [])
        out = []
        for tool, paths in found.items():
            for p in dict.fromkeys(os.path.realpath(p) for p in paths if p):
                st = _stat(p)
                if st and (st.st_dev, st.st_ino) != shim:
                    out.append((tool, p, (st.st_dev, st.st_ino), st.st_size))
        _cache["members"] = out
    return _cache["members"]


def _file_sha(path):
    if path not in _cache:
        f = open_regular(path)
        if f is None:
            _cache[path] = None
        else:
            with f:
                h = hashlib.sha256()
                for block in iter(lambda: f.read(1 << 20), b""):
                    h.update(block)
                _cache[path] = h.hexdigest()
    return _cache[path]


def identify(path):
    """Инструмент, которым окажется файл path (ссылка, жёсткая ссылка, копия), иначе None."""
    st = _stat(path)
    if st is None:
        return None
    same = [(t, p) for t, p, ident, size in members() if size == st.st_size]
    hit = next((t for t, p, ident, _ in members() if ident == (st.st_dev, st.st_ino)), None)
    if hit or not same:
        return hit
    digest = _file_sha(path)
    return next((t for t, p in same if digest and _file_sha(p) == digest), None)


def _hidden(word):
    return any(m in word for m in ("$", "`", SUBST, "*", "?", "["))


def _path(word, cwd):
    w = os.path.expanduser(word)
    return w if os.path.isabs(w) else os.path.join(cwd, w) if cwd else None


def _operands(v):
    """(источники, цель, цель — папка?) команды копирования: значения опций (VALUED) — не источники; `-t D`, `--target-
    directory=D` (GNU) — цель-папка D, все операнды — источники; один операнд у ln — ссылка в текущей папке."""
    args, target, skip = [], None, False
    for k, x in enumerate(v[1:], 1):
        if skip:
            skip = False
        elif x in ("-t", "--target-directory") or x.startswith("--target-directory="):
            target = x.split("=", 1)[1] if "=" in x else (v[k + 1] if k + 1 < len(v) else "")
            skip = "=" not in x
        elif x in VALUED:
            skip = True
        elif not x.startswith("-"):
            args.append(x)
    if target is not None:
        return args, target, True
    if len(args) == 1:
        return args, ".", True
    return args[:-1], args[-1] if args else "", len(args) > 2


def copy_marks(v, cwd=None, marks=()):
    """Метки written у копирования (п. 3): источник — инструмент по имени, по идентичности, невидимый или уже
    помеченный (`ln -s …/git a; mv a b`) — имя цели получает догадку; имя не видно — ANY_TOOL. Интерпретатор (python,
    node, perl…) пишет то, чего разбор не видит, — WROTE (см. _unseen)."""
    if v[0] not in COPIERS:
        return {WROTE} if launcher(v[0]) not in (None, "sh") else set()
    sources, target, into = _operands(v)
    tooly = [s for s in sources if _hidden(s) or _name(s) in TOOLS or MARK + _name(s) in marks or (
        _path(s, cwd) and identify(_path(s, cwd)))]
    if not tooly:
        return set()
    into = into or target in (".", "..") or target.endswith("/") or bool(
        _path(target, cwd) and os.path.isdir(_path(target, cwd)))
    return {MARK} | {ANY_TOOL if _hidden(n) else MARK + _name(n) for n in (tooly if into else [target])}  # MARK — метки есть


def note_path(argv, env):
    """Папки PATH, которые задаёт команда argv (п. 4): `PATH=…` в префиксе команды (и после env, sudo, nice…), после
    export/typeset/…, `PATH+=…`, `env -P папки`; `$PATH` — папки хука, не ищутся; zsh `path=(…)` разбор делит на
    подоболочку, `env -S 'строка'` и `env -C папка` — тоже: папка невидима."""
    if not any(t[:4] in ("PATH", "path") or t[:2] == "-P" for t in argv):
        return
    found, in_env, moved, prev = [], False, False, ""
    if argv[:1] and argv[0] in DECLARE:
        pre = [t for t in argv[1:] if not t.startswith("-")]
    else:
        rest = strip_prefix(argv)
        pre = argv[:len(argv) - len(rest)]
        if argv[len(pre):] != rest:  # `env -S 'PATH=bin swiftc …'` — строка разобрана как команда заново
            pre, found = [], [HIDDEN] if any("PATH" in t or "path" in t for t in argv) else []
    for t in pre:
        in_env = _name(t) == "env" or in_env and (t.startswith("-") or "=" in t or prev in ENV_VALUED)
        if in_env and (prev == "-P" or t.startswith("-P") and len(t) > 2):  # BSD `env -P папки cmd` — вместо PATH
            found += (t if prev == "-P" else t[2:]).split(":")
        moved = moved or in_env and t.startswith(("-C", "--chdir"))  # GNU `env -C папка`: от неё и папки PATH
        prev = t
        m = ASSIGN.fullmatch(t)
        if m and (m.group(1) == "path" or m.group(1) == "PATH" and m.group(2)):
            found.append(HIDDEN)
        elif m and m.group(1) == "PATH":
            found += [d for text in substitute(m.group(4), env) for d in " ".join(words(text)).split(":")]
    dirs = [HIDDEN if _hidden(d) or moved and not os.path.isabs(os.path.expanduser(d)) else d for d in found
            if d not in ("$PATH", "${PATH}")]
    if dirs:
        env[PATH_KEY] = env.get(PATH_KEY, []) + dirs


def _unseen(here, word, written):
    """Тот же текст переписывает word (путь, как написан) или файла нет (here — есть ли), а текст что-то пишет:
    запустится то, чего хук не видел. Файла нет и текст ничего не пишет (скрипт с диска зовёт программу, которой нет
    на этой машине, — SE-78 `typecheck.sh` без Xcode) — shell ответит «not found», это не копия инструмента."""
    return rewritten([word], written) or not here and any(n not in DEVICES and not n.isdigit() for n in written)


def alias_kind(exe, cwd, written, dirs):
    """(инструмент по идентичности или None, догадка ли) для команды с первым словом exe: путь — по файлу (п. 1, 2) и
    меткам копирования (п. 3); голое имя — по папкам dirs, если текст менял PATH (п. 4), до первого файла, который хук
    видит. Файла нет или его переписывает тот же текст — догадка: копию делает и `cat >`, и `dd`, и python."""
    if MARK not in written and not dirs and "/" not in exe:
        return None, False  # без меток копирования и смены PATH голое имя решает только имя
    base = exe.rpartition("/")[2]
    guess = not _hidden(base) and MARK + _name(base) in written
    if _hidden(exe):
        return None, guess  # `$G …` — догадка хука по `$` в имени; `"$D/x"` — папка не видна
    if "/" in exe:  # `cat G > n; ./n …`, `dd of=n`, python: файла нет или его переписывают — содержимое не видно
        p = _path(exe, cwd)
        tool = identify(p) if p else None
        return tool, guess or ANY_TOOL in written or not tool and (not p or _unseen(os.path.exists(p), exe, written))
    tool, guess = None, guess or ANY_TOOL in written
    for d in dirs:
        home = None if d == HIDDEN else _path(d or ".", cwd)
        p = os.path.join(home, exe) if home else None
        tool = identify(p) if p else None
        here = bool(p) and os.path.exists(p)
        unseen = not p or _unseen(here, os.path.join(d, exe), written)
        guess = guess or not tool and unseen
        if tool or here and not unseen:  # первый файл, который хук видит, — его shell и запустит; нет файла — дальше
            break
    return tool, guess


def tool_kind(name, a, cwd, written, git_env):
    """Защищённое действие инструмента name с аргументами a[1:]: git, gh, curl/wget/http/xh."""
    from merge_guard_gh import classify_gh, classify_http  # циклический импорт: gh импортирует files, files — alias лениво
    from merge_guard_git import classify_git
    b = [name] + a[1:]
    if name == "git":
        return classify_git(b, cwd, env_config=git_env)
    if name == "gh":
        return classify_gh(b, cwd, written)
    return classify_http(b, cwd) if name in ("curl", "wget", "http", "xh") else None


def guess_kind(a, cwd, written, git_env, g=True):
    """Имя не видно — догадка по аргументам: как gh, git, curl; g="blind" — голый push на main тоже отказ."""
    from merge_guard_gh import classify_gh, classify_http
    from merge_guard_git import classify_git
    return (classify_gh(["gh"] + a[1:], cwd, written, guess=True)
            or classify_git(["git"] + a[1:], cwd, env_config=git_env, guess=g) or classify_http(a, cwd))
