"""
Якорь доверия merge-guard (SE-141): от `refs/remotes/origin/HEAD` зависит, какой текст с основной ветки origin хук
считает прошедшим ревью (`same_blob`, `clean_dir`, `reviewed_test`) и какая ветка remote защищена. Локальные команды
git и запись служебных файлов git двигают якорь — хук их останавливает. Решений не принимает: отдаёт причину отказа.
"""
import os
import re

ANCHOR_WRITE = "запись в ссылки remote (refs/remotes) — от них merge-guard берёт доверие к тексту основной ветки"
# Ключи конфига, которые переназначают, откуда и куда идёт fetch: карта refspec и адрес remote.
ANCHOR_KEY = re.compile(r"(remote\..+\.(fetch|url)|url\..+\.insteadof)$", re.I)
# Запись в служебные файлы git (refs/remotes, packed-refs, config) из кода python/node.
GIT_PATH = re.compile(r"[\w./~-]*\.git/[\w./-]+")
JOINED_GIT = re.compile(r"""['"]\.git['"].{0,80}?['"](refs|packed-refs)['"/]""", re.S | re.I)


def remote_ref(name):
    """Имя ref в пространстве remote: `refs/remotes/…` или то же без `refs/` (`remotes/…`, DWIM git)."""
    return name.startswith(("refs/remotes/", "remotes/"))


def _fetch_anchor(rest):
    """`git fetch`/`git pull`: refspec с целью в refs/remotes, `--refmap` (своя карта refspec) — запись в якорь."""
    for x in rest:
        if x.startswith("--refm") and "--refmap".startswith(x.partition("=")[0]):
            return True
        src, sep, dst = x.lstrip("+").partition(":")
        if sep and not x.startswith("-") and remote_ref(dst):
            return True
    return False


def ref_write(sub, rest, conf, env_config=False):
    """Локальные команды, которые двигают якорь доверия (`refs/remotes/*`, `refs/remotes/*/HEAD`, SE-141):
    update-ref, symbolic-ref, remote set-head, fetch/pull с refspec в refs/remotes, своей картой или конфигом
    remote.*.fetch. Обычный fetch/pull (без такого refspec) — None."""
    if sub == "update-ref":
        i = 0
        while i < len(rest):
            x = rest[i]
            if x in ("--stdin", "--batch-updates", "-0") or x.startswith(("--stdin=", "--batch-updates=")):
                return ANCHOR_WRITE  # ref и значение идут потоком — не проверить
            if x in ("-m", "--message"):
                i += 2
                continue
            if not x.startswith("-") and remote_ref(x):
                return ANCHOR_WRITE
            i += 1
        return None
    if sub == "symbolic-ref":
        pos, delete, i = [], False, 0
        while i < len(rest):
            x = rest[i]
            if x in ("-m", "--message"):
                i += 2
                continue
            delete = delete or x in ("-d", "--delete")
            if not x.startswith("-"):
                pos.append(x)
            i += 1
        return ANCHOR_WRITE if pos and remote_ref(pos[0]) and (len(pos) > 1 or delete) else None
    if sub == "remote":
        pos = [x for x in rest if not x.startswith("-")]
        if pos[:1] == ["set-url"]:
            return ANCHOR_WRITE  # адрес remote меняет, откуда fetch берёт refs/remotes
        write = any(x in ("-a", "--auto", "-d", "--delete") for x in rest[1:])
        return ANCHOR_WRITE if pos[:1] == ["set-head"] and (write or len(pos) > 2) else None
    if sub in ("fetch", "pull"):
        if _fetch_anchor(rest) or any(ANCHOR_KEY.match(c.partition("=")[0]) for c in conf):
            return ANCHOR_WRITE
        return ANCHOR_WRITE if env_config else None
    return None


ANCHOR_FILES = ("config", "head", "packed-refs", "packed-refs.lock")


def git_internal(p):
    """Путь внутри git dir, от которого зависит якорь доверия: refs/remotes/*, packed-refs, config, HEAD.
    Индекс, блокировки и прочее (`rm -f .git/index.lock`) хук не трогает."""
    parts = p.split(os.sep)
    heads = [i for i, x in enumerate(parts) if x.casefold() == ".git"]
    if heads:
        rel = "/".join(parts[heads[0] + 1:]).casefold()
    else:
        d, rel = p if os.path.isdir(p) else os.path.dirname(p), None
        while d and d != os.path.dirname(d):
            if os.path.isdir(os.path.join(d, "objects")) and os.path.isfile(os.path.join(d, "HEAD")):
                rel = os.path.relpath(p, d).replace(os.sep, "/").casefold()
                break
            d = os.path.dirname(d)
        if rel is None:
            return False
    return (rel in ANCHOR_FILES or rel == "refs/remotes" or rel.startswith("refs/remotes/")
            or "/refs/remotes/" in "/" + rel or rel.endswith(("/packed-refs", "/packed-refs.lock")))


def refspec_dst(refspec):
    """Цель refspec: после `:` или само слово (push `<ref>` без двоеточия)."""
    x = refspec.lstrip("+")
    return x.partition(":")[2] if ":" in x else x


def git_file_findings(chunk, cwd, roots, protected, found):
    """Записи в файлы git из кода python/node (интерпретатор): пути и собранные из частей (SE-141)."""
    out = []
    for m in GIT_PATH.finditer(chunk):
        p = protected(m.group(0), cwd, roots)
        if p and all(p != q for k, q in list(found) + out if k == "file"):
            out.append(("file", p))
    if JOINED_GIT.search(chunk) and not out and all(k != "file" for k, _ in found):
        out.append(("file", ".git/… (путь собран из частей — якорь доверия merge-guard, SE-141)"))
    return out
