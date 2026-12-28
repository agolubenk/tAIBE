"""
`git` для merge-guard (pre-tool-use-merge-guard.py): уйдёт ли команда в защищённую ветку мимо PR — main/master,
основную ветку remote (у tAIBE — board-agents) или ветку из `protected` в .claude/merge-guard.json.

Учитывает `-C`, `-c` (push.default, remote.*.push, remote.*.mirror, alias.*), явные refspec с `+`, `:`, `HEAD`,
масками, голый `git push` по push.default/upstream/remote.*.push/mirror, `send-pack` и псевдонимы git — свои и
заводимые `git config alias.*`. На все вызовы git у одного решения — общий бюджет времени: исчерпан — GitTimeout,
и хук решает по грубому признаку (push — отказ). Доверие к тексту с основной ветки origin: same_blob — Makefile (#402),
reviewed_test и clean_dir — тесты слоя из папки, равной её дереву на ветке (SE-127).
"""
import hashlib
import importlib.util
import marshal
import os
import re
import shlex
import stat
import subprocess
import time

import merge_guard_identity as identity
from merge_guard_anchor import ANCHOR_KEY, ANCHOR_WRITE, git_file_findings, git_internal, ref_write, refspec_dst, refspec_parts, remote_ref
from merge_guard_shell import CURRENT, SUBST, expand_word, is_lost

MAIN_WRITE = "запись в защищённую ветку (main, основная ветка remote) мимо PR"
PROTECTED_BRANCHES = {"main", "master"}
# Встроенные подкоманды: для них псевдоним не ищем (git сам не даёт псевдониму перекрыть встроенную).
GIT_BUILTINS = set("""add am annotate apply archive backfill bisect blame branch bugreport bundle cat-file check-attr
check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick clean clone column commit
commit-graph commit-tree config count-objects credential credential-cache credential-store describe diagnose diff
diff-files diff-index diff-pairs diff-tree difftool fast-export fast-import fetch fetch-pack fmt-merge-msg
for-each-ref for-each-repo format-patch format-rev fsck fsck-objects gc get-tar-commit-id grep hash-object help
history hook index-pack init init-db interpret-trailers last-modified log ls-files ls-remote ls-tree mailinfo
mailsplit maintenance merge merge-base merge-file merge-index merge-ours merge-recursive merge-subtree merge-tree
mktag mktree multi-pack-index mv name-rev notes pack-objects pack-redundant pack-refs patch-id prune prune-packed
pull push range-diff read-tree rebase receive-pack reflog refs remote remote-ext remote-fd repack replace replay
repo rerere reset restore rev-list rev-parse revert rm send-pack shortlog show show-branch show-index show-ref
sparse-checkout stage stash status stripspace submodule switch symbolic-ref tag unpack-file unpack-objects
update-index update-ref update-server-info upload-archive upload-pack url-parse var verify-commit verify-pack
verify-tag version whatchanged worktree write-tree""".split())
PUSHERS = {"push", "send-pack", "http-push"}
PUSH_ONLY = {"--force", "--force-with-lease", "--force-if-includes", "-u", "--set-upstream", "--tags", "--follow-tags",
             "--atomic", "--prune", "--delete"}  # догадка `$G $S --force`: флаг, которого у других команд почти нет
TRUE = ("true", "1", "yes", "on")
_deadline = [0.0]
_seen = {}  # ответы git одного решения: тот же вопрос из сценария `pnpm dev` и из догадки — один процесс


class GitTimeout(Exception):
    pass


def start_budget(seconds=6.0):
    """Общий бюджет на вызовы git одного решения: хук упирается в timeout 10 с, а это пропуск, не отказ."""
    _deadline[0] = time.monotonic() + seconds
    _seen.clear()


def decision():
    """Метка текущего решения хука (start_budget): предел масок merge_guard_files — на одно решение (IS-249)."""
    return _deadline[0]


def git_out(gdir, *args):
    key = (os.path.normpath(gdir), args)
    if key not in _seen:
        _seen[key] = _git_run(gdir, *args)
    return _seen[key]


