"""
Разбор Bash для merge-guard (pre-tool-use-merge-guard.py): слова команд, а не подстроки.

Решений не принимает. Отдаёт argv по командам, цели перенаправлений, источники stdin, тела heredoc с их читателями
и команды из подстановок `$(…)`/`` `…` ``/`<(…)`/`=(…)` (zsh). Ключевые слова shell (`if … then`, `do`, `!`, `{`)
и обёртки (`env`, `sudo`, `xargs`) снимаются с начала команды, переменные из `NAME=…` и `for NAME in …` — в argv.
"""
import glob
import os
from functools import lru_cache
import re
import shlex

from merge_guard_comments import CHANGED, comment_char_may_change, comment_char_seen, comment_readings, strip_comments  # noqa: F401 хуку
from merge_guard_files import open_regular
from merge_guard_vars import (ASSIGN, LOST, PWD_PHYS, QCLOSE, QOPEN, QSPACE, SHELL_WORDS, SUBST, clean, dir_vars,  # noqa: F401
                              expand_vars, is_lost, note_vars, substitute, words)  # … — и хуку
from merge_guard_expand import NAMES_MAX, brace_words  # раскрытия до запуска
from merge_guard_heredoc import cut_heredocs, heredoc_text, join_lines  # noqa: F401 — и для хука (SE-83)

PROC = SUBST + "P"  # на месте <(…) и =(…): PROC + номер в списке подстановок — файл с выводом этой команды
HERE = "\0herestring "  # в sources: текст here-string (bash <<< '…'), не файл
SUBST_AT = re.compile(rf"{SUBST}C(\d+)x")  # на месте $(…) и `…`: SUBST, C, номер в списке подстановок, x (subst_code)
CURRENT = "MGHEAD"  # на месте $(git branch --show-current): текущая ветка папки, где выполняется shell
SEPARATORS = set(";&|()<>\n")
WRAPPERS = {"sudo", "doas", "env", "command", "exec", "nohup", "time", "nice", "caffeinate", "xargs", "builtin",
            "noglob", "nocorrect", "-", "parallel", "watch", "stdbuf", "unbuffer", "chronic", "arch"}  # `-`, nocorrect — zsh
WRAPPER_VALUE_FLAGS = {"-I", "-n", "-P", "-L", "-d", "-E", "-s", "-u", "-g", "-C", "-k"}
SHELLS = {"bash", "sh", "zsh", "dash"}
# `$(…)`, которая печатает текущую ветку: на её место — CURRENT, остальные подстановки в цели push — «не видно куда».
CURRENT_BRANCH = re.compile(r"\s*git\s+(branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD"
                            r"|symbolic-ref\s+(-q\s+)?--short(\s+-q)?\s+HEAD)\s*")
PWD_CMD = re.compile(r"\s*pwd(\s+(?:-[LPe]+|--physical|--logical))?\s*")  # `$(pwd)` — папка shell: на их место — ${PWD}


def pwd_ref(opt):
    """На место `$(pwd [-L|-P])`: `${PWD}` (логический), ``${MGPWDP}`` — физический путь (SE-183), его даёт dir_vars."""
    return "${" + PWD_PHYS + "}" if opt and ("P" in opt or "phys" in opt) else "${PWD}"


def _subst_end(cmd, i):
    """Индекс закрывающей `)` для `$(` в позиции i (с учётом вложенных скобок и одинарных кавычек)."""
    depth, j, quote = 0, i + 1, False
    while j < len(cmd):
        c = cmd[j]
        if quote:
            quote = c != "'"
        elif c == "'":
            quote = True
        elif c == "\\":
            j += 1
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return j
        j += 1
    return len(cmd)


