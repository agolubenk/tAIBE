"""Класс задачи и её признаки — по тексту карточки, до начала работы (SE-244). Без модели и без сети.

Смотрит только на то, что известно до старта: заголовок, описание, приоритет. Размер PR, расход и ревью сюда не
входят: на эталонном наборе они дали бы подсказку из будущего.
"""
import re

RISK = re.compile(
    r'миграц|migration|auth|парол|password|passkey|сесси[яию] пользовател|токен|token|секрет|secret|redact|csrf|'
    r'инъекц|injection|доступ|permission|шифр|encrypt|деплой|deploy|\bprod\b|\bпрод\b', re.I)
DEPS = re.compile(r'GHSA-|CVE-|advisor|уязвимост[ьи] в зависимост|bump|\d+\.\d+(\.\d+)?\s*(→|->)\s*\d+\.\d+', re.I)
DOCS = re.compile(r'^(docs|документ)|строк[аи] закрытия|README|переписать (гайд|спек|документ)', re.I)
TEST = re.compile(r'^(test|тест)|флак|flaky|фазз|нестабильн\w* тест|тест\w* (падает|краснеет|зависает)', re.I)
FIX = re.compile(r'^\[?(fix|баг|ошибк)|не работает|не открывается|падает|теряет|неверн|ошибочн|вместо|регресс|молч|'
                 r'находк|\b[4-5]\d\d\b', re.I)
PATH = re.compile(r'(?:[\w.-]+/)+[\w.-]+\.(?:tsx?|m?js|py|sh|sql|json|ya?ml|md|css)\b')


def features(title, text, priority):
    body = f'{title}\n{text or ""}'
    return {'priority': priority or 'no-priority', 'text_len': len(text or ''), 'paths': len(set(PATH.findall(body))),
            'risk': bool(RISK.search(title or ''))}


def task_class(title, text=''):
    """Один класс. Порядок важен: зависимость и тест узнаются раньше риска — бамп пакета входа остаётся бампом."""
    title, text = title or '', text or ''
    if DEPS.search(title):
        return 'deps'
    if TEST.search(title):
        return 'test'
    if DOCS.search(title):
        return 'docs'
    if RISK.search(title):
        return 'risk'
    if FIX.search(title) or re.search(r'\bA\d \((low|medium|high)\)|воспроизв', text[:600], re.I):
        return 'fix'
    return 'feature'