def _git_run(gdir, *args):
    left = _deadline[0] - time.monotonic() if _deadline[0] else 3.0
    if left <= 0:
        raise GitTimeout()
    try:
        env = dict(os.environ, GIT_NO_REPLACE_OBJECTS="1")  # `git replace` не подменит дерево якоря (SE-141)
        r = subprocess.run(["git", "-C", gdir, *args], capture_output=True, text=True, timeout=min(3.0, left), env=env)
    except subprocess.TimeoutExpired as exc:
        raise GitTimeout() from exc
    except (OSError, subprocess.SubprocessError):
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


# Репозиторий хука: правило блоба make (same_blob) верит только его основной ветке и его worktree. Тест подменяет.
HOME_REPOS = [os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))]


def _common_dir(d):
    out = git_out(d, "rev-parse", "--git-common-dir")
    return os.path.realpath(os.path.join(d, out)) if out else ""


def blob_id(data, width=40):
    """id блоба git для байтов data — как `git hash-object --no-filters --stdin`: sha1, у id в 64 знака — sha256."""
    h = (hashlib.sha256 if width == 64 else hashlib.sha1)(b"blob %d\0" % len(data))
    h.update(data)
    return h.hexdigest()


def same_blob(path, data):
    """Байты data, которые хук прочёл по пути path (realpath — его папка и имя), — блоб того же пути на основной
    ветке origin (`refs/remotes/origin/HEAD`, у tAIBE — board-agents) репозитория хука или его worktree: текст прошёл
    ревью (coord 12:36, #402). Хеш — от тех же байтов, второго чтения нет (coord 12:59). Нет — путь вне репозитория,
    в другом (вложенный, чужой), пути на ветке нет, git не ответил вовремя (GitTimeout). Имя — как на диске: на APFS
    без учёта регистра make открывает `makefile`, а файл и путь на ветке — `Makefile` (SE-127, замер)."""
    d, base = os.path.split(path)
    try:
        names = os.listdir(d)
    except OSError:
        names = []
    hits = [n for n in names if n.casefold() == base.casefold()]
    base = base if base in names or len(hits) != 1 else hits[0]  # оба имени (регистр различается) — то, что назвали
    try:
        want = git_out(d, "rev-parse", "-q", "--verify", "refs/remotes/origin/HEAD:./" + base)
        home = {c for c in map(_common_dir, HOME_REPOS) if c}
        return bool(want) and _common_dir(d) in home and want == blob_id(data, len(want))
    except GitTimeout:
        return False


def head_blob(path, data):
    """Байты data скрипта по пути path (realpath) — блоб HEAD его репозитория (любого, и worktree): скрипт закоммичен
    без правки (IS-249 B1, coord 13:10). Нет — вне репозитория, пути в HEAD нет, файл правлен, git не ответил вовремя."""
    d, base = os.path.split(path)
    try:
        want = git_out(d, "rev-parse", "-q", "--verify", "HEAD:./" + base)
    except GitTimeout:
        return False
    return bool(want) and want == blob_id(data, len(want))


# Тесты слоя (SE-127, решение владельца A, taibe-d-se127-hooktests-1511): в их тексте — образцы защищённых команд,
# грубый признак их не отличает от запуска. Хук пускает тест без разбора текста, только если прошли ревью его папка и
# всё, что тесты слоя запускают и импортируют: `.claude/scripts` (dams_common), `eval/tools` (ctx_budget.py,
# spawn_session.sh из context-threshold) — линза Claude к #419. Тесты `eval/tools` (SE-138, TB-189) — тоже тесты слоя.
LAYER_DIRS = (".claude/hooks", ".claude/scripts", "eval/tools")
TRUST_DIRS = LAYER_DIRS
PY_TEST_OPTS = {"-I", "-B", "-u"}  # `-W`, `-X`, `-m`, аргументы тоже исполняют код (категория `-W` — импорт модуля)
FILE_MAX = 4 * 1024 * 1024
CODE_EXT = (".py", ".pyc", ".pyo", ".pth", ".so", ".sh")  # новое имя рядом с тестом: `json.py` в той же команде
_clean = {}  # (папка, ls-tree, lstat имён) → чиста ли: цикл `for t in …` спрашивает о той же папке на каждый тест