def cut_substitutions(cmd, quotes=True):
    """`$(…)` и `` `…` `` вне одинарных кавычек, в том числе внутри двойных, и `<(…)`/`>(…)`/`=(…)` вне кавычек:
    команда — в список, на её место — SUBST (`$(git branch --show-current)` и подобные — HEAD), у `<(…)` и `=(…)`
    (zsh, в начале слова) — PROC с номером: shell подставит путь к файлу с выводом команды, его читают как скрипт
    или stdin. quotes=False — тело heredoc без кавычек у метки: там `'` не кавычка, а подстановки shell выполняет."""
    out, inner, i, quote = [], [], 0, None
    while i < len(cmd):
        c = cmd[i]
        if quote == "'":
            quote = None if c == "'" else quote
        elif c == "\\":
            out.append(cmd[i:i + 2])
            i += 2
            continue
        elif c == "'" and quote is None and quotes:
            quote = "'"
        elif c == '"' and quotes:
            quote = None if quote == '"' else '"'
        elif cmd.startswith("$(", i) or (quote is None and quotes and (cmd.startswith(("<(", ">("), i) or (
                cmd.startswith("=(", i) and (i == 0 or cmd[i - 1] in " \t\n;&|(<>")))):
            end = _subst_end(cmd, i)
            body = cmd[i + 2:end]
            if cmd[i] == "$" and CURRENT_BRANCH.fullmatch(body):
                out.append(CURRENT)
            elif cmd[i] == "$" and (pw := PWD_CMD.fullmatch(body)):
                out.append(pwd_ref(pw.group(1)))
            else:
                out.append(f"{PROC}{len(inner)}" if cmd[i] in "<=" else f"{SUBST}C{len(inner)}x")
                inner.append(body)
            i = end + 1
            continue
        elif c == "`":
            end = cmd.find("`", i + 1)
            end = len(cmd) if end < 0 else end
            if pw := PWD_CMD.fullmatch(cmd[i + 1:end]):
                out.append(pwd_ref(pw.group(1)))
            else:
                out.append(f"{SUBST}C{len(inner)}x")
                inner.append(cmd[i + 1:end])
            i = end + 1
            continue
        out.append(c)
        i += 1
    return "".join(out), inner


FD = re.compile(r"(?<![^\s;&|(])\d+(?=[<>])")  # `0<f`, `2>&1`: номер дескриптора — не аргумент команды
# `⏎<<`, `⏎</dev/null` — одна серия пунктуации (после склейки `\`⏎ — SE-83): перевод строки кончает команду до редиректа
NL_REDIRECT = re.compile(r"(?<=\n)(?=[<>])")


VAR_TOKEN = re.compile(r"\$\{[^}]*\}|\$[A-Za-z_]\w*")
ANSI_SIMPLE = {"a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b", "f": "\f", "n": "\n", "r": "\r", "t": "\t",
               "v": "\v", "\\": "\\", "'": "'", '"': '"', "?": "?"}


def _ansi_decode(text):
    """Тело `$'…'` bash: escape-последовательности ANSI-C (SE-182)."""
    out, i = [], 0
    while i < len(text):
        c = text[i]
        if c != "\\":
            out.append(c)
            i += 1
            continue
        i += 1
        if i >= len(text):
            out.append("\\")
            break
        e, i = text[i], i + 1
        if e in ANSI_SIMPLE:
            out.append(ANSI_SIMPLE[e])
        elif e in "x":
            m = re.match(r"[0-9a-fA-F]{1,2}", text[i:])
            if m:
                out.append(chr(int(m.group(0), 16)))
                i += len(m.group(0))
            else:
                out.append("\\x")
        elif e in "01234567":
            m = re.match(r"[0-7]{0,2}", text[i:])
            out.append(chr(int(e + m.group(0), 8)))
            i += len(m.group(0))
        elif e in "uU":
            n = 4 if e == "u" else 8
            m = re.match(rf"[0-9a-fA-F]{{1,{n}}}", text[i:])
            if m and int(m.group(0), 16) <= 0x10FFFF:
                out.append(chr(int(m.group(0), 16)))
                i += len(m.group(0))
            else:
                out.append("\\" + e)
        elif e == "c" and i < len(text):
            out.append(chr(ord(text[i]) & 0x1F))
            i += 1
        else:
            out.append("\\" + e)
    return "".join(out)


def _prepare(cmd):
    """Кавычки до shlex: ANSI-C `$'…'` (SE-182), метки кавычек (значение в кавычках не делится, SE-137) и граница
    имени переменной после кавычки или `\\` (SE-185)."""
    if not re.search(r"[$'\"\\]", cmd):
        return cmd
    out, i, quote = [], 0, None
    while i < len(cmd):
        c = cmd[i]
        if quote == "'":
            out.append(c)
            if c == "'":
                quote = None
            i += 1
            continue
        if c == "\\":
            out.append(cmd[i:i + 2])
            i += 2
            continue
        if quote == '"':
            if c == " ":
                out.append(QSPACE)
                i += 1
                continue
            if c == '"':
                quote = None
                out.append(c)
                i += 1
                continue
            if c == "$":
                m = VAR_TOKEN.match(cmd, i)
                if m:
                    ref = m.group(0)
                    if not ref.startswith("${") and cmd[m.end():m.end() + 1] in ("'", '"', "\\"):
                        ref = "${" + ref[1:] + "}"
                    out.append(QOPEN + ref + QCLOSE)
                    i = m.end()
                    continue
            out.append(c)
            i += 1
            continue
        if c in ("'", '"'):
            quote = c
            out.append(c)
            i += 1
            continue
        if c == "$" and cmd.startswith("$'", i):
            j = i + 2
            while j < len(cmd):
                if cmd[j] == "\\":
                    j += 2
                    continue
                if cmd[j] == "'":
                    break
                j += 1
            if j < len(cmd):
                out.append(shlex.quote(_ansi_decode(cmd[i + 2:j])))
                i = j + 1
                continue
        if c == "$":
            m = VAR_TOKEN.match(cmd, i)
            if m:
                ref = m.group(0)
                if not ref.startswith("${") and cmd[m.end():m.end() + 1] in ("'", '"', "\\"):
                    ref = "${" + ref[1:] + "}"
                out.append(ref)
                i = m.end()
                continue
        out.append(c)
        i += 1
    return "".join(out)


