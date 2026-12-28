"""Прайс API Claude — один на весь eval (GL-1, план замера 14.11): смена прайса — одна правка здесь.

$ за 1M токенов: (вход, выход, чтение кэша) по прайсу Anthropic (platform.claude.com/docs/en/about-claude/pricing,
сверено 28.12.2026; кэш Opus 5.6/5.5 — $0,20, Sonnet 5.6/5.5 — $0,10, 0,05x входа). Запись кэша — от цены входа:
на 5 мин × 1,25, на 1 ч × 2. Модель ищется по самому длинному ключу, который входит в её имя (`opus-5-6` раньше
`opus-5`), порядок словаря не важен. Неизвестная модель — по `opus-5-5` с предупреждением в stderr (один раз на имя).
Прайс один на все даты: история пересчитывается по текущим ценам, эффективных дат нет. На подписке $ — мерило расхода
лимита, а не счёт. Haiku 5.5 свыше 100K контекста стоит ×5 ($0,50 / $2,50 / $0,05) — по usage в прайсе не различить,
считаем по малому (известное ограничение). GLM (`glm-*`, сессия GLM-помощника на Coding Plan владельца) — 0:
лимит Claude она не тратит (08.12).

Импортируют: eval/nerve/budget.py, eval/tools/{context_audit,call_purpose,wake_anatomy,spend}.py.
"""
import sys

PRICES = {'fable-5-2': (8, 40, 0.2), 'fable': (10, 50, 0.25),
          'opus-5-6': (4, 20, 0.2), 'opus-5-5': (4, 20, 0.2), 'opus-5': (5, 25, 0.5),
          'opus-4-1': (15, 75, 1.5), 'opus-4': (5, 25, 0.5),
          'sonnet-5-6': (2, 10, 0.1), 'sonnet-5-5': (2, 10, 0.1), 'sonnet-4': (3, 15, 0.3), 'sonnet': (2, 10, 0.2),
          'haiku-5-5': (0.1, 0.5, 0.01), 'haiku-4': (1, 5, 0.1), 'glm': (0, 0, 0)}
DEFAULT = 'opus-5-5'
# Статьи расхода одного вызова — те же ключи, что в отчёте и JSON context_audit.py.
PARTS = ('вход', 'запись кэша 5 мин', 'запись кэша 1 ч', 'чтение кэша', 'выход')
_WARNED = set()


def price(model):
    name = model or ''
    for k in sorted(PRICES, key=len, reverse=True):
        if k in name:
            return PRICES[k]
    if name not in _WARNED:
        _WARNED.add(name)
        print(f'prices: неизвестная модель {name!r} — считаю по {DEFAULT} {PRICES[DEFAULT]}', file=sys.stderr)
    return PRICES[DEFAULT]


def _tokens(u):
    """(вход, запись 5 мин, запись 1 ч, чтение кэша, выход) из usage ответа."""
    cw = u.get('cache_creation_input_tokens', 0) or 0
    c1 = (u.get('cache_creation') or {}).get('ephemeral_1h_input_tokens', 0) or 0
    return (u.get('input_tokens', 0) or 0, cw - c1, c1, u.get('cache_read_input_tokens', 0) or 0,
            u.get('output_tokens', 0) or 0)


def call_cost(u, model):
    """$ одного вызова по статьям PARTS."""
    pi, po, pr = price(model)
    i, w5, w1, r, o = _tokens(u)
    return dict(zip(PARTS, (i * pi / 1e6, w5 * 1.25 * pi / 1e6, w1 * 2 * pi / 1e6, r * pr / 1e6, o * po / 1e6)))


def call_usd(u, model):
    """$ одного вызова одним числом (та же формула, что была в budget.py: суммы бит в бит прежние)."""
    pi, po, pr = price(model)
    i, w5, w1, r, o = _tokens(u)
    return (i * pi + w5 * 1.25 * pi + w1 * 2 * pi + r * pr + o * po) / 1e6


def context_tokens(u):
    """Контекст вызова: вход + запись кэша + чтение кэша."""
    i, w5, w1, r, _ = _tokens(u)
    return i + w5 + w1 + r