def _read_regular(p):
    """Байты обычного файла p (не ссылки, не FIFO, не больше FILE_MAX) или None — тот же дескриптор, что проверен."""
    try:
        fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0))
    except OSError:
        return None
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        return f.read() if stat.S_ISREG(st.st_mode) and st.st_size <= FILE_MAX else None


def clean_dir(d):
    """Папка d (realpath) — ровно её дерево на основной ветке origin репозитория хука или его worktree (как same_blob):
    все обычные файлы папки и её вложенных каталогов — пути на `refs/remotes/origin/HEAD` с тем же блобом;
    `__pycache__` (в любой папке) — папка, в ней только обычные файлы. Нет — лишний, изменённый или удалённый файл,
    ссылка, подмодуль, папки нет на ветке, репозиторий чужой, git не ответил вовремя (GitTimeout), ошибка чтения."""
    try:
        home = {c for c in map(_common_dir, HOME_REPOS) if c}
        if _common_dir(d) not in home:
            return False
        listing = git_out(d, "ls-tree", "-r", "-z", "refs/remotes/origin/HEAD")
        entries = _local_entries(d)
        if entries is None:
            return False
        sig = (d, listing, tuple((rel, _sig(st)) for rel, (st, _) in sorted(entries.items())))
        if sig not in _clean:
            _clean[sig] = _clean_now(entries, listing)
        return _clean[sig]
    except (GitTimeout, OSError):
        return False


def _sig(st):  # без atime: чтение для хеша его меняет
    return st.st_mode, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def _local_entries(d):
    """{относительный путь: (lstat, путь)} обычных файлов d, включая вложенные папки и файлы `__pycache__`; None —
    ссылка, особый файл, подпапка в `__pycache__` или нечитаемая папка."""
    out = {}

    def walk(base, prefix):
        for n in os.listdir(base):
            full, rel = os.path.join(base, n), prefix + n
            st = os.lstat(full)
            if stat.S_ISDIR(st.st_mode):
                if n == "__pycache__":
                    for x in os.listdir(full):
                        p = os.path.join(full, x)
                        sx = os.lstat(p)
                        if not stat.S_ISREG(sx.st_mode):
                            return False
                        out[rel + "/" + x] = (sx, p)
                elif not walk(full, rel + "/"):
                    return False
            elif stat.S_ISREG(st.st_mode):
                out[rel] = (st, full)
            else:
                return False
        return True

    return out if walk(d, "") else None


def _pyc_ok(rel, pyc, src):
    """Кэш `rel` — байткод ровно исходника src (перекомпиляция текущим Python): подложенный .pyc с чужим кодом
    отклоняется, даже если его заголовок подогнан под mtime/size исходника."""
    parts = rel.split("/")
    if len(parts) < 2 or parts[-2] != "__pycache__" or not parts[-1].endswith(".pyc"):
        return False
    stem = parts[-1].partition(".")[0]
    src_rel = "/".join(parts[:-2] + [stem + ".py"])
    if parts[-1] != os.path.basename(importlib.util.cache_from_source(src_rel)):
        return False
    raw = _read_regular(pyc[1])
    data = _read_regular(src[1]) if src else None
    if raw is None or data is None or len(raw) < 16:
        return False
    try:
        code = marshal.loads(raw[16:])
        want = compile(data, code.co_filename, "exec")
        return marshal.dumps(code) == marshal.dumps(want)
    except (ValueError, TypeError, EOFError, SyntaxError, AttributeError):
        return False


def _clean_now(entries, listing):
    out = {}
    for entry in filter(None, listing.split("\0")):
        meta, _, name = entry.partition("\t")
        mode, kind, oid = (meta.split() + ["", "", ""])[:3]
        if kind != "blob" or mode not in ("100644", "100755"):
            return False
        out[name] = oid
    files = {rel: v for rel, v in entries.items() if "/__pycache__/" not in "/" + rel}
    caches = {rel: v for rel, v in entries.items() if "/__pycache__/" in "/" + rel}
    if not out or set(files) != set(out):
        return False
    for name, oid in out.items():
        data = _read_regular(files[name][1])
        if data is None or blob_id(data, len(oid)) != oid:
            return False
    for rel, pyc in caches.items():
        parts = rel.split("/")
        src_rel = "/".join(parts[:-2] + [parts[-1].partition(".")[0] + ".py"])
        if src_rel not in files:
            return False
        if not _pyc_ok(rel, pyc, files[src_rel]):
            return False
    return True