OPS = re.compile(r"\(\)|<<<|<<-|<<|>>|<>|<&|>&|>\||&&|\|\||;;&|;;|;&|\|&|&>>|&>|[;&|()<>\n]")


def split_ops(token):
    """Разделитель, склеенный с редиректом (`;<`, `|<`, `&&<`, `;>`): каждый оператор — отдельным словом (SE-149)."""
    if not token or not set(token) <= SEPARATORS:
        return [token]
    out, i = [], 0
    while i < len(token):
        m = OPS.match(token, i)
        out.append(m.group(0) if m else token[i])
        i += m.end() - i if m else 1
    return out


ARRAY_HEAD = re.compile(r"[A-Za-z_]\w*(?:\[[^\]\n]*\])?\+?=[ \t]*\(")


def _array_words(cmd):
    """`A=(a b c)`, `A+=(x)`, `A[i]=(…)` — одно слово: скобки литерала массива не делят команду (SE-202)."""
    if "=(" not in cmd:
        return cmd
    out, i = [], 0
    while i < len(cmd):
        c = cmd[i]
        if c in "'\"`":
            j = cmd.find(c, i + 1)
            j = len(cmd) if j < 0 else j + 1
            out.append(cmd[i:j])
            i = j
            continue
        if c == "\\":
            out.append(cmd[i:i + 2])
            i += 2
            continue
        if (i == 0 or cmd[i - 1] in " \t\n;&|(") and (c.isalpha() or c == "_"):
            m = ARRAY_HEAD.match(cmd, i)
            if m:
                depth, j = 1, m.end()
                while j < len(cmd) and depth:
                    if cmd[j] == "\\":
                        j += 2
                        continue
                    if cmd[j] in "'\"`":
                        k = cmd.find(cmd[j], j + 1)
                        j = len(cmd) if k < 0 else k + 1
                        continue
                    depth += (cmd[j] == "(") - (cmd[j] == ")")
                    j += 1
                if not depth:
                    out.append(shlex.quote(cmd[i:j]))
                    i = j
                    continue
        out.append(c)
        i += 1
    return "".join(out)


def _lexer(cmd):
    cmd = _prepare(_array_words(re.sub(r"\$\{\(([^()]*)\)", r"${#\1#", FD.sub("", cmd))))
    lex = shlex.shlex(cmd, posix=True, punctuation_chars=";&|()<>\n")
    lex.whitespace = " \t\r"
    lex.whitespace_split = True
    lex.commenters = ""
    return lex


def tokenize(cmd):
    """Слова и разделители; флаги zsh `${(L)G}` — `${#L#G}`: скобки внутри не делят слово, имя не подставляется."""
    return [p for t in _lexer(cmd) for p in split_ops(t)]


def case_filter(tokens):
    """OPS-146: из потока токенов убрать синтаксис `case`: заголовок (`case X in`), шаблоны (`a|b)`, `@(a|b))`) и `esac`;
    `;;`, `;&`, `;;&` в конце тела — разделитель команд. Тело case разбирается как обычная команда, шаблон — нет:
    иначе `@(a|tmux))` читался как вызов tmux. Закрывающая скобка шаблона — та, что при глубине групп 0."""
    out, stack, popen = [], [], 0
    for t in tokens:
        st = stack[-1] if stack else None
        if st == "header":
            if t == "in":
                stack[-1], popen = "pattern", 0
            continue
        if st == "pattern":
            if t == "esac":  # шаблонов больше нет — конец case
                stack.pop()
                out.append(";")
            elif t and t[0] == ";":  # битый заголовок `case x in; cmd`: дальше команды, а не шаблон
                stack[-1] = "body"
                out.append(";")
            elif t and set(t) <= set("()&|;"):
                for ch in t:
                    if ch == "(":
                        popen += 1
                    elif ch == ")":
                        if popen:
                            popen -= 1
                        else:
                            stack[-1] = "body"
                            break
            continue
        if t in (";;", ";&", ";;&"):
            if stack and stack[-1] == "body":
                stack[-1] = "pattern"
            out.append(";")
            continue
        if t == "esac" and stack and stack[-1] == "body":
            stack.pop()
            out.append(";")
            continue
        if t == "case":
            stack.append("header")
            continue
        out.append(t)
    return out


