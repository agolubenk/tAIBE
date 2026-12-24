#!/usr/bin/env python3
"""Отчёт по эталонному набору: стоимость и качество по классам, совпадение советника (SE-244).

    python3 -I eval/router/report.py            # переписать eval/reports/router-baseline.md
    python3 -I eval/router/report.py --check    # свежий ли он
"""
import os
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import advise  # noqa: E402
import outcome  # noqa: E402

DATA = os.path.join(HERE, '..', 'data', 'router-reference.jsonl')
OUT = os.path.join(HERE, '..', 'reports', 'router-baseline.md')
FEW_CALLS = 10


def usd(x):
    return f'${x:.2f}'


def heavy(records):
    """Ключи тяжёлых: линза вернула работу или расход выше третьего квартиля набора."""
    limit = statistics.quantiles([r['costUsd'] for r in records], n=4, method='inclusive')[2]
    return {r['card'] for r in records if outcome.returned(r) or r['costUsd'] > limit}, limit


def matches(records, policy, hard, field):
    """(совпало, тяжёлых поймано): тяжёлой нужен T3, остальным ниже. field — чей класс, правил или ручной."""
    top = {r['card'] for r in records if policy['classes'][r[field]] == 'T3'}
    return len(records) - len(top ^ hard), len(top & hard)


def row(name, rs):
    calls = sum(r['calls'] for r in rs)
    hours = [r['hours'] for r in rs if r['hours'] is not None]
    red = [r['gates']['failed_runs'] for r in rs if r['gates']['failed_runs'] is not None]
    cells = [name, len(rs), usd(statistics.median(r['costUsd'] for r in rs)), usd(max(r['costUsd'] for r in rs)),
             f"{sum(r['tokens']['context'] for r in rs) / calls / 1000:.0f}K", sum(map(outcome.returned, rs)),
             sum(n > 0 for n in red), f'{statistics.median(hours):.1f}' if hours else '—']
    return '| ' + ' | '.join(map(str, cells)) + ' |'


def render(records, policy):
    hard, limit = heavy(records)
    auto, auto_hit = matches(records, policy, hard, 'auto_class')
    hand, hand_hit = matches(records, policy, hard, 'task_class')
    same = sum(r['auto_class'] == r['task_class'] for r in records)
    models = sorted({m for r in records for m in r['models']})
    few = sorted(r['card'] for r in records if r['calls'] < FEW_CALLS)
    lines = [
        '# Базовая стоимость и качество по классам задач', '',
        'Генерируется `eval/router/report.py` из `eval/data/router-reference.jsonl`, руками не править. '
        'Поля и отбор — `docs/specs/card-outcome.md`.', '',
        f"Карточек {len(records)}, закрыты {min(r['closed'] for r in records)} — "
        f"{max(r['closed'] for r in records)}, расход {usd(sum(r['costUsd'] for r in records))}. "
        f"Модели: {', '.join(models)}.", '',
        '| Класс | Карточек | $ медиана | $ максимум | Контекст на вызов | Возвращены линзой | С красным CI | '
        'Часов, медиана |', '|---|---|---|---|---|---|---|---|']
    lines += [row(c, rs) for c in outcome.CLASSES if (rs := [r for r in records if r['task_class'] == c])]
    lines += [row('**все**', records), '', '## Совпадение советника с исходом', '',
              f'Тяжёлая карточка — её вернула линза или расход выше {usd(limit)} (третий квартиль набора). '
              f'Тяжёлых {len(hard)}. Совпадение: тяжёлой посоветован T3, остальным — ниже.', '',
              '| Способ | Совпало | Тяжёлых поймано |', '|---|---|---|',
              f'| Советник: класс по правилам | {auto} из {len(records)} | {auto_hit} из {len(hard)} |',
              f'| Класс по ручной разметке | {hand} из {len(records)} | {hand_hit} из {len(hard)} |',
              f'| Всегда T2 | {len(records) - len(hard)} из {len(records)} | 0 из {len(hard)} |', '',
              f'Правила угадали ручной класс у {same} из {len(records)}.', '',
              '## Чего эти числа не доказывают', '',
              f'- Моделей в наборе: {len(models)}, харнес один. Сохранит ли качество более дешёвый ярус, отсюда не '
              'узнать: нужны теневые прогоны (фаза 3).',
              '- Ручную разметку сделал один автор, увидев ответы правил: их совпадение, вероятно, завышено.',
              '- «Часов» — от открытия первого PR до последнего мёржа, вместе с ожиданием, а не время работы.',
              '- Исход «тяжёлая» — замена настоящему ответу «какого яруса хватило бы».',
              '- Отбор смещён: только закрытые карточки со своими PR и расходом в транскриптах. Долгие, брошенные и '
              'многокарточные работы не вошли.',
              '- Расход — то, что удалось отнести к PR и самой карточке; ревью и общая работа сессий учтены не '
              'полностью.']
    if few:
        lines.append(f"- Меньше {FEW_CALLS} вызовов, расход, вероятно, занижен: {', '.join(few)}.")
    return '\n'.join(lines) + '\n'


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    text = render(outcome.load(DATA), advise.load_policy())
    if '--check' in argv:
        with open(OUT, encoding='utf-8') as f:
            if f.read() != text:
                raise SystemExit('router-baseline.md устарел: python3 -I eval/router/report.py')
        return
    with open(OUT, 'w', encoding='utf-8') as f:
        f.write(text)


if __name__ == '__main__':
    main()