def reviewed_test(path, a, cwd, written=()):
    """Скрипт path (realpath, см. read_script) из команды a — тест слоя, текст которого хук не разбирает (SE-127):
    ровно `python3 [-I] [-B] [-u] <путь>/test_*.py` или `bash|sh <путь>/test_*.sh` — путь (или маска, которая его
    даёт: `"$t"` цикла `for t in …/test_*.py` разбор подставляет словом списка) последним словом, других слов нет;
    лишние файлы маски — аргументы, их имена тоже с ветки; папка — LAYER_DIRS от корня репозитория, каждая из
    TRUST_DIRS чиста (_trusted_dir); команда не пишет имени, которое ляжет в эту папку или будет импортировано
    (written — базовые имена: имя её файла, код — CODE_EXT, имя папки или предка, невидимая запись — ANY). Иначе —
    обычный разбор."""
    d, name = os.path.split(path)
    if re.fullmatch(r"python[\d.]*", a[0]) and len(a) >= 2 and set(a[1:-1]) <= PY_TEST_OPTS:
        ext = ".py"
    elif a[0] in ("bash", "sh") and len(a) == 2:
        ext = ".sh"
    else:
        return False
    if not (name.startswith("test_") and name.endswith(ext)) or path not in {
            os.path.realpath(os.path.join(cwd, os.path.expanduser(w))) for w in expand_word(a[-1], cwd)}:
        return False
    try:
        near = set(os.listdir(d)) | set(d.split("/")) | {".", "..", "__pycache__"}
    except OSError:
        return False
    if any(w.startswith("/") or w in near or w.endswith(CODE_EXT) for w in written):  # "/" — ANY merge_guard_files
        return False
    try:
        top = git_out(d, "rev-parse", "--show-toplevel")
    except GitTimeout:
        return False
    top = os.path.realpath(top) if top else ""
    return bool(top) and os.path.relpath(d, top) in LAYER_DIRS and all(_trusted_dir(top, t) for t in TRUST_DIRS)


SESSION_TOOLS = ("spawn_session.sh", "lineage.py")


def reviewed_session_tool(path, a, cwd, written=()):
    """Служебный запуск линии из eval/tools (spawn_session.sh, lineage.py) агентом — без разбора текста скрипта
    (OPS-143): запуск наследника и квитанция приёма (`lineage.py ack`) агенту разрешены, а в самом тексте инструментов
    есть защищённые для хука действия (передача Контроля, окна tmux, `--remotes`), из-за которых разбор давал отказ.
    Как reviewed_test: только прямой запуск файла из eval/tools — `bash|sh <путь> …`, `python3 [-I] [-B] [-u] <путь> …`
    или сам исполняемый файл, — папки слоя чисты (дерево основной ветки origin), и команда не пишет в них; остальные
    слова передаются инструменту как есть. Иначе — обычный разбор."""
    d, name = os.path.split(path)
    if name not in SESSION_TOOLS:
        return False
    word = None
    if name == "spawn_session.sh":
        if a[0] in ("bash", "sh") and len(a) >= 2:
            word = a[1]
        elif a[0] != name:
            return False
    else:
        if re.fullmatch(r"python[\d.]*", a[0]) and len(a) >= 2:
            word = next((w for w in a[1:] if w not in PY_TEST_OPTS), None)
            if not word:
                return False
        elif a[0] != name:
            return False
    if word is not None and path not in {os.path.realpath(os.path.join(cwd, os.path.expanduser(w)))
                                         for w in expand_word(word, cwd)}:
        return False
    try:
        near = set(os.listdir(d)) | set(d.split("/")) | {".", "..", "__pycache__"}
    except OSError:
        return False
    if any(w.startswith("/") or w in near or w.endswith(CODE_EXT) for w in written):  # "/" — ANY merge_guard_files
        return False
    try:
        top = git_out(d, "rev-parse", "--show-toplevel")
    except GitTimeout:
        return False
    top = os.path.realpath(top) if top else ""
    return bool(top) and os.path.relpath(d, top) == "eval/tools" and all(_trusted_dir(top, t) for t in TRUST_DIRS)