def split_commands(tokens):
    """[(argv, цели записи-перенаправления, файлы на stdin через `<`, stdin из конвейера `|`, (дно, уровень))] по
    разделителям ; && || | ( ) и переводу строки. Слово после `<<<` — строка, не файл: в sources на её месте None, как
    и у `<&` (чужой дескриптор) — что придёт на stdin, не видно. `<>` открывает файл и на stdin, и на запись.
    Уровень — глубина подоболочек `( … )` у команды, дно — самая мелкая глубина после предыдущей команды: всё, что
    глубже дна, закрылось, и папка shell там — как до открытия."""
    argv, targets, sources, piped, skip, hs = [], [], [], False, None, False
    depth = floor = 0
    mark = None
    for t in (p for x in case_filter(tokens) for p in (NL_REDIRECT.split(x) if set(x) <= SEPARATORS else (x,))):
        if t and set(t) <= SEPARATORS:
            depth = max(0, depth + t.count("(") - t.count(")"))
            floor = min(floor, depth)
            if t == "<>":
                skip, hs = "both", False
            elif ">" in t:
                skip, hs = "target", False
            elif "<" in t:
                skip, hs = ("source" if t == "<" else "string"), t == "<<<"
                if t in ("<<<", "<&"):
                    sources.append(None)
                    if mark is None:  # `⏎<<<` без слова — команда и без слова: уровень нужен (линза backend 6910273773)
                        mark, floor = (floor, depth), depth
            else:  # перед `|` и `&` — подоболочка в bash и zsh: папка и переменные после неё — как до неё
                if argv or targets or sources:
                    yield argv, targets, sources, piped, mark if t.strip("\n") not in ("|", "|&", "&") else (
                        mark[0], mark[1] + 1)
                argv, targets, sources, skip, mark, hs = [], [], [], None, None, False
                piped = t.replace("\n", "") in ("|", "|&")
            continue
        if mark is None:
            mark, floor = (floor, depth), depth
        if skip in ("target", "both"):
            targets.append(t)
        if skip in ("source", "both"):
            sources.append(t)
        elif skip == "string" and hs:
            if sources and sources[-1] is None:
                sources[-1] = HERE + t
            else:
                sources.append(HERE + t)
        elif skip is None:
            argv.append(t)
        skip, hs = None, False
    if argv or targets or sources:
        yield argv, targets, sources, piped, mark


def normalize(argv):
    """Команда без префиксов (см. strip_prefix), первое слово — без пути: `/opt/homebrew/bin/gh` → `gh`."""
    rest = [clean(x) for x in strip_prefix(argv)]
    return [command_name(rest[0])] + rest[1:] if rest else []


@lru_cache(maxsize=8192)
def command_name(word):
    """Имя команды без пути: `/opt/homebrew/bin/gh` → `gh`; zsh `=gh` (EQUALS) — путь к gh, тоже `gh`. Без регистра:
    на APFS `GIT` и `Gh` — те же git и gh (SE-145). Имя с `$` и подстановкой — как есть: в нём имя переменной.
    Встроенные команды shell регистр различают — для них exact_name (SE-90)."""
    base = exact_name(word)
    return base.casefold() if re.fullmatch(r"[\w.+-]+", base) and SUBST not in base else base


@lru_cache(maxsize=8192)
def exact_name(word):
    """Имя команды без пути, как написано: `CD x` — не встроенная `cd`, а /usr/bin/cd в подоболочке (папка та же)."""
    w = word.lstrip("`")
    return os.path.basename(w[1:] if w.startswith("=") and len(w) > 1 else w)


