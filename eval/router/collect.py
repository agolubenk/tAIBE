#!/usr/bin/env python3
"""Собрать исходы закрытых карточек tAIBE в JSONL (docs/specs/card-outcome.md, SE-244). Только чтение источников.

    python3 -I eval/router/collect.py 2026-11-23 2026-12-24 --out eval/data/router-reference.jsonl

Источники: расход — транскрипты Claude Code этого Mac (spend.scan и attribution), карточки — REST досок
(codemode.board), PR, вердикты линз и прогоны CI — gh. Поэтому набор пересобирается только на Mac с транскриптами.

В набор входит карточка: закрыта; размечена в labels.json; все её PR с кодом открыты не раньше начала окна и влиты
(PR, закрытый без мёржа, не влит — карточка не входит); в заголовке такого PR нет ключа другой карточки; у каждого
есть расход. PR `docs(done)` не считаются: строка закрытия — накладные процесса, и часто одна на много карточек.
Расход, отнесённый к самой карточке (work_state или lease без PR), прибавляется к расходу её PR.
"""
import argparse
import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, '..', 'tools')]
import attribution  # noqa: E402
import classify  # noqa: E402
import outcome  # noqa: E402
import prices  # noqa: E402
import spend  # noqa: E402
from codemode import board, net  # noqa: E402

PRODUCT = 'taibe'
TIMEOUT = 20.0   # с: пакетный сбор ждёт дольше, чем интерактивный code mode (2 с)
HARNESS = 'claude-code'   # транскрипты других харнесов spend.py не читает
KEY = re.compile(r'\b[A-Z][A-Z0-9]*-\d+\b')
VERDICT = re.compile(r'\b(approve|accept|changes|reject)\b', re.I)
LENS = re.compile(r'линза|lens|роль \d', re.I)
PR_FIELDS = ('comments(first:100){nodes{body}} '
             'commits(first:1){nodes{commit{committedDate}}}')


class Ledger(attribution.Ledger):
    """Ledger, который помнит модель и usage: scan зовёт call() сразу после record() той же записи."""

    def __init__(self, *args):
        super().__init__(*args)
        self.usage, self._last = [], ('', {})

    def record(self, sid, path, is_sub, o, t, product=None):
        m = o.get('message') if isinstance(o.get('message'), dict) else {}
        self._last = (m.get('model') or '', m.get('usage') or {})
        super().record(sid, path, is_sub, o, t, product)

    def call(self, sid, path, is_sub, t, product, usd):
        super().call(sid, path, is_sub, t, product, usd)
        self.usage.append(self._last)

    def by_pr(self, repo):
        """({номер PR: {calls, usd, context, output, models}}, {id карточки: то же}) одного репозитория."""
        lines, by_pr, by_task = {}, {}, {}
        for (sid, sub, t, product, usd), (model, u) in zip(self.calls, self.usage):
            if (sid, sub) not in lines:
                parent = self.lines.get((sid, None), attribution.Timeline())
                lines[sid, sub] = (attribution.Timeline().build(parent, self.leads) if sub is None else
                                   attribution._merged(parent, self.lines.get((sid, sub)), self.leads))
            goal = self.target(lines[sid, sub], t, self.by_slug.get(product))
            if goal[0] == 'pr' and goal[1] == repo:
                a = by_pr.setdefault(goal[2], {'calls': 0, 'usd': 0.0, 'context': 0, 'output': 0, 'models': {}})
            elif goal[0] == 'task':
                a = by_task.setdefault(goal[1], {'calls': 0, 'usd': 0.0, 'context': 0, 'output': 0, 'models': {}})
            else:
                continue
            a['calls'] += 1
            a['usd'] += usd
            a['context'] += prices.context_tokens(u)
            a['output'] += u.get('output_tokens', 0) or 0
            a['models'][model] = a['models'].get(model, 0) + 1
        return by_pr, by_task


