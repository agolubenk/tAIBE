"""
Переменные shell для merge-guard (merge_guard_shell): какие значения может иметь `$NAME` в команде.

Порядок выполнения разбор не повторяет (ветки `if`, функции, циклы), поэтому повторное присваивание не заменяет
значение, а добавляет: у переменной — все значения, которые она получала в команде. Если команда меняет переменную
так, как разбор не повторяет (`read`, `printf -v`, `+=`, `${G:=…}`, `typeset -l`, `eval`, `source`), к значениям
добавляется «неизвестно» — само слово `$NAME`. Тогда на месте имени команды оно уходит в догадку, а в цели push
даёт отказ.
"""
import itertools
import os
import re
import shlex

SUBST = "MGSUBST"  # на месте $(…): цель refspec с ним не видна — отказ
SHELL_WORDS = {"if", "then", "elif", "else", "do", "while", "until", "!", "{", "}", "fi", "done"}
DECLARE = {"export", "local", "declare", "readonly", "typeset"}
SETTERS = DECLARE | {"read", "unset", "mapfile", "readarray", "getopts", "select", "vared", "zparseopts", "printf"}
RUN_TEXT = {"eval", "source", "."}  # чужой текст в этом же shell: присвоить может что угодно
READERS = {"read", "mapfile", "readarray", "vared", "getopts", "select", "zparseopts"}  # значение — из ввода
# Имена, которые оболочка читает сама (IMPLIED_VAR в merge_guard_launch): значение, заданное невидимо, — отказ (SE-136).
IMPLIED_NAMES = frozenset("""BASH_ENV ENV MAKEFILES VPATH GPATH MAKEFLAGS GNUMAKEFLAGS
    NODE_OPTIONS .SHELLFLAGS .RECIPEPREFIX .EXTRA_PREREQS npm_config_node_options npm_config_script_shell""".split())
READ_VALUE = {"read": {"-p", "-d", "-i", "-n", "-N", "-t", "-u"},  # опции со значением, не имя переменной
              "mapfile": {"-d", "-n", "-O", "-s", "-u", "-C", "-c"}, "readarray": {"-d", "-n", "-O", "-s", "-u", "-C", "-c"}}
BLIND = "\0blind"  # ключ env: имена, заданные невидимо (`read G`), "*" — любые (`source e.sh`): догадка строже
ARR = "\0array"  # ключ env: {имя: [кортеж элементов, …]} — массивы bash (`A=(…)`, `A[i]=…`, `A+=(…)`), SE-202
ASSIGN = re.compile(r"([^\W\d]\w*)(\[.*\])?(\+?)=(.*)", re.S)  # `A=…`, `A+=…`, `a[1]=…`; в zsh имя — и не ASCII
EXPAND_SET = re.compile(r"\$\{([^\W\d]\w*)(?:\[[^]]*\])?:{0,2}=")  # `${ИМЯ:=…}` / `${ИМЯ=…}` — присваивание без слова `ИМЯ=…`
VAR = re.compile(r"\$\{?([^\W\d]\w*)")
MAX_VARIANTS = 16
MAX_SCAN = 64  # сколько вариантов реально перебираем, даже когда уже отмечено переполнение (SE-180)
LOST = "/.merge-guard-lost-dir"  # папка shell, которую разбор не видит (`cd "$X"`, `cd $(…)`), см. merge_guard_dirs
PWD_PHYS = "MGPWDP"  # $MGPWDP — физический путь папки shell для `$(pwd -P)` (SE-183), ведёт dir_vars
GLOB = re.compile(r"[*?[]")  # `cd g*`: какую папку выберет shell, разбор не знает
CODE = re.compile(r"[;&|\s]")  # разделитель или пробел в слове — оно в кавычках: код `bash -c`, `eval` (#480 B1)
QOPEN, QCLOSE, QSPACE = "\x02", "\x03", "\x05"  # метки кавычек: значение в кавычках — одно слово (SE-137, SE-185)
QUOTED_REF = re.compile(re.escape(QOPEN) + r"[^" + re.escape(QCLOSE) + r"]*" + re.escape(QCLOSE))


def clean(text):
    """Убрать метки кавычек: пробел, бывший в кавычках, — снова пробел (SE-137)."""
    return text.replace(QOPEN, "").replace(QCLOSE, "").replace(QSPACE, " ")