def strip_prefix(argv):
    """Снять ключевые слова shell, присваивания (`A=…`, `A+=…`, `a[1]=…`) и обёртки; после `env` и `sudo` присваивание —
    любое слово с `=` (`env X.Y=1 gh …`); `env -S 'строка'` — разобрать строку как команду."""
    i, env_like = 0, False
    while i < len(argv):
        t = argv[i].lstrip("`")
        if t in SHELL_WORDS or ASSIGN.fullmatch(t) or env_like and "=" in t and not t.startswith("="):
            i += 1
            continue
        base = command_name(t)
        env_like = base in ("env", "sudo")
        if base == "repeat" and i + 1 < len(argv):  # zsh `repeat 2 gh pr merge 1` — цикл, команда после числа
            i += 2
            continue
        if base == "command" and any(re.fullmatch(r"-[pvV]*[vV][pvV]*", x) for x in argv[i + 1:i + 2]):
            return argv[i:]  # `command -v node` — поиск команды, не запуск
        if base in WRAPPERS or base == "timeout":
            i += 1
            while i < len(argv) and argv[i].startswith("-"):
                if base == "env" and argv[i] in ("-S", "--split-string"):
                    return strip_prefix(words(argv[i + 1] if i + 1 < len(argv) else "") + argv[i + 2:])
                if base == "env" and argv[i].startswith(("-S", "--split-string=")):
                    value = argv[i].split("=", 1)[1] if argv[i].startswith("--") else argv[i][2:]
                    return strip_prefix(words(value) + argv[i + 1:])
                i += 2 if argv[i] in WRAPPER_VALUE_FLAGS else 1
            if base == "timeout":
                i += 1
            continue
        break
    return argv[i:]


def expand_word(word, cwd):
    """Пути, которые shell подставит на место имени файла: `{a,b}` — оба, `~+` — папка shell, маска `*?[` — файлы от
    cwd (совпадений нет — слово как есть, как у bash). Не больше NAMES_MAX."""
    out = []
    for w in brace_words(word)[:NAMES_MAX] if "{" in word else [word]:
        w = cwd + w[2:] if w == "~+" or w.startswith("~+/") else w
        hits = sorted(glob.glob(os.path.join(glob.escape(cwd), os.path.expanduser(w)))) if re.search(r"[*?[]", w) else []
        out += hits or [w]
    return out[:NAMES_MAX]


# Как оболочка или интерпретатор разбирают свои опции (сверено с bash 5, python 3, perl 5, ruby, node):
# (буквы кода, длинные опции кода, буквы со значением — остаток связки или следующий аргумент,
#  буквы со значением только внутри связки — регэксп того, что они съедают, дальше связка продолжается).
# У оболочки буква со значением (`-o`, `-O`) всегда берёт следующий аргумент, а связка продолжается: `-oe pipefail`.
_REST = ".*"
LAUNCHERS = {
    "sh": ("c", (), "oO", {}),
    "python": ("c", (), "WXm", {}),
    "node": ("ep", ("--eval", "--print"), "rC", {}),
    "perl": ("eE", (), "I", {"l": "[0-7]*", "0": "(x[0-9a-fA-F]*|[0-7]*)", "C": "[IOESioDALa0-9]*", "d": "t?([:=].*)?",
                             **dict.fromkeys("MmxDiVF", _REST)}),
    "ruby": ("e", (), "rICE", {"0": "[0-7]*", **dict.fromkeys("xiFKTW", _REST)}),
    "osascript": ("e", (), "ls", {}),
}
INFO = {"node": {"-v", "-h"}, "python": {"-V", "-h"}, "perl": {"-v"}}  # и у всех `--version`, `--help`: только справка
STDIN_CODE = {"sh": "s", "python": "i"}  # `bash -s x` — код из stdin, x — аргумент; `python3 -i x.py` — stdin после x.py
LONG_VALUED = {"--rcfile", "--init-file", "--require", "--import", "--loader", "--experimental-loader", "--conditions",
               "--input-type", "--check-hash-based-pycs", "--emulate"}  # `zsh --emulate csh` — режим, не скрипт (SE-77)
SCRIPT_EXT = re.compile(r"\.(sh|bash|zsh|py|[mc]?js|[mc]?ts|pl|rb|scpt|applescript)$")
SCRIPT_MAX = 4 * 1024 * 1024
# Исполняемый файл ядра (ELF, Mach-O, universal) — не текст скрипта. NUL в тексте — не признак: bash отказывается от
# файла, только если NUL стоит до первого перевода строки, а дальше выполняет строки как обычно.
EXEC_MAGIC = (b"\x7fELF", b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe",
              b"\xca\xfe\xba\xbe")


def launcher(word):
    """Семейство оболочки или интерпретатора по имени команды (python3.12 → python, `BASH` → bash); не они — None."""
    word = command_name(word)
    if word in SHELLS:
        return "sh"
    w = re.sub(r"[\d.]+$", "", word)
    return w if w in LAUNCHERS else None