def _trusted_dir(top, rel):
    """Папка rel репозитория top (realpath) есть, без ссылок в пути и чиста (clean_dir). Папки нет — нет доверия: тест
    взял бы её код вне репозитория (`$TAIBE_ROOT`, `$HOME/…` — инстанс HR без eval/tools, линза Claude #419, B1)."""
    p = os.path.join(top, rel)
    try:
        return os.path.realpath(p) == p and os.path.isdir(p) and clean_dir(p)
    except GitTimeout:
        return False


def conf_get(gdir, conf, key):
    """Значение ключа: последнее `-c key=…` из команды, иначе из git config."""
    for c in reversed(conf):
        k, _, v = c.partition("=")
        if k.lower() == key.lower():
            return v
    return git_out(gdir, "config", key)


def protected_branches(gdir):
    """Защищённые ветки репозитория в gdir: main/master, основная ветка каждого remote (`refs/remotes/<r>/HEAD`;
    с M1 у продукта своя, у tAIBE — board-agents) и `protected` из .claude/merge-guard(.local).json основной папки.
    Один вызов git на решение (кэш git_out); бюджет исчерпан — GitTimeout, как у остальных вызовов."""
    key = ("protected", os.path.normpath(gdir))
    if key not in _seen:
        out = set(PROTECTED_BRANCHES) | identity.load_protected()
        for line in git_out(gdir, "for-each-ref", "--format=%(refname) %(symref)", "refs/remotes/*/HEAD").splitlines():
            ref, _, target = line.partition(" ")
            prefix = ref.removesuffix("HEAD")
            if target.startswith(prefix) and len(target) > len(prefix):
                out.add(target[len(prefix):])
        _seen[key] = out
    return _seen[key]


def is_protected(branch, gdir):
    """Ветка защищена. Не успели спросить git (GitTimeout) — да: так же грубо, как push при исчерпанном бюджете."""
    try:
        return branch.removeprefix("refs/heads/") in protected_branches(gdir)
    except GitTimeout:
        return True


def mentions_protected(text, gdir):
    """В тексте (GraphQL, код python/node) есть имя защищённой ветки словом. GitTimeout — да."""
    try:
        names = protected_branches(gdir)
    except GitTimeout:
        return True
    return bool(re.search(r"\b(" + "|".join(sorted(map(re.escape, names))) + r")\b", text))


def hits_main(refspec, gdir):
    """Цель refspec — защищённая ветка (protected_branches). Пустая цель (`:`) — matching, маска — может задеть
    main: тоже да. Цель из `$(…)` или неизвестной переменной не видна — тоже да. `$(git branch --show-current)` и
    подобные classify_git заранее заменяет на HEAD (push в папке shell) или на SUBST (`-C` в другую папку)."""
    dst = refspec_dst(refspec)
    if SUBST in dst or "$" in dst:
        return True
    if dst in ("HEAD", "@"):
        dst = git_out(gdir, "symbolic-ref", "--short", "-q", "HEAD")
        if not dst:
            return True  # ветку не видно (detached HEAD, нет папки) — как защищённую
    short = dst.removeprefix("refs/").removeprefix("heads/")  # git сам дописывает refs/ и heads/ (DWIM)
    return not dst or "*" in dst or short in protected_branches(gdir)


def remote_config(gdir):
    """remote.*.push, .mirror и .url одним вызовом git: голому push — первые два, догадке — имена remote."""
    return git_out(gdir, "config", "--get-regexp", r"^remote\..*\.(push|mirror|url)$").splitlines()


def remote_names(gdir):
    return {k[len("remote."):k.rfind(".")] for k, _, _ in (ln.partition(" ") for ln in remote_config(gdir))
            if k.lower().endswith(".url")}


