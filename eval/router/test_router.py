"""Тесты роутера-советника: схема исхода, класс, отбор, советник, отчёт. Без сети и без модели."""
import copy
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import advise  # noqa: E402
import classify  # noqa: E402
import collect  # noqa: E402
import outcome  # noqa: E402
import report  # noqa: E402

GOOD = {'v': 1, 'card': 'TB-1', 'closed': '2026-12-01', 'task_class': 'fix', 'auto_class': 'fix',
        'features': {'priority': 'high', 'text_len': 10, 'paths': 0, 'risk': False}, 'prs': [1], 'model': 'm',
        'models': {'m': 3}, 'harness': 'claude-code', 'calls': 3, 'tokens': {'context': 300, 'output': 5},
        'costUsd': 1.5, 'gates': {'failed_runs': None}, 'review': {'verdicts': 3, 'changes': 0}, 'hours': 2.0,
        'size': {'files': 1, 'lines': 2}}


def rec(**kw):
    return {**copy.deepcopy(GOOD), **kw}


def pr(n, title, **kw):
    return {'number': n, 'title': title, 'state': 'MERGED', 'createdAt': '2026-12-01T00:00:00Z',
            'mergedAt': '2026-12-01T02:00:00Z', 'additions': 3, 'deletions': 1, 'changedFiles': 2, **kw}


class Outcome(unittest.TestCase):
    def test_good(self):
        self.assertEqual(outcome.errors(GOOD), [])

    def test_bad(self):
        no_card = copy.deepcopy(GOOD)
        del no_card['card']
        cases = [no_card, rec(title='текст'), rec(card='x'), rec(task_class='other'), rec(auto_class='other'), rec(prs=[]), rec(calls=True),
                 rec(costUsd=-1), rec(costUsd=None), rec(model='нет'), rec(review={'verdicts': 1, 'changes': 2}),
                 rec(closed='вчера'), rec(v=2), rec(tokens={'context': 1}), []]
        for bad in cases:
            with self.subTest(bad=bad):
                self.assertTrue(outcome.errors(bad))

    def test_load_names_line(self):
        for second in ('{', json.dumps(GOOD), json.dumps(rec(card='TB-2', v=9))):
            with tempfile.TemporaryDirectory() as d:
                path = os.path.join(d, 'x.jsonl')
                with open(path, 'w', encoding='utf-8') as f:
                    f.write(json.dumps(GOOD) + '\n' + second + '\n')
                with self.assertRaisesRegex(ValueError, ':2:'):
                    outcome.load(path)


class Classify(unittest.TestCase):
    def test_classes(self):
        for title, want in (('ws < 8.23.0: high GHSA-37g9-w4hg-h9qr', 'deps'), ('Флак CI: large-lock.test.mjs', 'test'),
                            ('docs: карта ролей', 'docs'), ('Миграция таблицы сессий', 'risk'),
                            ('Ошибка: поиск теряет слова', 'fix'), ('Экран «Пульс»', 'feature')):
            with self.subTest(title=title):
                self.assertEqual(classify.task_class(title), want)

    def test_empty(self):
        self.assertEqual(classify.task_class(None, None), 'feature')
        self.assertEqual(classify.features('Экран', None, None)['priority'], 'no-priority')