def launch_args(a):
    """Как `bash`/`python3`/`node`/… поймут argv: (код в опциях, код из stdin, файл скрипта, модуль `python -m`, индекс
    конца опций). У оболочки с `-c` «файл» — сама строка кода; у интерпретатора с кодом (`-c`, `-e`) файла нет;
    `-` — stdin. Опции — a[1:конец]: искать файл по имени нельзя, оно бывает и значением опции (`+o noexec noexec`)."""
    fam = launcher(a[0])
    letters, longs, valued, attached = LAUNCHERS[fam]
    code, stdin, i = False, False, 1
    while i < len(a):
        x = a[i]
        if x == "--":
            i += 1
            break
        if x == "-" or len(x) < 2 or x[0] not in "-+" or (x[0] == "+" and fam != "sh"):
            break
        if x in ("--version", "--help") or x in INFO.get(fam, ()):  # `node -v` код не читает — как пустой код в опциях
            return True, False, None, None, i
        i += 1
        if x.startswith("--"):
            code = code or x.split("=", 1)[0] in longs
            i += x in LONG_VALUED
            continue
        k = 1
        while k < len(x):
            ch, k = x[k], k + 1
            stdin = stdin or ch in STDIN_CODE.get(fam, "")
            if ch in letters:
                code = True
                if fam != "sh":  # остаток связки или следующий аргумент — сам код, а не файл
                    i += k == len(x)
                    return code, stdin, None, None, i
            elif ch in valued and fam == "sh":  # bash: `-o`/`-O` берут следующий аргумент, остаток связки — флаги
                if command_name(a[0]) == "zsh":  # zsh: `-O` — флаг, у `-o` остаток связки — имя опции (`-onocorrect`, SE-85)
                    if ch == "O":
                        continue
                    if x[k:]:
                        break
                i += 1
            elif ch in valued:
                value = x[k:] or (a[i] if i < len(a) else "")
                if fam == "python" and ch == "m":
                    return code, stdin, None, value, i
                i += k == len(x)
                break
            elif ch in attached:
                k += re.match(attached[ch], x[k:]).end()
    return code, stdin, (a[i] if i < len(a) else None), None, i


def device(path_str, cwd):
    """Путь в /dev или /proc (`/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`, ссылка на них): shell читает оттуда поток,
    а не файл — номера дескрипторов tokenize снимает, поэтому это stdin команды."""
    p = os.path.normpath(os.path.join(cwd, os.path.expanduser(path_str)))
    return any(x == "/dev" or x.startswith(("/dev/", "/proc/")) for x in (p, os.path.realpath(p)))


def cat_files(argvs, stdin_files, cwd="."):
    """Что предыдущая стадия конвейера отдаёт на stdin: у `cat` — файлы-аргументы, а без них или с `-` — свой stdin, и
    из `<`, и из конвейера (`cat f.sh | cat | bash`); `tee` отдаёт свой stdin. Остальное — None: не видно. Варианты
    подстановки — все. `cat /dev/stdin` — тоже свой stdin."""
    out = []
    for a in argvs:
        files = [x for x in a[1:] if not x.startswith("-")] if a[:1] == ["cat"] else []
        stdin = "-" in a[1:] or any(device(x, cwd) for x in files)
        files = [x for x in files if not device(x, cwd)]
        if a[:1] == ["tee"] or (a[:1] == ["cat"] and (not files or stdin)):
            out += list(stdin_files) or [None]
        elif a[:1] != ["cat"]:
            out.append(None)
        out += files
    return out or [None]


def proc_files(body, cwd):
    """Что `<(…)` и `$(…)` выводят: у `cat` — его файлы и stdin (cat_files), у `< f` без команды — f (`$(< f)` bash,
    `<(< f)` zsh), у прочих — None."""
    try:
        commands = split_commands(tokenize(cut_substitutions(strip_comments(body, force=True))[0]))
    except ValueError:
        return [None]
    out, prev = [], ([], [])
    for argv, _, sources, piped, _ in commands:
        a = normalize(argv)
        stdin = sources or (cat_files(*prev, cwd) if piped else [])
        prev = ([a], stdin)
        out += cat_files([a], stdin, cwd) if a else list(sources)
    return out or [None]


def uncommented(text):
    """Shell-текст для грубого признака: без комментариев (strip_comments, force), тела heredoc — как их получит читатель
    (heredoc_text, join_lines; SE-83): для `python3 <<EOF` в них `#` — не комментарий shell. Текст может сменить знак
    комментария — комментарии остаются (SE-77)."""
    try:
        cmd, bodies = cut_heredocs(text)
        return "\n".join([cmd if comment_char_may_change(text) else strip_comments(cmd, force=True)] +
                         [join_lines(heredoc_text(b, e)) for _, b, e in bodies])
    except Exception:
        return text