def implicit_push(gdir, conf):
    """Голый `git push`: True — может уйти в main (или не понять куда). remote.*.mirror — зеркало всех веток."""
    pairs = [(k.lower(), v or "true") for k, _, v in (c.partition("=") for c in conf)]
    pairs += [(k.lower(), v) for k, _, v in (ln.partition(" ") for ln in remote_config(gdir))]
    if any(k.startswith("remote.") and k.endswith(".mirror") and v.strip().lower() in TRUE for k, v in pairs):
        return True
    pushes = [v for k, v in pairs if k.startswith("remote.") and k.endswith(".push") and v]
    if pushes:
        return any(hits_main(r, gdir) for r in pushes)
    branch = git_out(gdir, "symbolic-ref", "--short", "-q", "HEAD")
    if not branch:
        return True
    mode = conf_get(gdir, conf, "push.default") or "simple"
    if mode == "nothing":
        return False
    if mode == "matching":
        return True
    if mode in ("upstream", "tracking"):
        branch = conf_get(gdir, conf, f"branch.{branch}.merge").removeprefix("refs/heads/")
    return not branch or branch in protected_branches(gdir)


CONFIG_VALUE_OPTS = {"-f", "--file", "--blob", "--type", "--default", "--comment", "--value", "--worktree-file"}
# Ключи, через которые git push, fetch или псевдоним меняют смысл; значение из окружения или чужого файла не проверить.
RISKY_KEY = re.compile(r"alias\.|include\.|includeif\.|remote\..+\.(push|mirror|fetch|url)$|url\..+\.insteadof$"
                       r"|push\.default$|branch\..+\.merge$", re.I)


def config_bypass(args, gdir="."):
    """`git config` пишет заготовку обхода: псевдоним-скрипт или с push, include, remote.*.push в защищённую ветку."""
    pos, i = [], 0
    while i < len(args):
        if args[i] in CONFIG_VALUE_OPTS:
            i += 2
            continue
        if not args[i].startswith("-"):
            pos.append(args[i])
        i += 1
    if pos[:1] == ["set"]:
        pos = pos[1:]
    if len(pos) < 2 or pos[0] in ("get", "list", "unset", "edit", "rename-section", "remove-section"):
        return None
    key, value = pos[0].lower(), " ".join(pos[1:])
    if key.startswith("alias.") and (value.lstrip().startswith("!") or "push" in value):
        return MAIN_WRITE
    if key.startswith(("include.", "includeif.")):
        return MAIN_WRITE
    if re.fullmatch(r"remote\..+\.push", key) and any(hits_main(v, gdir) for v in pos[1:]):
        return MAIN_WRITE
    if re.fullmatch(r"remote\..+\.mirror", key) and value.strip().lower() in TRUE:
        return MAIN_WRITE
    if ANCHOR_KEY.fullmatch(key):
        return ANCHOR_WRITE  # карта fetch или адрес remote переназначают refs/remotes/*/HEAD (SE-141)
    return None