def _protect(text):
    """Пробелы значения внутри кавычек — не делят слово; пробелы вне кавычек остаются разделителями."""
    out = re.sub(rf"{QOPEN}([^{QCLOSE}]*){QCLOSE}", lambda m: re.sub(r"\s", QSPACE, m.group(1)), text, flags=re.S)
    return out.replace(QOPEN, "").replace(QCLOSE, "")


def is_lost(path):
    """Путь от папки, которую разбор не видит (LOST): что там лежит, не прочесть."""
    return path == LOST or path.startswith(LOST + "/")


def exact(name):
    """`$NAME` и `${NAME}`, значение которых — само значение переменной. `${NAME[…]}` на скаляре — тоже оно
    (SE-202): bash читает скаляр как массив из одного элемента. Не они: `${NAME…}` с оператором (`${G%x}`,
    `${G:-x}`, `${G/x/y}`), индекс zsh (`$G[2,3]`) и модификатор zsh после двоеточия (`$G:l`, `$B:r`). Модификатор —
    любая буква: в zsh 5.9 `$B:main` — не он, но слово без подстановки остаётся `$B` — догадка или отказ, не проход."""
    return re.compile(rf"\$\{{{name}\}}|\$\{{{name}\[[^\]\n]*\]\}}|\${name}(?![\w\[]|:[A-Za-z&])")


def words(text):
    if not re.search(r"[\"'\\]", text):  # без кавычек и `\` shlex делит только по пробелам — и без него в разы быстрее
        return [w for w in re.split(r"[ \t\r\n]+", text) if w]
    try:
        return shlex.split(text)
    except ValueError:
        return text.split()


def add(env, name, values):
    """Значения копятся (см. описание модуля); первые MAX_VARIANTS + 1 — сверх них expand_vars отмечает переполнение.
    Последнее значение сохраняется: срез не должен терять решающий вариант (SE-180)."""
    vals = list(dict.fromkeys(env.get(name, []) + values))
    env[name] = vals[:MAX_SCAN] + [vals[-1]] if len(vals) > MAX_SCAN + 1 else vals[:MAX_SCAN + 1]


def unknown(env, names):
    """К значениям известных переменных — «неизвестно»; $PWD и $OLDPWD ведёт разбор папок (dir_vars). Массив с
    неизвестным значением (SE-202) — как неизвестная переменная: ссылки на него не подставляются."""
    if "*" in env.get(BLIND, ()):  # всё неизвестно (`eval`, `source`, вычисленное имя) — и массивы
        env.pop(ARR, None)
    for n in [n for n in names if n not in ("PWD", "OLDPWD")]:
        if env.get(ARR) and n in env[ARR]:
            del env[ARR][n]
            env[BLIND] = list(dict.fromkeys(env.get(BLIND, []) + [n]))
        if n in env and re.fullmatch(r"[^\W\d]\w*", n):
            add(env, n, ["${" + n + "}"])  # в скобках: `${G}y` — не имя `Gy` (Claude-линза #480 B2)


def array_options(env, name):
    """Варианты элементов массива name: [(a, b, …), …]; [] — массива не знаем (SE-202)."""
    return (env.get(ARR) or {}).get(name, [])


def set_array_any(env, name, vals):
    """`A[$i]=…` — индекс не виден (SE-202): значение могло лечь в любой элемент массива; имя — невидимо."""
    arr = env.setdefault(ARR, {})
    old = arr.get(name) or [()]
    out = []
    for o in old:
        for i in range(max(len(o), 1)):
            for v in (e[0] if e else "" for e in vals):
                oo = list(o) + [""] * max(0, i + 1 - len(o))
                oo[i] = v
                out.append(tuple(oo))
    arr[name] = list(dict.fromkeys(out))[:MAX_SCAN]
    env[BLIND] = list(dict.fromkeys(env.get(BLIND, []) + [name]))


def literal_words(text, env):
    """Слова литерала массива `a b c` (после подстановки известных переменных) — варианты элементов (SE-202)."""
    out = [[]]
    for part in words(text):
        alts = [[w.replace(QSPACE, " ") for w in words(o)] for o in substitute(part, env)] or [[clean(part)]]
        out = [e + a for e in out for a in alts][:MAX_VARIANTS]
    return out or [()]