def gh(*args):
    r = subprocess.run(['gh', *args], capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(f'gh: {r.stderr.strip()[:300]}')
    return json.loads(r.stdout or 'null')


def cards(keys):
    """{ключ: карточка} проектов, чьи ключи нужны."""
    token = board._auth(None, net.ROOT, None, subprocess.run)

    def get(path):
        return net.get(board.base() + path, source='board', token=token, timeout=TIMEOUT)

    need = {k.split('-')[0] for k in keys}
    projects = [p for p in get(f'/api/project?workspaceId={board.workspace()}') if p.get('slug') in need]

    def one(project):
        out, page, pages = {}, 1, 1
        while page <= pages:
            reply = get(f"/api/task/tasks/{project['id']}?limit=100&page={page}")
            data = reply.get('data') or {}
            rows = [t for c in data.get('columns') or [] for t in c.get('tasks') or []]
            for t in rows + (data.get('archivedTasks') or []) + (data.get('plannedTasks') or []):
                out[f"{project['slug']}-{t['number']}"] = t
            pages, page = (reply.get('pagination') or {}).get('totalPages') or 1, page + 1
        return out

    out = {}
    with ThreadPoolExecutor(3) as pool:
        for part in pool.map(one, projects):
            out.update(part)
    return out


def select(prs, known, labels, spent, since):
    """({ключ: [PR]}, {причина: сколько}) — правила отбора из шапки файла."""
    by, why = {}, {}
    for p in prs:
        keys = [k for k in dict.fromkeys(KEY.findall(p['title'])) if k in known]
        if not p['title'].startswith('docs(done)'):
            for k in keys:
                by.setdefault(k, []).append((p, len(keys)))
    out = {}
    for key, items in by.items():
        landed = [p for p, _ in items if p['mergedAt']]
        reason = ('не закрыта' if known[key].get('status') not in ('done', 'closed') else
                  'есть невлитый PR' if len(landed) < len(items) else
                  'начата до окна' if min(p['createdAt'] for p in landed) < since else
                  'PR на несколько карточек' if any(n > 1 for _, n in items) else
                  'нет расхода' if any(p['number'] not in spent for p in landed) else
                  'не размечена' if key not in labels else None)
        if reason:
            why[reason] = why.get(reason, 0) + 1
        else:
            out[key] = landed
    return out, why


def verdicts(bodies):
    """(вердиктов линз, из них просьб о правках) по первым строкам комментариев."""
    found = [m.group(1).lower() for line in (b.split('\n')[0] for b in bodies)
             if LENS.search(line) and (m := VERDICT.search(line))]
    return len(found), sum(v in ('changes', 'reject') for v in found)


def reviews(repo, numbers):
    owner, name = repo.split('/')
    out = {}
    for i in range(0, len(numbers), 20):
        body = ' '.join(f'p{n}:pullRequest(number:{n}){{number {PR_FIELDS}}}' for n in numbers[i:i + 20])
        reply = gh('api', 'graphql', '-f', f'query={{repository(owner:"{owner}",name:"{name}"){{{body}}}}}')
        for p in reply['data']['repository'].values():
            out[p['number']] = verdicts([c['body'] for c in p['comments']['nodes']])
    return out


def failed_runs(repo, branch):
    """Упавшие прогоны CI ветки PR; None — прогонов GitHub уже не хранит."""
    runs = gh('api', '-X', 'GET', f'repos/{repo}/actions/runs', '-f', f'branch={branch}', '-f', 'per_page=100',
              '--jq', '[.workflow_runs[].conclusion]')
    return sum(c == 'failure' for c in runs) if runs else None


def total(values):
    return None if any(v is None for v in values) else sum(values)


def record(key, card, landed, spent, seen, runs, label, task=None):
    parts = [spent[p['number']] for p in landed] + ([task] if task else [])
    models = {}
    for a in parts:
        for m, n in a['models'].items():
            models[m] = models.get(m, 0) + n
    start = min(p['createdAt'] for p in landed)
    end = max(p['mergedAt'] for p in landed)
    hours = (datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds() / 3600
    return {
        'v': outcome.VERSION, 'card': key, 'closed': end[:10], 'task_class': label,
        'auto_class': classify.task_class(card['title'], card.get('description')),
        'features': classify.features(card['title'], card.get('description'), card.get('priority')),
        'prs': sorted(p['number'] for p in landed), 'model': max(sorted(models), key=models.get),
        'models': dict(sorted(models.items())), 'harness': HARNESS, 'calls': sum(a['calls'] for a in parts),
        'tokens': {'context': sum(a['context'] for a in parts), 'output': sum(a['output'] for a in parts)},
        'costUsd': round(sum(a['usd'] for a in parts), 2),
        'gates': {'failed_runs': total([runs[p['number']] for p in landed])},
        'review': {'verdicts': sum(seen[p['number']][0] for p in landed),
                   'changes': sum(seen[p['number']][1] for p in landed)},
        'hours': round(hours, 1),
        'size': {'files': sum(p['changedFiles'] for p in landed),
                 'lines': sum(p['additions'] + p['deletions'] for p in landed)}}


def board_and_prs(repo):
    prs = gh('pr', 'list', '-R', repo, '--state', 'all', '--limit', '1000', '--json',
             'number,title,state,createdAt,mergedAt,additions,deletions,changedFiles,headRefName')
    return prs, cards({k for p in prs for k in KEY.findall(p['title'])})


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('since')
    ap.add_argument('until')
    ap.add_argument('--out', required=True)
    a = ap.parse_args(argv)
    with open(os.path.join(HERE, 'labels.json'), encoding='utf-8') as f:
        labels = json.load(f)
    slugs = attribution.repos(spend.INSTANCES)
    repo = slugs[PRODUCT]
    ledger = Ledger(slugs, attribution.load_prs(slugs))
    with ThreadPoolExecutor(1) as pool:   # расход (диск) и сеть независимы — идут одновременно
        scan = pool.submit(spend.scan, datetime.fromisoformat(a.since), datetime.fromisoformat(a.until), sink=ledger)
        prs, known = board_and_prs(repo)
        scan.result()
    spent, tasks = ledger.by_pr(repo)
    chosen, why = select(prs, known, labels, spent, a.since)
    flat = {p['number']: p for landed in chosen.values() for p in landed}
    seen = reviews(repo, sorted(flat))
    with ThreadPoolExecutor(4) as pool:
        runs = dict(zip(flat, pool.map(lambda p: failed_runs(repo, p['headRefName']), flat.values())))
    rows = [record(k, known[k], chosen[k], spent, seen, runs, labels[k], tasks.get(known[k].get('id')))
            for k in sorted(chosen)]
    bad = [f"{r['card']}: {e}" for r in rows for e in outcome.errors(r)]
    if bad:
        raise SystemExit('\n'.join(bad))
    with open(a.out, 'w', encoding='utf-8') as f:
        f.writelines(json.dumps(r, ensure_ascii=False) + '\n' for r in rows)
    print(f'{len(rows)} карточек → {a.out}; не вошли: ' + ', '.join(f'{k} {n}' for k, n in sorted(why.items())))
    missing = sorted(set(labels) - set(chosen))
    if missing:
        print('размечены, но не вошли: ' + ', '.join(missing))


if __name__ == '__main__':
    main()
