"""
Грубый признак защищённого действия (FALLBACK) одним проходом (SE-170): в шаблоне `\bgit\b[^\n;|&]*\bpush\b`
каждый `git` в строке шёл до её конца — на 100 КБ повторов `git ` это 8 с у предела таймаута хука (10 с), а таймаут
PreToolUse-хука в харнессе — пропуск вызова. Тот же признак без возврата назад: `git` и позже `push` в одной
простой команде (между ними нет `\n`, `;`, `|`, `&`).

Решений о командах не принимает. Отдельный модуль — чтобы хук оставался в пределе 500 строк (01-base).
"""
import re

SEGMENT = re.compile(r"[^\n;|&]+")
GIT = re.compile(r"\bgit\b", re.I)
PUSH = re.compile(r"\bpush\b", re.I)


def git_push(text):
    """Есть `git` и позже `push` в одной простой команде — одно чтение текста, без возврата назад."""
    for seg in SEGMENT.finditer(text):
        body = seg.group(0)
        m = GIT.search(body)
        if m and PUSH.search(body, m.end()):
            return True
    return False


class Coarse:
    """FALLBACK хука и входа: обычный шаблон (без ветки `git … push`) плюс её линейный поиск.
    search — совпадение шаблона, True или None (потребителям нужна только истинность)."""
    def __init__(self, pattern):
        self.pattern = pattern if isinstance(pattern, re.Pattern) else re.compile(pattern, re.I)

    def search(self, text):
        found = self.pattern.search(text)
        if found is not None:
            return found
        return True if git_push(text) else None
