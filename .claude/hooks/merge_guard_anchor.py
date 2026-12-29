"""
Якорь доверия merge-guard (SE-141): от `refs/remotes/origin/HEAD` зависит, какой текст с основной ветки origin хук
считает прошедшим ревью (`same_blob`, `clean_dir`, `reviewed_test`) и какая ветка remote защищена. Локальные команды
git и запись служебных файлов git двигают якорь — хук их останавливает. Решений не принимает: отдаёт причину отказа.
"""
from functools import lru_cache
import os
import re

ANCHOR_WRITE = "запись в ссылки remote (refs/remotes) — от них merge-guard берёт доверие к тексту основной ветки"
# Ключи конфига, которые переназначают, откуда и куда идёт fetch: карта refspec и адрес remote.
ANCHOR_KEY = re.compile(r"(remote\..+\.(fetch|url)|url\..+\.insteadof)$", re.I)
# Запись в служебные файлы git (refs/remotes, packed-refs, config) из кода python/node.
GIT_PATH = re.compile(r"[\w./~-]*\.git/[\w./-]+")
JOINED_GIT = re.compile(r"""['"]\.git/?['"].{0,80}?['"]/?(refs|packed-refs|config|HEAD)['"/]""", re.S | re.I)


def remote_ref(name):
    """Имя ref в пространстве remote: `refs/remotes/…` или то же без `refs/` (`remotes/…`, DWIM git)."""
    return name.startswith(("refs/remotes/", "remotes/"))


def _long(x, full):
    """Длинная опция x — полное имя full или его однозначное сокращение (parse-options git)."""
    key = x.partition("=")[0]
    return key.startswith("--") and len(key) > 2 and full.startswith(key)


def _fetch_anchor(rest):
    """`git fetch`/`git pull`: refspec с целью в refs/remotes (или невидимый: подстановка), `--refmap` (своя карта)."""
    for k, x in enumerate(rest):
        if x.startswith("--refm") and "--refmap".startswith(x.partition("=")[0]):
            val = x.partition("=")[2] if "=" in x else (rest[k + 1] if k + 1 < len(rest) else "")
            if val:
                return True
        dst, sep = refspec_parts(x)
        if x.startswith("-"):
            continue
        if (sep and remote_ref(dst)) or "MGSUBST" in x or "$" in x:
            return True
    return False


def ref_write(sub, rest, conf, env_config=False):
    """Локальные команды, которые двигают якорь доверия (`refs/remotes/*`, `refs/remotes/*/HEAD`, SE-141):
    update-ref, symbolic-ref, remote set-head, fetch/pull с refspec в refs/remotes, своей картой или конфигом
    remote.*.fetch. Обычный fetch/pull (без такого refspec) — None."""
    if sub == "fast-import":
        return ANCHOR_WRITE  # поток fast-import пишет любые ref, включая refs/remotes
    if sub == "update-ref":
        i, ref = 0, None
        while i < len(rest):
            x = rest[i]
            if x in ("--stdin", "--batch-updates", "-0") or _long(x, "--stdin") or _long(x, "--batch-updates"):
                return ANCHOR_WRITE  # ref и значение идут потоком — не проверить
            if x in ("-m", "--message"):
                i += 2
                continue
            if not x.startswith("-") and ref is None:
                ref = x
            i += 1
        return ANCHOR_WRITE if ref and (remote_ref(ref) or "MGSUBST" in ref or "$" in ref) else None
    if sub == "symbolic-ref":
        pos, delete, i = [], False, 0
        while i < len(rest):
            x = rest[i]
            if x in ("-m", "--message"):
                i += 2
                continue
            delete = delete or x == "-d" or _long(x, "--delete")
            if not x.startswith("-"):
                pos.append(x)
            i += 1
        hidden = bool(pos and ("MGSUBST" in pos[0] or "$" in pos[0]))
        return ANCHOR_WRITE if pos and (remote_ref(pos[0]) or hidden) and (len(pos) > 1 or delete) else None
    if sub == "remote":
        pos = [x for x in rest if not x.startswith("-")]
        cmd = pos[0] if pos else ""
        if cmd in ("add", "rename", "remove", "rm", "set-branches", "set-url"):
            return ANCHOR_WRITE  # конфиг remote и его refs/remotes/*/HEAD
        write = any(x in ("-a", "-d") or _long(x, "--auto") or _long(x, "--delete") for x in rest[1:])
        return ANCHOR_WRITE if cmd == "set-head" and (write or len(pos) > 2) else None
    if sub in ("fetch", "pull"):
        if _fetch_anchor(rest) or any(ANCHOR_KEY.match(c.partition("=")[0]) for c in conf):
            return ANCHOR_WRITE
        return ANCHOR_WRITE if env_config else None
    return None


ANCHOR_FILES = ("config", "head", "packed-refs", "packed-refs.lock")


@lru_cache(maxsize=8192)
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


def refspec_parts(refspec):
    """(цель, было ли двоеточие) из refspec `src:dst`; двоеточие внутри `${…}` — часть подстановки, не разделитель
    (IDEA-45: `${X:-main}` раньше давало цель `-main}` и пропускало защищённую ветку)."""
    x = refspec.lstrip("+")
    depth = 0
    for i, c in enumerate(x):
        if c == "{":
            depth += 1
        elif c == "}" and depth:
            depth -= 1
        elif c == ":" and not depth:
            return x[i + 1:], True
    return x, False


def refspec_dst(refspec):
    """Цель refspec: после `:` или само слово (push `<ref>` без двоеточия)."""
    return refspec_parts(refspec)[0]


def _flat(blob):
    """Текст без кавычек, `+`, `\\` и пробелов: склейка строк в коде даёт те же слова (`'refs/' + 'remotes'`)."""
    return re.sub(r"[\"'+\\\s]", "", blob)


def interp_anchor(blob):
    """Код python/node сам запускает git к якорю (SE-141): refs/remotes в update-ref/symbolic-ref/fast-import/fetch/
    pull/push, запись remote/config (set-url, remote.*.fetch|url), в том числе склейкой строк."""
    if not re.search(r"\bgit\b", blob):
        return False
    flat = _flat(blob)
    if re.search(r"\b(update-ref|symbolic-ref|fast-import|fetch|pull|push)\b", blob) and "refs/remotes" in flat:
        return True
    if re.search(r"\bgit\b[^\n]{0,160}\bremote\b[^\n]{0,80}\b(add|rename|remove|rm|set-url|set-head|set-branches)\b",
                 blob):
        return True
    if re.search(r"\bconfig\b", blob) and not re.search(r"--(get|get-all|get-regexp|list)\b", flat):
        return bool(re.search(r"remote\.[^'\",;\s]+\.(fetch|url)|url\.[^'\",;\s]+\.insteadof", blob, re.I))
    return False


CONCAT_GIT = re.compile(r"\.git/[\w./-]+")


def git_file_findings(chunk, cwd, roots, protected, found):
    """Записи в файлы git из кода python/node: готовый путь и собранный склейкой строк (SE-141)."""
    out, paths = [], [m.group(0) for m in GIT_PATH.finditer(chunk)]
    paths += [os.path.normpath(m.group(0)) for m in CONCAT_GIT.finditer(_flat(chunk))]
    for path in paths:
        p = protected(path, cwd, roots)
        if p and all(p != q for k, q in list(found) + out if k == "file"):
            out.append(("file", p))
    if JOINED_GIT.search(chunk) and not out and all(k != "file" for k, _ in found):
        out.append(("file", ".git/… (путь собран из частей — якорь доверия merge-guard, SE-141)"))
    return out
