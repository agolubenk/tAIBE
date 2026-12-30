#!/usr/bin/env python3
"""Сравнение двух отчётов context_audit.py (`--json`) — день эксперимента против базового дня (SE-39).

usage: python3 -I eval/tools/audit_compare.py <base.json> <experiment.json> [--base-label …] [--exp-label …]

Печатает markdown-таблицу: $ всего и на сессию, сессии, вызовы, холодные вызовы, средний контекст, модели.
Читает только JSON `context_audit.py --json`; транскрипты не трогает.
"""
import argparse
import json
import sys


def summarize(data):
    money = data.get('money') or {}
    cold = data.get('cold') or {}
    sessions = int(data.get('sessions') or 0)
    calls = int(data.get('calls') or 0)
    usd = sum(float(v or 0) for v in money.values())
    cold_n = sum(int((v or {}).get('n') or 0) for v in cold.values())
    cold_usd = sum(float((v or {}).get('usd') or 0) for v in cold.values())
    models = data.get('models') or {}
    return {
        'usd': usd,
        'sessions': sessions,
        'usd_session': usd / sessions if sessions else 0.0,
        'calls': calls,
        'cold_n': cold_n,
        'cold_usd': cold_usd,
        'cold_share': cold_usd / usd * 100 if usd else 0.0,
        'ctx_avg': int(data.get('ctx_avg') or 0),
        'models': ', '.join(f'{name}: {n}' for name, n in sorted(models.items())),
    }


def _pct(base, exp):
    return f'{(exp - base) / base * 100:+.1f} %' if base else '—'


def table(base, exp, base_label='база Opus', exp_label='день Sonnet'):
    rows = [
        ('$ всего', f'{base["usd"]:.2f}', f'{exp["usd"]:.2f}', _pct(base['usd'], exp['usd'])),
        ('сессий', str(base['sessions']), str(exp['sessions']), _pct(base['sessions'], exp['sessions'])),
        ('$ на сессию', f'{base["usd_session"]:.2f}', f'{exp["usd_session"]:.2f}',
         _pct(base['usd_session'], exp['usd_session'])),
        ('вызовов', str(base['calls']), str(exp['calls']), _pct(base['calls'], exp['calls'])),
        ('холодных вызовов', str(base['cold_n']), str(exp['cold_n']), _pct(base['cold_n'], exp['cold_n'])),
        ('холодные, $ (доля)', f'{base["cold_usd"]:.2f} ({base["cold_share"]:.1f} %)',
         f'{exp["cold_usd"]:.2f} ({exp["cold_share"]:.1f} %)', _pct(base['cold_usd'], exp['cold_usd'])),
        ('средний контекст', str(base['ctx_avg']), str(exp['ctx_avg']), _pct(base['ctx_avg'], exp['ctx_avg'])),
    ]
    out = [f'| Метрика | {base_label} | {exp_label} | Разница |', '|---|---:|---:|---:|']
    out += [f'| {name} | {b} | {e} | {d} |' for name, b, e, d in rows]
    out.append(f'| модели | {base["models"] or "—"} | {exp["models"] or "—"} | — |')
    return '\n'.join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(description='Сравнить два отчёта context_audit.py --json (SE-39)')
    ap.add_argument('base')
    ap.add_argument('experiment')
    ap.add_argument('--base-label', default='база Opus')
    ap.add_argument('--exp-label', default='день Sonnet')
    args = ap.parse_args(argv)
    with open(args.base, encoding='utf-8') as f:
        base = json.load(f)
    with open(args.experiment, encoding='utf-8') as f:
        experiment = json.load(f)
    print(table(summarize(base), summarize(experiment), args.base_label, args.exp_label))
    return 0


if __name__ == '__main__':
    sys.exit(main())