def read_script(path_str, cwd):
    """(состояние, путь, текст) файла, который команда запустит как код. Состояние: ok, missing (нет или не прочесть),
    binary (исполняемый файл ядра, см. EXEC_MAGIC), big (больше 4 МБ — не проверить), lost (от папки, которую разбор
    не видит, — см. LOST)."""
    p = os.path.join(cwd, os.path.expanduser(path_str))
    if is_lost(p):
        return "lost", p, None
    p = os.path.realpath(p)
    f = open_regular(p)  # FIFO и устройство — как нет файла: не повиснуть на чтении
    if f is None:
        return "missing", p, None
    try:
        with f:
            head = f.read(4096)
            if head.startswith(EXEC_MAGIC):
                return "binary", p, None
            if os.fstat(f.fileno()).st_size > SCRIPT_MAX:
                return "big", p, None
            return "ok", p, (head + f.read()).replace(b"\0", b"").decode("utf-8", errors="replace")  # bash NUL отбрасывает
    except OSError:
        return "missing", p, None


def subst_code(code, bodies, cwd, stale):
    """Код eval и `sh -c` с подстановкой (`eval "$(cat e.sh)"`, `bash -c "$(< v.sh); \\$G \\$S"`): вывод `$(cat f)` и
    `$(< f)` (proc_files) — текст f без переводов строк в конце, он и подставляется. Остальные — SUBST без номера: вывод
    не виден, а номер во вложенном разборе указал бы на чужой список bodies. (код, файлы): файлы, которых не прочесть
    или которые переписывает та же команда (stale), — их разбирает вызывающий, как `source f`."""
    unseen = []

    def put(m):
        k = int(m.group(1))
        files = proc_files(bodies[k], cwd) if k < len(bodies) else [None]
        if None in files:
            return SUBST
        texts = [None if stale(f) else read_script(f, cwd)[2] for f in files]
        unseen.extend(f for f, t in zip(files, texts) if t is None)
        return SUBST if None in texts else "".join(texts).rstrip("\n")
    return SUBST_AT.sub(put, code), unseen


def syntax_only(opts, zsh=False):
    """Оболочка только проверит синтаксис файла (`bash -n x.sh`, `-o noexec`): `-n`/`+n` и `-o`/`+o noexec` bash
    применяет по порядку, решает последнее (`-n +n`, `+no noexec` — запуск, сверено с bash 3.2); интерактивный bash
    (`-i`, `--rcfile`, `--init-file`) `-n` не слушает. opts — слова до файла скрипта. zsh (SE-85, сверено с zsh 5.9):
    остаток связки после `o` — имя опции (`-onocorrect` — не `-n`, `-fonoexec` — noexec), `-O` — флаг без значения,
    регистр, `_` и `-` в имени не важны, `exec` — обратная к noexec опция (`-n -o exec`, `-n --exec` — запуск)."""

    def after(sign, name, on):  # noexec после опции `name` со знаком `-`/`+`; `None` — у bash `-O`, значение — shopt
        if zsh:
            return {"noexec": sign == "-", "exec": sign == "+"}.get(re.sub(r"[-_]", "", name.lower()), on)
        return sign == "-" if sign and name == "noexec" else on

    on, names = False, []  # names — знак у каждого `o` связки (у bash и `None` у `O`): значения — следующими словами
    for x in opts:
        if names:
            on = after(names.pop(0), x, on)
        elif zsh and x[:2] == "--" and x[2:]:  # `--no-exec`, `--EXEC` — опция по имени
            on = after("-", x[2:], on)
        elif x in ("--rcfile", "--init-file") or re.fullmatch(r"[-+][a-zA-Z]*i[a-zA-Z]*", x):
            return False
        elif re.fullmatch(r"[-+][a-zA-Z_]+", x):  # `_` — в имени опции zsh (`-oNO_EXEC`)
            cut = re.search(r"o.", x[1:]) if zsh else None
            flags, value = (x[:cut.start() + 2], x[cut.start() + 2:]) if cut else (x, None)
            on = x[0] == "-" if "n" in flags else on
            names += [x[0] if c == "o" else None for c in flags[1:] if c == "o" or c == "O" and not zsh]
            if value is not None:
                on = after(names.pop(), value, on)
    return on


def comments_off(a):
    """zsh с интерактивным режимом (SE-85): у него `interactive_comments` выключен, и `#` в строках со stdin — буква
    (`zsh -i < y.sh`, `cat y.sh | zsh -fi`). См. zsh_interactive (merge_guard_comments)."""
    from merge_guard_comments import zsh_interactive  # comments импортирует этот модуль
    return bool(a) and command_name(a[0]) == "zsh" and zsh_interactive(["zsh"] + [clean(x) for x in a[1:]])