def set_array(env, name, elems, index=None, append=False):
    """Записать элементы `A=(…)`, `A+=(…)`, `A[i]=…` (SE-202): elems — варианты элементов (список списков слов),
    index — номер элемента (None — весь массив)."""
    arr = env.setdefault(ARR, {})
    old = arr.get(name) or [()]

    def put(o, val):
        o = list(o)
        k = index if index >= 0 else len(o) + index  # отрицательный индекс — с конца
        if k < 0:
            return tuple(o)
        o += [""] * max(0, k + 1 - len(o))
        o[k] = val
        return tuple(o)

    if index is not None:
        arr[name] = [put(o, e[0] if e else "") for o in old for e in elems]
    elif append:
        arr[name] = [tuple(o) + tuple(e) for o in old for e in elems]
    else:
        arr[name] = [tuple(e) for e in elems]
    arr[name] = list(dict.fromkeys(arr[name]))[:MAX_SCAN]  # потолок вариантов, как у add (SE-202)


def mentioned(names, argv, rest):
    """Имена из names, которые команда может поменять: имя словом (`read G`, `printf -vG`, `unset G`, `let G+=1`) или
    `${G:=…}`. Имя, которого нет в тексте команды, не проверяется: регэкспы на каждое имя — главный расход разбора."""
    clean = [re.sub(r"[\"'\\]", "", t) for t in rest]
    blob = "\0".join(argv + clean)
    out = []
    for n in (n for n in names if n in blob):
        e = re.escape(n)
        if any(re.search(rf"\$\{{{e}(\[[^]]*\])?:{{0,2}}=", t) for t in argv) or any(
                re.fullmatch(rf"(-[A-Za-z]+)?{e}(\[.*\])?(\+?=.*)?", t, re.S) for t in clean):
            out.append(n)
    return out


def computed(rest):
    """Команда задаёт переменную с вычисленным именем: `read $n`, `unset $(…)`, `printf -v "$n"` (у printf и print
    zsh имя — только значение -v)."""
    if rest[:1] in (["printf"], ["print"]):
        names = [x[2:] or y for x, y in zip(rest, rest[1:] + [""]) if x.startswith("-v")]
    else:
        names = rest[1:] if rest[:1] and rest[0] in SETTERS else []
    return any(re.match(rf"(-[A-Za-z]*)?(\$|{SUBST})", x) for x in names)


def declared(a, env):
    """export/local/declare/readonly/typeset: `NAME=…` — значение; опции, которые его меняют (`-l`, `-i`, `-a`), `+=`
    и индекс — «неизвестно» этим именам; ссылка `-n` и вычисленное имя (`export $n=…`) — всем."""
    opts = "".join(t for t in a[1:] if t[:1] in "-+")
    names = [t for t in a[1:] if t[:1] not in "-+"]
    if "n" in opts or any(re.search(rf"\$|{SUBST}", t.split("=", 1)[0]) for t in names):
        env[BLIND] = ["*"]  # `export $(cat .env)`
        return unknown(env, list(env))
    plain = not re.search(r"[^-+xrg]", opts)
    arrays = not re.search(r"[^-+xrga]", opts)  # `-a`: массив (SE-202)
    for t in names:
        m = ASSIGN.fullmatch(t)
        val = m.group(4) if m else ""
        if m and arrays and not (m.group(2) or m.group(3)) and val.startswith("(") and val.endswith(")"):
            set_array(env, m.group(1), literal_words(val[1:-1], env))
        elif m and plain and not (m.group(2) or m.group(3)):
            add(env, m.group(1), [clean(v) for v in substitute(val, env)])
        elif m or not plain:
            unknown(env, [m.group(1) if m else t])
        elif t in IMPLIED_NAMES and not env.get(t):  # `export MAKEFLAGS` без значения (SE-136)
            env[BLIND] = list(dict.fromkeys(env.get(BLIND, []) + [t]))


