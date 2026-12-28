"""
Папка shell для merge-guard (pre-tool-use-merge-guard.py): `cd`, `pushd`, `popd`, `dirs -c` по модели bash
(сверено с bash 3.2 и 5): стек ds, где ds[0] — текущая папка, и $OLDPWD. Цель, которую разбор не видит (`cd "$X"`
с неизвестной X, `cd $(…)`, `cd -` без известной прежней папки), — LOST: относительные пути от неё остаются
неизвестными, абсолютный `cd` возвращает к известной папке. Решений не принимает: что делать с LOST, решает хук.
"""
import glob
import os
import re

from merge_guard_vars import GLOB
from merge_guard_shell import ASSIGN, CURRENT, LOST, SHELL_WORDS, SUBST, is_lost, strip_prefix

DIR_CMDS = {"cd", "pushd", "popd", "dirs"}
NUM = re.compile(r"[+-]\d+")
SAME_SHELL = {"builtin", "time"}  # перед `cd` — встроенная `cd` этого shell и в bash, и в zsh
SPLIT_SHELL = {"command", "noglob", "nocorrect", "-", "repeat"}  # bash и zsh расходятся (сверено exec): папка неизвестна


def dir_words(prefix, v, exe):
    """Слова для dir_step: v — папку shell меняет встроенная `cd` (перед ней только присваивания, ключевые слова и точные
    `builtin`/`time`); [] — папка та же: внешняя обёртка (`env`, `nohup`, `sudo`…) или имя в другом регистре (`CD`,
    `Builtin cd`) запускают /usr/bin/cd в подпроцессе; None — неизвестна: `command cd` и `time -p cd` bash выполнит
    встроенной, zsh — нет, а `noglob`/`nocorrect`/`-`/`repeat` в bash — «command not found». prefix — слова, снятые
    strip_prefix (None — не срез argv: `env -S 'cd x'`). SE-90."""
    if v[0] not in DIR_CMDS or exe != v[0] or prefix is None:
        return []  # `/usr/bin/cd`, `=cd` — внешняя программа, папку shell не меняет (SE-157)
    for k, t in enumerate(prefix):
        if t in SPLIT_SHELL or t.startswith("-") and prefix[k - 1:k] == ["time"]:
            return None
        if not (t in SHELL_WORDS or ASSIGN.fullmatch(t) or t in SAME_SHELL):
            return []
    return v


def dir_steps(expanded, variants):
    """dir_words для каждого варианта команды: снятые strip_prefix слова решают, сменит ли `cd` папку shell. variants —
    пары (argv, имя как написано) для непустых срезов expanded, в том же порядке (classify_bash). SE-90."""
    cut = [(v, r) for v, r in ((v, strip_prefix(v)) for v in expanded) if r]
    prefixes = [v[:len(v) - len(r)] if v[len(v) - len(r):] == r else None for v, r in cut]
    return [dir_words(p, v, e) for p, (v, e) in zip(prefixes, variants)]


def new_state(cwd):
    return {"ds": [cwd], "old": None, "lost": False}


def copy_state(st):
    return {"ds": list(st["ds"]), "old": st["old"], "lost": st["lost"]}


def _target(x, base=None):
    if any(m in x for m in ("$", "`", SUBST, CURRENT)):
        return LOST
    if GLOB.search(x):
        if base is None or is_lost(base):
            return LOST
        it = glob.iglob(os.path.join(glob.escape(base), os.path.expanduser(x)))
        first = next(it, None)
        if first is None or next(it, None) is not None or not os.path.isdir(first):
            return os.path.expanduser(x)
        return os.path.relpath(first, base)
    return os.path.expanduser(x)


def _go(st, ds):
    """Перейти: новая папка — ds[0] от прежней (у `pushd -n` в стеке лежит слово как есть). Путь логический: `..`
    снимается словесно, ссылку не раскрывает (у bash это `cd -P`, SE-183); папка LOST (`cd "$X"`) остаётся LOST —
    normpath от `LOST/..` дал бы `/` (SE-181)."""
    prev = st["ds"][0]
    joined = os.path.join(prev, ds[0])
    ds[0] = joined if is_lost(joined) else os.path.normpath(joined)
    st["ds"], st["old"] = ds, prev


def _cd(st, args):
    mode = "L"  # `cd -P` и `-L`: решает последняя опция (SE-183)
    for x in args:
        if re.fullmatch(r"-[LPe@]+", x):
            for ch in x[1:]:
                if ch in "LP":
                    mode = ch
    args = [x for x in args if not re.fullmatch(r"-[LPe@]+", x)]
    args = args[1:] if args[:1] == ["--"] else args
    target = args[0] if args else "~"
    if target == "-":
        target = st["old"] or LOST
    prev = st["ds"][0]
    new = _target(target, prev)
    if mode == "P" and not is_lost(prev) and not is_lost(new):  # физический путь: ссылки раскрываются до `..`
        new = os.path.realpath(new if os.path.isabs(new) else os.path.join(os.path.realpath(prev), new))
    _go(st, [new] + st["ds"][1:])


def _index(n, size):
    k = int(n[1:]) if n[0] == "+" else size - 1 - int(n[1:])
    return k if 0 <= k < size else None


