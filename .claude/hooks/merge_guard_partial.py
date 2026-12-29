"""
Разбор до ошибки для merge-guard (pre-tool-use-merge-guard.py, SE-76): bash и zsh выполняют команды скрипта до места,
где разбор упал, поэтому находки этой части нужны и тогда.

Решений не принимает. Отдельный модуль — чтобы merge_guard_shell.py и хук оставались в пределе 500 строк (01-base).
"""
import time
from functools import lru_cache

from merge_guard_crash import crash, crash_text
from merge_guard_identity import control_verdict, live_sessions, load_control
from merge_guard_shell import _lexer, split_ops

PARTIAL = "\0partial"  # находка-метка: текст разобран только до ошибки (tokens_before_error)
REVIEW_SECONDS = 8.0  # таймаут хука 10 с: дольше — находка, роли отказ, а не молчаливый пропуск (SE-170)


@lru_cache(maxsize=32)
def tokens_before_error(cmd):
    """(слова, разобран ли весь текст): слова до места, где разбор упал, — кавычка не закрылась, `\\` в конце текста.
    bash (файл, stdin, `-c`, eval, source) и zsh со скрипта выполняют команды до такой ошибки (SE-76); среди слов —
    и начало команды, на которой разбор упал (лишний отказ, не пропуск)."""
    out = []
    try:
        for token in _lexer(cmd):
            out.extend(split_ops(token))
    except ValueError:
        return out, False
    return out, True


def settle(found):
    """(находки без меток PARTIAL, была ли метка) — грубый признак по неразобранному тексту решает вызывающий."""
    rest = [f for f in found if f[0] != PARTIAL]
    return rest, len(rest) < len(found)


def settled(run, where=""):
    """settle(run()) и почему разобран не весь текст. run() упал — (crash(exc, where), True, имя исключения): как у
    неразобранного, решает грубый признак; сбой не по кавычкам — ещё и находка «сбой хука»: роли отказ (SE-152).
    Разбор дольше REVIEW_SECONDS — находка «срок разбора»: таймаут хука в харнессе — пропуск, поэтому отказ (SE-170)."""
    start = time.monotonic()
    try:
        out = settle(run())
    except Exception as exc:
        return crash(exc, where), True, exc.__class__.__name__
    if time.monotonic() - start > REVIEW_SECONDS:
        return out[0] + [(f"разбор дольше {REVIEW_SECONDS:.0f} с — разбейте вызов на простые команды", where)], True, "срок разбора"
    return (*out, "кавычки не сошлись")


def late_reason(started, data, get_sessions=live_sessions, get_control=load_control):
    """Решение целиком дольше REVIEW_SECONDS — отказ роли (SE-170): таймаут PreToolUse-хука в харнессе (10 с) —
    пропуск вызова, поэтому хук отказывает сам, пока не вышло время. None — не опоздали или это Контроль."""
    if time.monotonic() - started <= REVIEW_SECONDS:
        return None
    try:
        control, err = get_control()
        why = err or control_verdict(str((data or {}).get("session_id", "")), get_sessions(), control)
    except Exception as exc:  # noqa: BLE001 — проверка Контроля не удалась: личность не подтверждена
        why = f"проверка Контроля тоже упала ({crash_text(exc)})"
    if why is None:
        return None
    return (f"merge-guard: разбор дольше {REVIEW_SECONDS:.0f} с — только сессия «Контроля» (d-merge-guard-3010). "
            f"{why}. Разбейте вызов на простые команды.")