def note_vars(argv, env):
    """Значения после команды argv: `NAME=…` в начале команды, после export/local/… (declared), `for NAME in …`;
    «неизвестно» — переменным, которые команда может поменять иначе (mentioned), а всем — после `eval`, `source`,
    вычисленного имени (`read $n`, `${(P)n::=…}`)."""
    note_ifs(argv, env)
    a = [t for t in argv if t not in SHELL_WORDS] if argv[:1] and argv[0] in SHELL_WORDS else argv
    if any(re.search(r"\$\{[#!][^}]*=", t) for t in argv):  # `${(P)n::=…}` (tokenize: `${(` → `${#`), `${!n=…}`
        return unknown(env, list(env))
    if a[:1] and a[0] in DECLARE:
        unknown(env, mentioned(list(env), argv, []))  # `export X=${G:=gh}`
        return declared(a, env)
    k, ifs_values = 0, []
    for t in a:  # значение раскрывается при присваивании: `A=$PWD; cd x; cd $A` — прежняя папка
        m = ASSIGN.fullmatch(t)
        if not m:
            break
        k += 1
        name, idx, plus, val = m.group(1), m.group(2), m.group(3), m.group(4)
        if idx and re.fullmatch(r"-?\d+", idx[1:-1].strip()) and not plus:  # `A[1]=pr`, `A[-1]=x` (SE-202)
            set_array(env, name, [[clean(v)] for v in substitute(val, env)], index=int(idx[1:-1]))
        elif idx is not None:  # индекс не виден (`A[$i]=…`): значение могло лечь в любой элемент (SE-202)
            set_array_any(env, name, [[clean(v)] for v in substitute(val, env)])
        elif val.startswith("(") and val.endswith(")"):  # `A=(gh pr merge 1)`, `A+=(pr)` (SE-202)
            set_array(env, name, literal_words(val[1:-1], env), append=bool(plus))
        elif plus:
            unknown(env, [name])
        else:
            if env.get(ARR):
                env[ARR].pop(name, None)  # скаляр поверх массива — массив больше не известен
            vals = [clean(v) for v in substitute(val, env)]
            if name == "IFS":
                ifs_values = vals  # SE-203: `IFS=… read` — префикс к команде, на следующие команды не переносится
                continue
            add(env, name, vals)
        if idx is not None and name in IMPLIED_NAMES:  # zsh `MAKEFLAGS[6,-1]=…` меняет часть скаляра (SE-142)
            env[BLIND] = list(dict.fromkeys(env.get(BLIND, []) + [name]))
    if ifs_values and k == len(a):  # присваивание само по себе (`IFS=,; C=…`) — прежний IFS для следующих команд
        add(env, "IFS", ifs_values)
    if a[:1] == ["for"] and len(a) > 2 and a[2] == "in":
        return add(env, a[1], [clean(v) for x in a[3:] for v in substitute(x, env)] or [""])
    rest = list(itertools.dropwhile(lambda t: t in ("command", "builtin", "noglob", "exec", "time"), a[k:]))
    if rest[:1] and rest[0] in DECLARE:  # `command export MAKEFLAGS` — обёртка снята (SE-136)
        unknown(env, mentioned(list(env), argv, []))
        return declared(rest, env)
    if rest[:1] and rest[0] in RUN_TEXT or computed(rest):
        env[BLIND] = ["*"]
        return unknown(env, list(env))
    if rest[:1] and rest[0] in READERS:  # `read G S < f`: значения этих имён не видны
        skip = False
        for t in rest[1:]:
            if skip:
                skip = False
                continue
            if t == "--":
                continue
            if t.startswith("-"):
                skip = t in READ_VALUE.get(rest[0], ())
                continue
            if re.fullmatch(r"[^\W\d]\w*", t):
                env[BLIND] = list(dict.fromkeys(env.get(BLIND, []) + [t]))
            elif "$" in t or SUBST in t:  # `read MAKEFLAGS$X` — имя не видно (SE-136)
                env[BLIND] = ["*"]
    if rest[:1] in (["printf"], ["print"]):  # `printf -v NAME …`: имя получает значение формата (SE-186)
        k, name = 1, None
        while k < len(rest) and rest[k].startswith("-") and rest[k] != "-":
            x = rest[k]
            if x == "--":
                k += 1
                break
            if x.startswith("-v"):
                name = x[2:] or (rest[k + 1] if k + 1 < len(rest) else "")
                k += 1 if len(x) > 2 else 2
                continue
            k += 1
        if name:
            val = printf_value(rest[k:], env) if re.fullmatch(r"[^\W\d]\w*", name) else None
            if val is not None:
                add(env, name, [val])
                env[BLIND] = list(dict.fromkeys(env.get(BLIND, []) + [name]))  # имя невидимо, как у `read` (SE-186)
            elif re.fullmatch(r"[^\W\d]\w*", name):
                env[BLIND] = list(dict.fromkeys(env.get(BLIND, []) + [name]))
                unknown(env, [name])
            else:
                env[BLIND] = ["*"]
    hidden = [n for n in dict.fromkeys(m for t in argv for m in EXPAND_SET.findall(t)) if n in IMPLIED_NAMES]
    if hidden:  # `${MAKEFLAGS:=-Iinc}` задаёт значение IMPLIED_VAR без слова присваивания (SE-142)
        env[BLIND] = list(dict.fromkeys(env.get(BLIND, []) + hidden))
    unknown(env, mentioned(list(env), argv, rest))