def write_windows(chunk, write_re):
    """Куски кода вокруг каждой записи (OPS-147): от `;`/перевода строки до следующего. Защищённый путь в другом
    операторе — упоминание, а не запись: `sys.path.insert(0, '.claude/hooks')` рядом с `open('/tmp/x','w')` — проход,
    `open('.claude/settings.json','w')` — отказ."""
    start, spans = 0, []
    for part in re.finditer(r"[;\n]", chunk):
        spans.append((start, part.start()))
        start = part.end()
    spans.append((start, len(chunk)))
    return [chunk[a:b] for m in write_re.finditer(chunk) for a, b in [next(((a, b) for a, b in spans if a <= m.start() <= b), (0, len(chunk)))]]


def here_code(sources, env):
    """(источники-файлы, тексты here-string): `bash <<< '…'` — код виден и разбирается (SE-150)."""
    plain, codes = [], []
    for f in sources or []:
        if isinstance(f, str) and f.startswith(HERE):
            codes += [" ".join(v) for v in expand_vars([f[len(HERE):]], env)[0]]
        else:
            plain.append(f)
    return plain, codes


def echo_code(argvs):
    """Что напечатает предыдущая стадия конвейера, если это echo/printf: её код — текст для читателя (SE-150)."""
    out = []
    for a in argvs or []:
        if not a:
            return []
        cmd, args = command_name(a[0]), list(a[1:])
        if cmd == "echo":
            esc = any(re.fullmatch(r"-[neE]+", x) and "e" in x.lower() for x in args)
            args = [x for x in args if not re.fullmatch(r"-[neE]+", x)]
            out.append(_ansi_decode(" ".join(args)) if esc else " ".join(args))
        elif cmd == "printf":
            while args and args[0] in ("--", "-v"):
                args = args[1:] if args[0] == "--" else args[2:]
            fmt = args[0] if args else ""
            vals = list(args[1:])
            parts, text, i = [], fmt, 0
            while i < len(text):
                if text.startswith("%%", i):
                    parts.append("%")
                    i += 2
                elif text.startswith("%s", i):
                    parts.append(vals.pop(0) if vals else "")
                    i += 2
                elif text.startswith("%b", i):
                    parts.append(_ansi_decode(vals.pop(0) if vals else ""))
                    i += 2
                else:
                    parts.append(text[i])
                    i += 1
            out.append(_ansi_decode("".join(parts)))
        else:
            return []
    return out

def reads_stdin_code(a):
    """Какой разбор нужен команде, читающей код со stdin: "shell", "interp" или None."""
    fam = launcher(a[0]) if a else None
    if fam is None:
        return None
    code, stdin, first, module, end = launch_args(a)
    if code:
        return None
    if fam == "sh":
        return "shell" if stdin or first is None else None
    return "interp" if first is None and module is None else None


def _dq_escape(value):
    return re.sub(r"([\\\"$`])", r"\\\1", value)


def expand_positionals(code, params):
    """`sh -c КОД ИМЯ АРГ…`: $0/$1…, `$@`/`$*` — из аргументов после кода (SE-184)."""
    rest = params[1:]
    joined_raw = " ".join(rest)
    joined_quoted = " ".join(shlex.quote(x) for x in rest)
    out, i, quote = [], 0, None
    while i < len(code):
        c = code[i]
        if quote == "'":
            if c == "'":
                quote = None
            out.append(c)
            i += 1
            continue
        if c == "\\":
            out.append(code[i:i + 2])
            i += 2
            continue
        if c == '"':
            if quote == '"':
                quote = None
            else:
                quote = '"'
            out.append(c)
            i += 1
            continue
        if c == "$":
            m = re.match(r"\$(?:(\{)?([@*])(\})?|\{([1-9]\d*)\}|([1-9]))", code[i:])
            if m:
                if m.group(2):
                    if quote == '"' and code[i + m.end():i + m.end() + 1] == '"':
                        if out and out[-1] == '"':
                            out.pop()
                            prev = out[-1] if out else ""
                            out.append(joined_raw if prev in ("", " ", "\t", ";", "|", "&", "(", "\n") else
                                       shlex.quote(" ".join(rest)))
                            quote = None
                            i += m.end() + 1
                            continue
                        out.append(joined_quoted)
                    else:
                        out.append(joined_quoted if quote == '"' else joined_raw)
                else:
                    k = int(m.group(4) or m.group(5))
                    val = params[k] if k < len(params) else ""
                    out.append(_dq_escape(val) if quote == '"' else val)
                i += m.end()
                continue
        out.append(c)
        i += 1
    return "".join(out)


def reader_key(tokens):
    """Ключ читателя heredoc: `${f}` (после снятия кавычек, _prepare) и `$f` (слово до раскрытия) — то же имя (SE-188)."""
    return [re.sub(r"\$\{([^\W\d]\w*)\}", r"$\1", x) for x in tokens]
