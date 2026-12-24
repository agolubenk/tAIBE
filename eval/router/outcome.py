"""Запись исхода карточки: схема и проверка (docs/specs/card-outcome.md, SE-244). Только stdlib, без сети.

Одна строка JSONL — одна закрытая карточка. Значение, которого не удалось измерить, — null, а не ноль: ноль — это
измеренный ноль. Текста карточки в записи нет: репозиторий публичный, а признаков для роутера хватает.
"""
import json
import re

VERSION = 1
CLASSES = ('docs', 'deps', 'test', 'fix', 'feature', 'risk')
PRIORITIES = ('no-priority', 'low', 'medium', 'high', 'urgent')
CARD = re.compile(r'^[A-Z][A-Z0-9]*-\d+$')
NUMBER = (int, float)

# поле → (тип, можно ли null)
FIELDS = {
    'v': (int, False), 'card': (str, False), 'closed': (str, False), 'task_class': (str, False),
    'auto_class': (str, False),
    'features': (dict, False), 'prs': (list, False), 'model': (str, False), 'models': (dict, False),
    'harness': (str, False), 'calls': (int, False), 'tokens': (dict, False), 'costUsd': (NUMBER, False),
    'gates': (dict, False), 'review': (dict, False), 'hours': (NUMBER, True), 'size': (dict, False),
}
NESTED = {
    'features': {'priority': (str, False), 'text_len': (int, False), 'paths': (int, False), 'risk': (bool, False)},
    'tokens': {'context': (int, False), 'output': (int, False)},
    'gates': {'failed_runs': (int, True)},
    'review': {'verdicts': (int, False), 'changes': (int, False)},
    'size': {'files': (int, False), 'lines': (int, False)},
}


def _typed(value, kind, nullable):
    if value is None:
        return nullable
    if isinstance(value, bool):
        return kind is bool
    return isinstance(value, kind)


def _check(record, fields, prefix=''):
    out = [f'{prefix}{k}: нет поля' for k in fields if k not in record]
    out += [f'{prefix}{k}: лишнее поле' for k in record if k not in fields]
    out += [f'{prefix}{k}: не тот тип' for k, (kind, nullable) in fields.items()
            if k in record and not _typed(record[k], kind, nullable)]
    return out


def errors(record):
    """Список ошибок записи; пустой — запись верна."""
    if not isinstance(record, dict):
        return ['запись — не объект']
    out = _check(record, FIELDS)
    for name, fields in NESTED.items():
        if isinstance(record.get(name), dict):
            out += _check(record[name], fields, f'{name}.')
    if out:
        return out
    if record['v'] != VERSION:
        out.append(f"v: {record['v']}, ожидается {VERSION}")
    if not CARD.match(record['card']):
        out.append('card: не ключ карточки')
    if not re.match(r'^\d{4}-\d{2}-\d{2}$', record['closed']):
        out.append('closed: не дата ISO')
    out += [f'{k}: {record[k]!r} не из списка' for k in ('task_class', 'auto_class') if record[k] not in CLASSES]
    if record['features']['priority'] not in PRIORITIES:
        out.append('features.priority: не из списка')
    if not record['prs'] or not all(isinstance(n, int) and not isinstance(n, bool) for n in record['prs']):
        out.append('prs: нужен хотя бы один номер')
    if record['model'] not in record['models']:
        out.append('model: нет в models')
    if record['review']['changes'] > record['review']['verdicts']:
        out.append('review.changes больше review.verdicts')
    numbers = [record['calls'], record['costUsd'], record['hours'] or 0, record['gates']['failed_runs'] or 0]
    numbers += list(record['tokens'].values()) + list(record['size'].values()) + list(record['review'].values())
    if min(numbers) < 0:
        out.append('отрицательное число')
    return out


def load(path):
    """Записи файла. Плохая строка или повтор карточки — ValueError с номером строки: молча не пропускаем."""
    records, seen = [], set()
    with open(path, encoding='utf-8') as f:
        for n, line in enumerate(f, 1):
            if not line.strip():
                continue
            try:
                record = json.loads(line)
            except ValueError as e:
                raise ValueError(f'{path}:{n}: не JSON ({e})') from None
            bad = errors(record)
            if bad:
                raise ValueError(f'{path}:{n}: ' + '; '.join(bad))
            if record['card'] in seen:
                raise ValueError(f"{path}:{n}: карточка {record['card']} повторяется")
            seen.add(record['card'])
            records.append(record)
    return records


def returned(record):
    """Вернули ли работу: линза просила правки."""
    return record['review']['changes'] > 0
