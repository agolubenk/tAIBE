#!/usr/bin/env python3
"""Советник: класс → ярус → пара модель и харнес (SE-244). Только печатает, конфигурацию и карточки не меняет.

    python3 -I eval/router/advise.py --title 'Ошибка: …' [--text-file карточка.md] [--priority high]
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import classify  # noqa: E402
import outcome  # noqa: E402

POLICY = os.path.join(HERE, 'policy.json')


def load_policy(path=POLICY):
    """Таблица советника. Не 'advisor', класс без яруса или ярус без пары — ValueError."""
    with open(path, encoding='utf-8') as f:
        policy = json.load(f)
    if policy.get('mode') != 'advisor':
        raise ValueError('policy.json: поддержан только режим advisor')
    if set(policy['classes']) != set(outcome.CLASSES):
        raise ValueError('policy.json: классы не совпадают с outcome.CLASSES')
    for name, tier in policy['classes'].items():
        if not policy['tiers'].get(tier, {}).get('model'):
            raise ValueError(f'policy.json: у класса {name} ярус {tier} без модели')
    return policy


def advise(title, text='', priority=None, policy=None):
    policy = policy or load_policy()
    name = classify.task_class(title, text)
    tier = policy['classes'][name]
    return {'mode': 'advisor', 'task_class': name, 'tier': tier, **policy['tiers'][tier],
            'features': classify.features(title, text, priority)}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--title', required=True)
    ap.add_argument('--text-file')
    ap.add_argument('--priority', choices=outcome.PRIORITIES)
    a = ap.parse_args(argv)
    text = ''
    if a.text_file:
        with open(a.text_file, encoding='utf-8') as f:
            text = f.read()
    print(json.dumps(advise(a.title, text, a.priority), ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