def classify_git(a, cwd, depth=0, env_config=False, guess=False):
    """env_config — конфиг git задан окружением (GIT_CONFIG_*, GIT_DIR, HOME…): его не проверить, push и псевдонимы —
    отказ. То же при `--git-dir`: конфиг другого репозитория. Скобки shell (`HEAD:{main,x}`) раскрыты до вызова."""
    i, gdir, conf, opaque, conf_env = 1, cwd, [], env_config, False
    while i < len(a) and a[i].startswith("-"):
        if a[i] == "-C" and i + 1 < len(a):
            gdir = os.path.join(gdir, os.path.expanduser(a[i + 1]))
            i += 2
        elif a[i] == "-c" and i + 1 < len(a):
            conf.append(a[i + 1])
            i += 2
        elif a[i] == "--config-env" or a[i].startswith("--config-env="):
            key = (a[i + 1] if a[i] == "--config-env" and i + 1 < len(a) else a[i].split("=", 1)[-1]).split("=", 1)[0]
            opaque = opaque or bool(RISKY_KEY.match(key))
            conf_env = True
            i += 2 if a[i] == "--config-env" else 1
        elif a[i] == "--git-dir" or a[i].startswith("--git-dir="):
            opaque = True
            i += 2 if a[i] == "--git-dir" else 1
        elif a[i] in ("--work-tree", "--namespace"):
            i += 2
        else:
            i += 1
    if any(re.match(r"(alias|include|includeif)\.", c, re.I) for c in conf) or is_lost(gdir):
        opaque = True  # папку не видно — не видно и её конфига, ветки и псевдонимов
    if i >= len(a):
        return None
    here = os.path.normpath(gdir) == os.path.normpath(cwd)  # ветку из $(…) shell берёт в своей папке, а не в -C
    sub, rest = a[i], [r.replace(CURRENT, "HEAD" if here else SUBST) for r in a[i + 1:]]
    if sub == "config":
        return config_bypass(rest, gdir)
    if sub in ("update-ref", "symbolic-ref", "remote", "fetch", "pull", "fast-import"):
        why = ref_write(sub, rest, conf, env_config or conf_env)
        if why:
            return why
    if opaque and (sub in PUSHERS or sub not in GIT_BUILTINS):
        return MAIN_WRITE
    if SUBST in sub or "$" in sub:  # `git $X …`: подкоманда не видна, в $X может быть `push origin HEAD:main`
        if not guess:
            return MAIN_WRITE
        pos = [r for r in rest if not r.startswith("-")]  # `"$PY" "$1"`: и git — лишь догадка
        if any(f in ("--all", "--mirror", "--branches") for f in rest) or any(SUBST in r or "$" in r for r in pos[1:]):
            return MAIN_WRITE  # `$G $S --all`, `$(echo git) $(echo push) origin $(echo HEAD:main)`: цель не видна
        lit = [r for r in pos if SUBST not in r and "$" not in r]
        if any(hits_main(r, gdir) for r in lit):
            return MAIN_WRITE
        # Без цели: `$G $S origin`, `$G $S --force` уйдут туда же, куда голый push, — если есть флаг, который бывает
        # только у push, или слово — имя remote. `"$G" "$S"` без них — остаток, `"$PY" "$1"` — проход.
        bare = len(pos) <= 1 and (guess == "blind" or PUSH_ONLY & {f.split("=", 1)[0] for f in rest if f.startswith("-")} or
                                  lit[:1] and lit[0] in remote_names(gdir))
        return MAIN_WRITE if bare and implicit_push(gdir, conf) else None
    if sub not in PUSHERS:
        if sub in GIT_BUILTINS or not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]*", sub):
            return None  # имя псевдонима — буквы, цифры и `-`: `git код` git сам отклонит
        alias = git_out(gdir, "config", "--get", f"alias.{sub}")
        if not alias:
            return None  # нет такой команды — git сам откажет
        if alias.lstrip().startswith("!") or depth > 2:
            return MAIN_WRITE  # псевдоним-скрипт или цепочка псевдонимов — не разбираем, отказ
        conf_args = [x for c in conf for x in ("-c", c)]  # `git -c push.default=matching p`: -c действует и на псевдоним
        return classify_git(["git"] + conf_args + shlex.split(alias) + rest, gdir, depth + 1)
    flags, pos, j = [], [], 0
    while j < len(rest):
        t = rest[j]
        if t in ("-o", "--push-option", "--repo", "--receive-pack", "--exec"):
            j += 2
            continue
        (flags if t.startswith("-") else pos).append(t)
        j += 1
    if any(f in ("--all", "--mirror", "--branches") for f in flags):
        return MAIN_WRITE
    refspecs = pos[1:]
    if not refspecs:
        if any(f in ("-d", "--delete") for f in flags):
            return None
        return MAIN_WRITE if implicit_push(gdir, conf) else None
    if (conf or conf_env) and not all(explicit_ref(r) for r in refspecs):
        return MAIN_WRITE  # настройка на самом push (`-c remote.origin.push=…`) даёт dst голому src — SE-145
    if any(remote_ref(refspec_dst(r)) for r in refspecs):
        return ANCHOR_WRITE  # `git push . src:refs/remotes/...` двигает якорь локально (SE-141)
    return MAIN_WRITE if any(hits_main(r, gdir) for r in refspecs) else None


def explicit_ref(refspec):
    """`src:dst` с видимым dst: не пустой, без маски `*`, не `HEAD`/`@` и без подстановки. Такой dst не меняют ни
    `remote.*.push`, ни `push.default` — белый список push с настройкой (SE-145, как у скрипта в #427)."""
    dst, sep = refspec_parts(refspec)
    return bool(sep and dst) and "*" not in dst and dst not in ("HEAD", "@") and SUBST not in dst and "$" not in dst