class Collect(unittest.TestCase):
    known = {'TB-1': {'status': 'done'}, 'TB-2': {'status': 'to-do'}}

    def pick(self, prs, spent=(1, 2), labels=('TB-1', 'TB-2')):
        return collect.select(prs, self.known, labels, dict.fromkeys(spent), '2026-11-23')

    def test_done_line_pr_is_not_work(self):
        chosen, _ = self.pick([pr(1, 'fix: TB-1'), pr(2, 'docs(done): TB-1')])
        self.assertEqual([p['number'] for p in chosen['TB-1']], [1])

    def test_rejects(self):
        for prs, kw in (([pr(1, 'TB-2')], {}), ([pr(1, 'TB-1, TB-2')], {}), ([pr(1, 'TB-1')], {'spent': ()}),
                        ([pr(1, 'TB-1')], {'labels': ()}), ([pr(1, 'TB-1', createdAt='2026-11-01T00:00:00Z')], {}),
                        ([pr(1, 'TB-1'), pr(2, 'TB-1', state='OPEN', mergedAt=None)], {}),
                        ([pr(1, 'TB-1'), pr(2, 'TB-1', state='CLOSED', mergedAt=None)], {})):
            with self.subTest(prs=prs, kw=kw):
                chosen, why = self.pick(prs, **kw)
                self.assertNotIn('TB-1', chosen)
                self.assertTrue(why)

    def test_verdicts(self):
        self.assertEqual(collect.verdicts(['Линза продукт (роль 1): approve на abc', 'Lens (role 2): changes on abc',
                                           'approve без слова', 'Линза X: думаю\nchanges']), (2, 1))

    def test_record_is_valid(self):
        spent = {n: {'calls': 2, 'usd': 1.0, 'context': 10, 'output': 1, 'models': {'m': 2}} for n in (1, 2)}
        r = collect.record('TB-1', {'title': 'Экран', 'priority': 'low'}, [pr(1, 'a'), pr(2, 'b')], spent,
                           {1: (3, 1), 2: (3, 0)}, {1: 1, 2: None}, 'feature')
        self.assertEqual(outcome.errors(r), [])
        self.assertEqual((r['calls'], r['costUsd'], r['hours'], r['gates']['failed_runs']), (4, 2.0, 2.0, None))

    def test_task_spend_goes_to_card(self):
        ledger = collect.Ledger({'taibe': 'o/r'}, {'o/r': []})
        line = collect.attribution.Timeline()
        line.add(datetime(2026, 12, 1), 'state', ('task-id', None))
        ledger.lines['s', None] = line
        ledger.calls.append(('s', None, datetime(2026, 12, 1, 1), 'taibe', 2.0))
        ledger.usage.append(('m', {'input_tokens': 100, 'output_tokens': 7}))
        spent, tasks = ledger.by_pr('o/r')
        self.assertEqual(spent, {})
        self.assertEqual(tasks['task-id'], {'calls': 1, 'usd': 2.0, 'context': 100, 'output': 7, 'models': {'m': 1}})
        pr_spent = {1: {'calls': 2, 'usd': 1.0, 'context': 10, 'output': 1, 'models': {'m': 2}}}
        r = collect.record('TB-1', {'title': 'Экран', 'id': 'task-id'}, [pr(1, 'a')], pr_spent, {1: (1, 0)}, {1: 0},
                           'feature', tasks['task-id'])
        self.assertEqual(outcome.errors(r), [])
        self.assertEqual((r['calls'], r['costUsd'], r['models']), (3, 3.0, {'m': 3}))


class Advise(unittest.TestCase):
    def test_risk_gets_top_tier(self):
        a = advise.advise('Миграция таблицы сессий')
        self.assertEqual((a['mode'], a['task_class'], a['tier']), ('advisor', 'risk', 'T3'))

    def test_bad_policy(self):
        for change in ({'mode': 'live'}, {'classes': {'fix': 'T2'}},
                       {'classes': dict.fromkeys(outcome.CLASSES, 'T4')}):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as d:
                path = os.path.join(d, 'p.json')
                with open(path, 'w', encoding='utf-8') as f:
                    json.dump({**advise.load_policy(), **change}, f)
                with self.assertRaises(ValueError):
                    advise.load_policy(path)


class Reference(unittest.TestCase):
    def test_reference_set(self):
        records = outcome.load(report.DATA)
        self.assertTrue(30 <= len(records) <= 50)
        with open(os.path.join(HERE, 'labels.json'), encoding='utf-8') as f:
            self.assertEqual({r['card']: r['task_class'] for r in records}, json.load(f))

    def test_report_is_fresh(self):
        report.main(['--check'])

    def test_match_counts(self):
        rs = [rec(card=f'TB-{i}', costUsd=1.0) for i in range(1, 5)]
        rs[0].update(task_class='risk', costUsd=9.0)
        rs[1]['review'] = {'verdicts': 2, 'changes': 1}
        hard, _ = report.heavy(rs)
        self.assertEqual(hard, {'TB-1', 'TB-2'})
        self.assertEqual(report.matches(rs, advise.load_policy(), hard, 'task_class'), (3, 1))
        self.assertEqual(report.matches(rs, advise.load_policy(), hard, 'auto_class'), (2, 0))


if __name__ == '__main__':
    unittest.main()