def _pushd(st, args):
    """`pushd D` — D наверх и туда; `-n D` — D вторым, без перехода; без папки — обмен двух верхних; `+N`/`-N` —
    поворот стека. Номер вне стека и обмен при одной папке — ошибка bash, папка прежняя."""
    no_cd = "-n" in args
    args = [x for x in args if x != "-n"]
    ds = st["ds"]
    if args and not NUM.fullmatch(args[0]):
        target = (st["old"] or LOST) if args[0] == "-" else _target(args[0], st["ds"][0])
        if no_cd:
            st["ds"] = ds[:1] + [target] + ds[1:]
        else:
            _go(st, [target] + ds)
    elif no_cd:
        st["lost"] = st["lost"] or bool(args)  # `pushd -n +N` — стек разбор дальше не ведёт
    elif st["lost"]:
        _go(st, [LOST])
    elif args:
        k = _index(args[0], len(ds))
        if k is not None:
            _go(st, ds[k:] + ds[:k])
    elif len(ds) >= 2:
        _go(st, [ds[1], ds[0]] + ds[2:])


def _popd(st, args):
    """`popd` — снять верхнюю и перейти в следующую; `-n` — снять вторую; `+N`/`-N` — снять N-ю (`+0` — как `popd`).
    Одна папка в стеке или номер вне стека — ошибка bash, папка прежняя."""
    no_cd = "-n" in args
    args = [x for x in args if x != "-n"]
    ds = st["ds"]
    if st["lost"] and not no_cd:
        _go(st, [LOST])
    elif no_cd and args:
        st["lost"] = True
    elif len(ds) >= 2:
        k = _index(args[0], len(ds)) if args and NUM.fullmatch(args[0]) else (1 if no_cd else 0)
        if k == 0:
            _go(st, ds[1:])
        elif k is not None:
            st["ds"] = ds[:k] + ds[k + 1:]


def _step(a, st):
    if a[0] == "cd":
        _cd(st, a[1:])
    elif a[0] == "pushd":
        _pushd(st, a[1:])
    elif a[0] == "popd":
        _popd(st, a[1:])
    elif a[0] == "dirs" and "-c" in a[1:]:
        st["ds"], st["lost"] = st["ds"][:1], False


def dir_step(variants, st, piped=False):
    """Применить `cd`/`pushd`/`popd`/`dirs` ко всем вариантам подстановки (argv); прочие команды папку не меняют.
    Варианты разошлись или команда — последняя стадия конвейера (`… | cd x`: zsh сменит папку, bash — нет) — папка
    неизвестна; вариант None — папка неизвестна сама (dir_words: `command cd`). Возвращает новую папку shell."""
    results = []
    for a in variants:
        s = copy_state(st) if a is not None else {"ds": [LOST], "old": None, "lost": True}
        if a and a[0] in DIR_CMDS:
            _step(a, s)
        results.append(s)
    if piped or any(r != results[0] for r in results[1:]):
        results = [{"ds": [LOST], "old": None, "lost": True}]
    st.update(results[0])
    return st["ds"][0]


# Папка самого скрипта: в тексте с диска shell подставит её на место этих форм.
SCRIPT_DIR = re.compile(r"""\$\(\s*dirname\s+(?:--\s+)?(?:"\$\{?(?:BASH_SOURCE(?:\[0\])?|0)\}?"|\$\{?(?:BASH_SOURCE(?:\[0\])?|0)\}?)\s*\)"""
                        r"""|\$\{(?:BASH_SOURCE(?:\[0\])?|0)%/\*\}""")
# `$(cd X && pwd)`: та же папка, что X от папки shell; X — слово без подстановок команд (`$VAR` можно).
CD_PWD = re.compile(r"""\$\(\s*cd\s+(?:-[LP]\s+)?(?:--\s+)?("(?:[^"$`]|\$(?!\())*"|'[^']*'|(?:[^\s;&|()$`'"]|\$(?!\())+)"""
                    r"""(?:\s+\d*>&?\s*[^\s$`;&|()<>'"]+)*\s*(?:&&|;)\s*pwd(?:\s+-[LP])?\s*\)""")
TOPLEVEL = re.compile(r"\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)")


def _toplevel(cwd):
    d = cwd
    while not os.path.exists(os.path.join(d, ".git")):
        if os.path.dirname(d) == d:
            return None
        d = os.path.dirname(d)
    return d


def resolve_dirs(cmd, script, cwd):
    """Подставить известные папки: `$(dirname "${BASH_SOURCE[0]}")`, `${0%/*}` — папка скрипта (script — путь скрипта
    с диска, иначе не подставляется), `$(git rev-parse --show-toplevel)` — корень репозитория папки cwd,
    `$(cd X && pwd)` — X от ${PWD} (X с `$VAR` в начале — как есть: значение переменной решит)."""
    if isinstance(script, str) and re.fullmatch(r"[\w./-]+", script):
        cmd = SCRIPT_DIR.sub(lambda _: os.path.dirname(script), cmd)
    top = None if is_lost(cwd) else _toplevel(cwd)
    cmd = TOPLEVEL.sub(lambda _: top, cmd) if top and re.fullmatch(r"[\w./-]+", top) else cmd

    def cd_pwd(m):
        x = m.group(1)
        x = x[1:-1] if x[:1] in "\"'" else x
        return os.path.normpath(x) if x.startswith("/") else x if x.startswith("$") else "${PWD}/" + x

    return CD_PWD.sub(cd_pwd, cmd)