def printf_value(args, env):
    """Значение `printf -v ИМЯ ФОРМАТ ЗНАЧЕНИЯ…` (SE-186): `%s` — значение, `%b` — с escape-последовательностями, `%%` — `%`;
    формат повторяется, пока есть значения, как у встроенной printf. None — не видно: другой спецификатор, подстановка,
    несколько вариантов формы или значения."""
    alts = [[clean(t) for t in substitute(a, env)] for a in args]
    if not args or any(len(xs) != 1 or "$" in xs[0] or SUBST in xs[0] for xs in alts):
        return None
    from merge_guard_shell import _ansi_decode  # shell импортирует этот модуль

    fmt, rest, out = _ansi_decode(alts[0][0]), [xs[0] for xs in alts[1:]], []
    while True:
        i = used = 0
        while i < len(fmt):
            if fmt[i] != "%":
                out.append(fmt[i])
                i += 1
            elif fmt.startswith("%%", i):
                out.append("%")
                i += 2
            elif fmt[i:i + 2] in ("%s", "%b"):
                value = rest.pop(0) if rest else ""
                out.append(_ansi_decode(value) if fmt[i + 1] == "b" else value)
                used, i = used + 1, i + 2
            else:
                return None
        if not rest or not used:
            break
    return "".join(out)


def dir_vars(env, cwd, old=None):
    """$PWD, $OLDPWD и $HOME — их значения известны без выполнения (в кавычках shlex: expand_vars делит подставленное
    на слова). Прежняя папка неизвестна — $OLDPWD остаётся словом, и `cd $OLDPWD` уходит в LOST. Папка, которую bash
    подставит не так, как видит разбор (SE-173, SE-175), — см. _dir_var. $MGPWDP — физический путь для `$(pwd -P)`
    (SE-183): realpath папки shell, а от папки, которую разбор не видит, — LOST."""
    if "HOME" not in env:
        _dir_var(env, "HOME", os.path.expanduser("~"))
    for name, value in (("PWD", cwd), ("OLDPWD", old)):
        env.pop(name, None)
        if value is not None:
            _dir_var(env, name, value)
    env.pop(PWD_PHYS, None)
    _dir_var(env, PWD_PHYS, LOST if is_lost(cwd) else os.path.realpath(cwd))
    return env


def _dir_var(env, name, value):
    """В кавычках — точное значение: скрипт `"$PWD/m.sh"`, цель `"$PWD/../x"`. Если bash подставит не то, что видит
    разбор, — ещё вариант «неизвестно» (`${ИМЯ}`: `${PWD}x` — не имя `PWDx`, #480 B2), и имя невидимо (BLIND):
    пробельный символ (без кавычек bash делит значение на слова, #458 B2), маска (`cd g*` — папку выберет shell) и LOST
    (SE-175)."""
    env[name] = [shlex.quote(value)]
    if re.search(r"\s", value) or GLOB.search(value) or is_lost(value):
        env[name].append("${" + name + "}")
        env[BLIND] = list(dict.fromkeys(env.get(BLIND, []) + [name]))


