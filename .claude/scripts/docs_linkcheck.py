#!/usr/bin/env python3
"""Висячие ссылки в слое документации (stdlib-only).

Проверяет относительные ссылки Markdown/HTML (`](path)`, `href=`, `src=`), якоря `файл.md#раздел` и `#раздел`
(по правилам слага заголовков GitHub) и упоминания путей `docs/...` и `process/...` (в том числе с якорем
`#раздел` после файла). По умолчанию — слой документации: docs/
(кроме plans/archive/), process/, все CLAUDE.md и AGENTS.md, .claude/, .continue/rules/, корневые README.md и
TARGET_REPO_STRUCTURE.md. `--all` — весь репозиторий, включая комментарии в коде. Строки с явным указателем на
историю (git log/show, «удалён», «git-история») пропускаются: они намеренно называют прежний путь. Содержимое
блоков кода (``` / ~~~) не проверяется: ссылка или путь в примере — не ссылка документа; Markdown-ссылка внутри
инлайн-кода (`[x](path)`) тоже пример, а не ссылка, а экранированная скобка (`\\[x](path)`) — обычный текст
(упоминания путей в инлайн-коде проверяются как обычно).

Существующим считается только файл в индексе git: ссылка на созданный, но не добавленный файл — висячая (так
её и поймает CI). `--include-untracked` — черновой режим, пока новые файлы ещё не в `git add`.

    python3 .claude/scripts/docs_linkcheck.py                      # код 1, если есть висячие ссылки
    python3 .claude/scripts/docs_linkcheck.py --all                # отчёт по всему репозиторию
    python3 .claude/scripts/docs_linkcheck.py --include-untracked  # до git add

Слой общий для дома продукта и инстанса над host-проектом: законы предметной области хоста ссылаются на его
документы (`docs/api/`, `docs/plans/BACKLOG.md`, …), которых в доме нет. Префиксы таких путей — по одному на строку
в `.claude/scripts/docs_linkcheck.host-only.txt` (нет файла — проверяется всё): висячие ссылки на них печатаются
отдельной сводкой и код возврата не меняют. В инстансе файл не нужен — там эти документы есть.
"""
import posixpath
import re
import subprocess
import sys
import urllib.parse
from collections import Counter
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

SKIP = re.compile(r"^(graphify-out/|apps/backend/prisma/migrations/|apps/frontend/src/locales/|docs/plans/archive/)"
                  r"|package-lock\.json$|^\.claude/scripts/docs_linkcheck\.host-only\.txt$")
BINARY = re.compile(r"\.(png|jpe?g|gif|webp|ico|mp4|mov|pdf|zip|gz|woff2?|ttf|otf|eot|jar|so|dylib|onnx|bin|db"
                    r"|sqlite|svg|kt|kts|swift)$", re.I)
DOC_LAYER = re.compile(r"^(docs/|process/|\.claude/|\.continue/rules/)|(^|/)(CLAUDE|AGENTS)\.md$"
                       r"|^(README|TARGET_REPO_STRUCTURE)\.md$")
HTML_LINK_RE = re.compile(r'(?:href|src)="([^"]+)"')
DEST_RE = re.compile(r"<[^>]+>|[^)\s]+")
WS_RE = re.compile(r"\s*")
TITLE_RE = re.compile(r'"[^"]*"|\'[^\']*\'')
REF_LINK_RE = re.compile(r'^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*<?([^\s>]+)>?', re.M)
MENTION_RE = re.compile(r"(?<![A-Za-z0-9_\-.:/])(?:\.{1,2}/)*((?:docs|process)/[A-Za-z0-9_\-./&%]*[A-Za-z0-9_\-/])"
                        r"(?:#([\w\-%]+))?")
EXTERNAL = re.compile(r"^(?:[a-z][a-z0-9+.-]*:|#|/|\{|\$|<%)", re.I)
# Генерируемое и устанавливаемое (скриншоты npm run screenshots:playwright, node_modules) в git не лежит — не висячие.
GENERATED = re.compile(r"^(artifacts/screenshots/|node_modules/)")
HISTORY = re.compile(r"git (log|show)|git-истори|удал[её]н|history|прежн|перенес[её]?н|были `docs/", re.I)


HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
EXPLICIT_ANCHOR_RE = re.compile(r'<a\s+(?:id|name)="([^"]+)"')
FENCE_RE = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})([^`\n]*)$")
_slug_cache = {}


def visible(text):
    """Текст без содержимого блоков кода (``` / ~~~): пример ссылки в блоке — не ссылка.
    Строки блока заменяются пустыми, номера строк не сдвигаются."""
    out, fence = [], None
    for line in text.split("\n"):
        m = FENCE_RE.match(line)
        if fence is None:
            if m and not (m.group(1)[0] == "`" and "`" in m.group(2)):
                fence = m.group(1)
                out.append("")
                continue
            out.append(line)
        else:
            if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence) and not m.group(2).strip():
                fence = None
            out.append("")
    return "\n".join(out)


INLINE_CODE_RE = re.compile(r"(?<!\\)(?<!`)(`+)(?!`)(?:[^\n]|\n(?!\s*\n))+?(?<!`)\1(?!`)")


def without_inline_code(text):
    """Маска инлайн-кода (`…`): `[x](path)` внутри не — пример, а не ссылка; номера строк не сдвигаются.
    Пара кавычек ищется внутри одного абзаца; экранированная обратной косой чертой кавычка код не открывает."""
    chars = list(text)
    for m in INLINE_CODE_RE.finditer(text):
        for i in range(m.start(), m.end()):
            if chars[i] != "\n":
                chars[i] = " "
    return "".join(chars)


def _next_stops(text):
    """Позиции ближайших `)`, пробела/перевода строки и `>` от каждой позиции — чтобы разбор
    назначения не проходил хвост текста заново на каждый `](`: без таблицы текст из `](` без пары
    разбирался квадратично (20 000 скобок — 0,7 с на Mac, 1,3 с на раннере)."""
    n = len(text)
    stop = [n] * (n + 1)
    gt = [n] * (n + 1)
    for i in range(n - 1, -1, -1):
        c = text[i]
        stop[i] = i if (c == ")" or c.isspace()) else stop[i + 1]
        gt[i] = i if c == ">" else gt[i + 1]
    return stop, gt


def destination(text, j, stops=None):
    """`(<путь> "заголовок")` начиная с `(` в позиции j: (путь, позиция пути, конец) или None."""
    if j >= len(text) or text[j] != "(":
        return None
    n = len(text)
    k = WS_RE.match(text, j + 1).end()
    if k >= n:
        return None
    stop, gt = stops if stops is not None else _next_stops(text)
    if text[k] == "<" and k + 1 < gt[k] < n:
        m_start, m_end = k, gt[k] + 1
    else:
        m_start, m_end = k, stop[k]
        if m_end == k or m_end == n:
            return None
    after = WS_RE.match(text, m_end).end()
    title = TITLE_RE.match(text, after)
    if title:
        after = WS_RE.match(text, title.end()).end()
    if after < n and text[after] == ")":
        return text[m_start:m_end], m_start, after + 1
    return None


def scan_links(text):
    """Цели Markdown-ссылок и картинок: `](путь)`, — и участки назначений `(…)` (в них `href="…"` из
    заголовка ссылки не HTML-атрибут). Вложенная картинка (`[![alt](img.png)](page.md)`) и любая
    вложенность скобок в тексте проверяются — открывающие скобки считаются стеком, поэтому разбор
    линейный. Экранированная скобка (`\\[x](y)`) — обычный текст, а ссылка после экранированной
    обратной косой черты (`\\\\[x](y)`) — настоящая."""
    links, spans, open_brackets, i, n = [], [], [], 0, len(text)
    stops = None
    while i < n:
        c = text[i]
        if c == "\\":
            i += 2
            continue
        if c == "[":
            open_brackets.append(i)
        elif c == "]" and open_brackets:
            open_brackets.pop()
            if stops is None:
                stops = _next_stops(text)
            link = destination(text, i + 1, stops)
            if link:
                target, pos, end = link
                links.append((target, pos))
                spans.append((i + 1, end))
                i = end
                continue
        i += 1
    return links, spans


def markdown_links(text):
    """Только цели Markdown-ссылок и картинок (см. `scan_links`)."""
    return scan_links(text)[0]


def tracked_files(include_untracked=False):
    cmd = ["git", "-c", "core.quotepath=off", "ls-files", "--cached", "--exclude-standard"]
    if include_untracked:
        cmd.insert(5, "--others")
    out = subprocess.run(cmd, cwd=REPO_ROOT, capture_output=True, text=True, check=True).stdout
    return [f for f in out.split("\n") if f and (REPO_ROOT / f).exists()]


def heading_slugs(rel):
    """Якоря заголовков файла по правилам GitHub: нижний регистр, пунктуация убирается (кроме `-` и `_`),
    пробел → `-`, повтор заголовка получает суффикс `-1`, `-2`… Заголовки внутри ``` не считаются."""
    if rel in _slug_cache:
        return _slug_cache[rel]
    slugs, seen = set(), Counter()
    try:
        text = (REPO_ROOT / rel).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        text = ""
    body = visible(text)
    for line in body.split("\n"):
        m = HEADING_RE.match(line)
        if not m:
            continue
        title = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", m.group(2))
        slug = re.sub(r"[^\w\- ]", "", title.lower()).replace(" ", "-")
        n = seen[slug]
        seen[slug] += 1
        slugs.add(slug if n == 0 else f"{slug}-{n}")
    slugs.update(EXPLICIT_ANCHOR_RE.findall(body))
    _slug_cache[rel] = slugs
    return slugs


def host_only_prefixes():
    path = REPO_ROOT / ".claude/scripts/docs_linkcheck.host-only.txt"
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return ()
    return tuple(ln.strip() for ln in lines if ln.strip() and not ln.lstrip().startswith("#"))


def main():
    scan_all = "--all" in sys.argv
    host_only = host_only_prefixes()
    files = tracked_files(include_untracked="--include-untracked" in sys.argv)
    fileset = set(files)
    dirs = set()
    for f in files:
        d = posixpath.dirname(f)
        while d:
            dirs.add(d)
            d = posixpath.dirname(d)

    def exists(p):
        p = p.rstrip("/")
        return p in fileset or p in dirs

    problems = []
    for f in files:
        if SKIP.search(f) or BINARY.search(f) or (not scan_all and not DOC_LAYER.search(f)):
            continue
        try:
            text = (REPO_ROOT / f).read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        lines = text.split("\n")
        text = visible(text)  # примеры в блоках кода ссылками и путями не считаются

        def line_of(pos):
            return text.count("\n", 0, pos) + 1

        if f.endswith((".md", ".mdc", ".html")):
            links_text = without_inline_code(text)
            targets, destinations = scan_links(links_text)
            targets += [(m.group(1), m.start(1)) for m in HTML_LINK_RE.finditer(links_text)
                        if not any(start <= m.start(1) < end for start, end in destinations)]
            if f.endswith(".md"):  # ссылки-сноски: `[текст][ref]` + определяется `[ref]: path`
                targets += [(m.group(1), m.start()) for m in REF_LINK_RE.finditer(links_text)]
            for target, pos in targets:
                if not target or "*" in target or "{{" in target or "${" in target:
                    continue
                target = target[1:-1] if target.startswith("<") else target
                anchor = urllib.parse.unquote(target.split("#", 1)[1]) if "#" in target else ""
                if target.startswith("#"):  # якорь в этом же файле
                    if f.endswith(".md") and anchor and anchor not in heading_slugs(f):
                        ln = line_of(pos)
                        if not HISTORY.search(lines[ln - 1]):
                            problems.append((f, ln, target, f))
                    continue
                if EXTERNAL.match(target):
                    continue
                path = urllib.parse.unquote(target.split("#")[0].split("?")[0])
                if not path or not re.search(r"[./]", path):
                    continue
                resolved = posixpath.normpath(posixpath.join(posixpath.dirname(f), path))
                if resolved.startswith("..") or GENERATED.match(resolved):
                    continue
                ok = exists(resolved)
                if ok and anchor and resolved.endswith(".md") and resolved in fileset:
                    ok = anchor in heading_slugs(resolved)
                if ok:
                    continue
                ln = line_of(pos)
                if not HISTORY.search(lines[ln - 1]):
                    problems.append((f, ln, target, resolved))
        for m in MENTION_RE.finditer(text):
            p, anchor = m.group(1), urllib.parse.unquote(m.group(2) or "")
            # проверяем только то, что однозначно путь: файл с расширением или каталог со слешем
            if not re.search(r"(\.[A-Za-z0-9]+|/)$", p):
                continue
            if exists(p) or exists(p.rstrip(".")):
                if anchor and p.endswith(".md") and p in fileset and anchor not in heading_slugs(p):
                    ln = line_of(m.start())
                    if not HISTORY.search(lines[ln - 1]):
                        problems.append((f, ln, f"{p}#{anchor}", p))
                continue
            ln = line_of(m.start())
            if not HISTORY.search(lines[ln - 1]):
                problems.append((f, ln, p, posixpath.normpath(p)))

    def of_host(path):
        return any(path == pre.rstrip("/") or path.startswith(pre) for pre in host_only)

    host = sorted({pr[:3] for pr in problems if of_host(pr[3])})
    real = sorted({pr[:3] for pr in problems if not of_host(pr[3])})
    for f, ln, target in real:
        print("%s:%d\t%s" % (f, ln, target))
    scope = "весь репозиторий" if scan_all else "слой документации"
    if host:
        print("— документы host-проекта (docs_linkcheck.host-only.txt): ссылок %d, код возврата не меняют" % len(host),
              file=sys.stderr)
    print("— %s: висячих ссылок %d" % (scope, len(real)), file=sys.stderr)
    return 1 if real else 0


if __name__ == "__main__":
    sys.exit(main())
