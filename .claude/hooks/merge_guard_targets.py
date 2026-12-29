"""Expand write-target masks before checking protected paths."""
import re
from functools import lru_cache

from merge_guard_expand import BRACE, NAMES_MAX, SEQ, brace_words
from merge_guard_home import HOME_WRITE
from merge_guard_files import BRACE_CCL, EMULATE, GLOB, SHELL_OPTS, Unread, _budget, _paths
from merge_guard_vars import clean, substitute
from merge_guard_shellopts import active as shell_opts_active


def _raw_words(text):
    words, value, active, quote, escaped = [], [], [], None, False
    for char in text:
        if escaped:
            if char != "\n":
                value.append(char)
                active.append(False)
            escaped = False
        elif quote:
            if char == quote:
                quote = None
            else:
                value.append(char)
                active.append(False)
        elif char == "\\":
            escaped = True
        elif char in ("'", '"'):
            quote = char
        elif char.isspace() or char in ";&|()<>":
            if value:
                words.append(("".join(value), active))
                value, active = [], []
        else:
            value.append(char)
            active.append(char in "*?[]{}")
    if escaped:
        value.append("\\")
        active.append(False)
    if value:
        words.append(("".join(value), active))
    return words


def _is_active_pattern(target, value, active):
    if any(enabled and char in "*?[]" for char, enabled in zip(value, active)):
        return True
    return bool(BRACE.search(target) or SEQ.search(target) or BRACE_CCL.search(target)) and any(
        enabled and char in "{}" for char, enabled in zip(value, active))


def _active_masks(targets, raw_text):
    if not any(char in "*?[]{}" for target in targets for char in target):
        return [False] * len(targets)
    words, result = _raw_words(raw_text), []
    for target in reversed(targets):
        if not any(char in "*?[]{}" for char in target):
            result.append(False)
            continue
        matches = [(value, active) for value, active in words if value == target]
        if not matches:
            result.append(True)
            continue
        result.append(any(_is_active_pattern(target, value, active) for value, active in matches))
    return list(reversed(result))


@lru_cache(maxsize=8)
def _shell_option_text(shell_text):
    """SHELL_OPTS / EMULATE в тексте команды: текст один на все команды разбора — считаем раз (SE-170)."""
    unquoted = re.sub(r"['\"\\]", "", shell_text.casefold())
    return bool(SHELL_OPTS.search(re.sub(r"[_-]", "", unquoted)) or EMULATE.search(unquoted))


SIGN = re.compile(r"\.claude/(rules|hooks|settings|merge-guard)|eval/tools/lineage|/git/config", re.I)


def _sign(target):
    """Признак защищённого пути в цели с неизвестной переменной: .claude/…, lineage, файл запуска shell (HOME_WRITE)."""
    return bool(SIGN.search(target) or HOME_WRITE.search(target))


def write_target_findings(targets, cwd, roots, protected, shell_text="", raw_text="", env=None):
    """Return protected write targets, including paths selected by shell globs; env — известные значения shell
    (`.git` из `d=.git; echo x > $d/config`, SE-141)."""
    targets = [clean(x) for t in targets if t and not t.startswith("-") for x in (substitute(t, env) if env else [t])]
    if not targets:
        return []

    active_masks = _active_masks(targets, raw_text or shell_text)
    try:
        if (_shell_option_text(shell_text) or shell_opts_active()) and any(active_masks):
            raise Unread("опция оболочки меняет, что находит маска")

        found = []
        for target, active in zip(targets, active_masks):
            if "$" in target and _sign(target):  # неизвестная переменная в цели с признаком защищённого пути (SE-158)
                raise Unread("неизвестная переменная в цели записи")
            if active and BRACE_CCL.search(target):
                raise Unread("скобки `{…}` без `,` и `..` — с `braceccl` это буквы")
            expanded = brace_words(target) if active and (BRACE.search(target) or SEQ.search(target)) else [target]
            if len(expanded) > NAMES_MAX:
                raise Unread("скобки раскрываются шире предела")
            for word in expanded:
                paths = _paths(cwd, word) if active and GLOB.search(word) else [word]
                for candidate in dict.fromkeys(paths):
                    if active:
                        _budget()
                    if path := protected(candidate, cwd, roots):
                        found.append(("file", path))
                        return found
        return found
    except Unread as error:
        detail = " ".join(targets)[:80]
        return [("file", f"{detail} (цель записи: {error} — назовите пути словами, SE-196)")]