def _array_text(text, name, options):
    """Тексты слова text после подстановки массива name — по варианту на массив (не на вхождение в слове): `${A[@]}` и
    `${A[*]}` — все элементы словами, `${A[@]:N}` — срез от N, `${A[i]}` — элемент i (отрицательный — с конца),
    `${A[$j]}` с невидимым индексом — любой элемент, `$A` и `${A}` — элемент 0 (SE-202). `${A[*]}` в двойных кавычках
    (`QOPEN…QCLOSE`) склеивается в одно слово, у `@` — слова."""
    n = re.escape(name)
    pat = re.compile(rf"{re.escape(QOPEN)}?\$\{{{n}(?:\[([^\]\n]*)\])?(?::(-?\d+))?(?::\d+)?\}}{re.escape(QCLOSE)}?"
                     rf"|\${n}(?![\w\[])")

    def reps(m, opt):
        idx, start = m.group(1), m.group(2)
        if idx is not None and not re.fullmatch(r"-?\d+", idx.strip()) and idx not in ("@", "*"):
            return [clean(e) for e in opt] or [""]  # индекс не виден: любой элемент
        if idx not in ("@", "*"):
            k = int(idx) if idx is not None else 0
            k = k if k >= 0 else len(opt) + k
            return [clean(opt[k]) if 0 <= k < len(opt) else ""]
        elems = list(opt)[int(start):] if start else list(opt)
        if idx == "*" and m.group(0).startswith(QOPEN):
            return [QSPACE.join(clean(w) for w in elems)]
        return [" ".join(clean(w) for w in elems)]

    def go(s, opt):
        m = pat.search(s)
        if not m:
            return [s]
        tail = s[m.end():]
        return [s[:m.start()] + r + t for r in reps(m, opt) for t in go(tail, opt)][:MAX_SCAN]

    return [t for opt in options or [()] for t in go(text, opt)][:MAX_SCAN]


PARAM = re.compile(r"\$\{([^\W\d]\w*)(:?[-=+])([^{}]*)\}")  # `${VAR:-default}`, `${VAR:=default}`, `${VAR:+alt}`


def _param_values(m, env, depth):
    """Варианты значения `${NAME<op>word}` (IDEA-45): известные значения NAME, слово по умолчанию или пусто.

    `:-`/`-`/`:=`/`=` — значение NAME (для `:-`/`:=` пустое — как не заданное), иначе `word`; имя неизвестно — ещё
    само выражение: его значение может прийти из окружения, и цель push остаётся невидимой. `:+`/`+` — `word`, если
    NAME задан и (для `:+`) не пуст; имя неизвестно — `word` и пусто, и само выражение. Массивы раскрывает
    _array_text ниже — здесь их не трогаем."""
    name, op, word = m.group(1), m.group(2), m.group(3)
    if name in (env.get(ARR) or {}):
        return None
    blind = name in env.get(BLIND, ()) or "*" in env.get(BLIND, ())
    known = None if blind else env.get(name)
    colon, kind = op.startswith(":"), op[-1]
    word_alts = substitute(word, env, depth + 1) if word else [""]
    if known is None:  # имя не видно: значение из окружения или слово по умолчанию
        alts = word_alts + [m.group(0)] if kind in "-=" else word_alts + ["", m.group(0)]
    elif kind in "-=":
        alts = [w for v in known for w in ([w for w in word_alts] if colon and v == "" else [v])]
    else:
        alts = [w for v in known for w in ([w for w in word_alts] if (not colon or v != "") else [""])]
    return list(dict.fromkeys(alts))[:MAX_SCAN]


def _expand_params(text, env, depth=0):
    """Тексты слова после раскрытия вложенных `${…<op>…}` (самые внутренние — PARAM без `{}` в слове)."""
    if depth > 6 or "${" not in text:
        return [text]
    m = PARAM.search(text)
    if not m:
        return [text]
    head, tail = text[:m.start()], text[m.end():]
    alts = _param_values(m, env, depth)
    if alts is None:
        return [text[:m.end()] + t for t in _expand_params(tail, env, depth)]
    out = []
    for a in alts:
        for rest in _expand_params(tail, env, depth):
            out.append(head + a + rest)
            if len(out) >= MAX_SCAN:
                return out
    return out


def substitute(t, env, _depth=0):
    """Тексты слова t после подстановки известных переменных — по варианту на каждое сочетание значений; ссылки на
    массивы (`${A[@]}`, `${A[*]}`, `${A[0]}`, `$A`) — по элементам (SE-202); `${VAR:-default}` и родственные формы —
    значением VAR или словом по умолчанию (IDEA-45)."""
    texts = _expand_params(t, env, _depth)
    arrs = env.get(ARR) or {}
    out = []
    for text in texts:
        names = list(dict.fromkeys(VAR.findall(text)))
        variants = [text]
        for name in names:  # сначала простые значения: `${A[$i]}` с известным i раскрывается до массива (SE-202)
            if name in env and name not in arrs:
                pat = exact(re.escape(name))
                variants = [pat.sub(lambda _, v=v: v, o) for o in variants for v in env[name]][:MAX_SCAN * 4]
        for name in names:
            if name in arrs:
                variants = [x for o in variants for x in _array_text(o, name, arrs[name])][:MAX_SCAN]  # потолок (SE-202)
            if name in env:
                pat = exact(re.escape(name))
                variants = [pat.sub(lambda _, v=v: v, o) for o in variants for v in env[name]]
        out.extend(variants)
    return [_protect(o) for o in out]


ANY_SEP = r"[\W_]+"  # IFS неизвестен: делим по любому знаку не буквы и не цифры
# IFS неизвестен и может быть буквой (`IFS=$'x'`, `IFS=$SEP`): слова защищённой команды остаются целыми, только если
# в IFS нет ни одной их буквы. Значит, деление по всем знакам вне их алфавита даёт эти слова — надмножество (#525 B2)
GUARDED_WORDS = ("gh pr merge", "gh workflow run", "gh run rerun", "git push")
ALPHABET_SEPS = [rf"[^{re.escape(''.join(sorted(set(w) - {' '})))}]+" for w in GUARDED_WORDS]
UNKNOWN = "unknown"
IFS_TEXT = re.compile(r"\bIFS\b")
IFS_PLAIN = re.compile(r"IFS=.*", re.S)


def ifs_split(env):
    """AUTO-178: `IFS=,; C=gh,pr,merge; $C 1` — bash делит подставленное по символам IFS, а не по пробелам. Регэксп
    разделителя, UNKNOWN или None (IFS в команде не задан или пуст: `IFS= read`). Неизвестен IFS со значением с `$`
    или `\\`, изменённый невидимо (`IFS+=`, `read IFS`, `printf -v IFS`) или после `eval`/`source` (#525 B1)."""
    if {"IFS", "*"} & set(env.get(BLIND, [])):
        return UNKNOWN
    chars = set()
    for v in env.get("IFS", []):
        if "$" in v or "\\" in v:
            return UNKNOWN
        chars |= set(v)  # кавычки — тоже: bash делит и по `'` в IFS (#525 B5)
    return "[" + re.escape("".join(sorted(chars))) + r"\s]+" if chars else None


def ifs_words(text, sep):
    """Варианты слов text после деления по IFS (sep — из ifs_split); пустые части bash отбрасывает. UNKNOWN — по
    любому знаку не буквы и не цифры и по знакам вне алфавита каждой защищённой команды (GUARDED_WORDS). Догадка
    верна только для слов команды, её аргументы (цель push: `originxmain` → `igi`, `i`; `board-agents` → `board`,
    `agents`) она портит — поэтому в конце варианта-догадки слово `${IFS}`: цель неизвестна (#525 B3). Только если
    догадка поделила текст не так, как пробелы: иначе аргументы целы (`IFS=$'\\t' read …; "$G" status`, #525 B4)."""
    raw, text = text, re.sub(r"[\"']", "", text)
    if sep != UNKNOWN:
        return [list(p) for p in dict.fromkeys(tuple(_split(t, sep)) for t in (text, raw))]
    plain, out = words(text), []
    for s in [ANY_SEP] + ALPHABET_SEPS:
        for part in map(list, dict.fromkeys(tuple(_split(t, s)) for t in (text, raw))):
            out.append(part if part == plain else part + ["${IFS}"])
    return out


def _split(text, sep):
    """Части text по sep, без кавычек и пустых. Деление и до удаления кавычек — ещё вариант: кавычка в IFS делит
    подставленное (#525 B5), лишний вариант даёт только надмножество."""
    return [w for w in (re.sub(r"[\"']", "", p) for p in re.split(sep, text, flags=re.I)) if w]


def note_ifs(argv, env):
    """IFS, который команда меняет не простым присваиванием (`IFS+=,`, `read IFS`, `printf -v IFS`, `unset IFS`), —
    неизвестен: `unknown` его не отмечает, если IFS не было в env (#525 B1). Чтение `$IFS` — тоже: лишний вариант."""
    if any(IFS_TEXT.search(t) for t in argv) and not any(IFS_PLAIN.fullmatch(t) for t in argv):
        add(env, "IFS", ["${IFS}"])


HINT = re.compile(r"gh|git|push|merge|run|dispatch|workflow|claude|lineage|sessions|snapshots|session-env|"
                  r"zsh|bash|profile|gitconfig|config|hooks|rules|settings", re.I)
SEARCH_MAX = 4096  # потолок перебора при переполнении вариантов (SE-201)


def overflow_variants(cols):
    """Варианты, отброшенные переполнением (SE-201): все сочетания слов, в которых есть слово-признак защищённого
    действия (FALLBACK хука); колонка без такого слова — первое слово, её остальные слова лишь аргументы. Больше
    SEARCH_MAX сочетаний — пусто: перебор не затевать."""
    hint = [[o for o in col if HINT.search(" ".join(o))] or col[:1] for col in cols]
    total = 1
    for h in hint:
        total *= len(h)
    if total > SEARCH_MAX:
        return []
    return [sum(combo, []) for combo in itertools.product(*hint)]


def expand_vars(argv, env):
    """Варианты argv после подстановки известных переменных (цикл даёт по варианту на значение) и признак, что
    вариантов больше 16 и часть отброшена. Подставленное делится на слова, как без кавычек: `C="gh pr merge"; $C 1`;
    если команда задала IFS — ещё вариант с делением по его символам (AUTO-178). Переполнение не теряет вариант с
    признаком защищённого действия — его даёт overflow_variants (SE-201)."""
    out, overflow, cols = [[]], False, []
    sep = ifs_split(env)
    for i, t in enumerate(argv):
        texts = substitute(t, env)
        if texts != [t] and ASSIGN.fullmatch(t):  # значение присваивания shell на слова не делит (SE-143)
            opts = [[clean(o)] for o in texts]
        else:
            opts = [[w.replace(QSPACE, " ") for w in words(o)] for o in texts] if texts != [t] else [
                [clean(t)]]
        if sep and texts != [t] and VAR.search(QUOTED_REF.sub("", t)):  # SE-203: в кавычках bash не делит
            for w in (w for o in texts for w in ifs_words(o, sep)):
                if w and w not in opts:
                    opts.append(w)
        if i and texts != [t] and CODE.search(t):  # `bash -c 'cd "a b"; $PWD/x'`: в кавычках `$PWD` раскроет вложенный
            opts = [[clean(t)]] + opts  # shell уже после своего cd — и слово как есть, первым: переполнение его не отбросит (SE-175)
        cols.append(opts)
        out = [x + o for x in out for o in opts]
        if len(out) > MAX_VARIANTS:
            overflow, out = True, out[:MAX_SCAN]
    if overflow:
        out += [v for v in overflow_variants(cols) if v not in out][:MAX_SCAN]
    return out, overflow


GUESSED = {"git", "gh", "curl", "wget", "http", "xh"}  # имена догадки: `$D/GIT` на macOS — тот же git (регистр)


# Имена, которые оболочка пишет без присваивания в команде (read без имени, mapfile, getopts, $_, zsh $argv/$match):
# BLIND их не видит — значение невидимо (Claude-линза #458 B1')
SHELL_SET = {"_", "REPLY", "reply", "MAPFILE", "OPTARG", "argv", "BASH_REMATCH", "match", "MATCH"}


def visible_name(exe, hidden):
    """SE-78: `"$D/swiftc"` — путь из переменной, но последняя часть буквальная и не git/gh/curl: догадки «это git»
    нет. Догадка остаётся, если имя не видно (`$X`, `$D/$(…)`, `$D/g*`) или значение невидимо (hidden)."""
    base = exe.rpartition("/")[2] if "/" in exe else ""
    # `${=D}`, `${(z)D}`, `$@`, `$1`, `${a[@]}` делятся на слова, а VAR их имён не видит — значение невидимо
    if re.search(r"\$(?![A-Za-z_]|\{[A-Za-z_])|\[[@*]\]", exe) or set(VAR.findall(exe)) & SHELL_SET:
        return False
    return bool(not hidden and re.fullmatch(r"[\w.+-]+", base) and SUBST not in base and base.lower() not in GUESSED)
