#!/usr/bin/env python3
"""SE-258: a failure on one product of the night keeps what the night did for the others — the state, the queue and
the report — so the next night neither judges the same artifact again nor opens a second revert.
Run: python3 -I -m unittest discover -s eval/evolve -p 'test_*.py'"""
import json
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import daily  # noqa: E402
import daily_steps as steps  # noqa: E402
import test_daily_claude as night  # noqa: E402
from test_daily import NEW, OLD, judge  # noqa: E402

SKILL = '.claude/skills/grill-task/SKILL.md'


class TargetFailureTest(unittest.TestCase):
    """cmd_run over two products on the temporary repository of NightTest; `hr` fails at its fetch."""
    tearDown, write = night.NightTest.tearDown, night.NightTest.write

    def setUp(self):
        night.NightTest.setUp(self)
        self.write(SKILL, NEW)          # the good version first, the bad one merged last: an accepted loss → revert
        self.git('commit', '-q', '--allow-empty', '-am', 'good')
        self.since = self.git('rev-parse', 'HEAD')
        self.write(SKILL, OLD)
        self.git('commit', '-qam', 'bad')
        self.head = self.git('rev-parse', 'HEAD')
        self.reverts, self.verdicts = [], os.path.join(self.state, 'verdicts.jsonl')
        extra = [mock.patch.dict(daily.TARGETS, {'hr': {'base': 'main', 'auto_merge': False, 'repo': self.root}}),
                 mock.patch.object(daily.g, 'fetch', mock.Mock(side_effect=RuntimeError('git fetch: no answer'))),
                 mock.patch.object(daily, 'revert', lambda *a: self.reverts.append(a[1]) or 'PR')]
        for p in extra:
            p.start()
        self.patches += extra

    def run_night(self, *extra, target='all', marker=None):
        argv = ['run', '--target', target, '--cases', os.path.join(self.root, 'cases'), '--verdicts', self.verdicts,
                '--worktree', '.', '--calibration-cases', os.path.join(self.root, 'cases/grill-task.jsonl'),
                '--no-card', '--judges', 'claude:claude-sonnet-5-5,claude:claude-haiku-5-5', *extra]
        made = judge(marker=marker) if marker else judge()
        with mock.patch.object(daily, 'print', lambda *a, **k: None, create=True):
            try:
                return daily.main(argv, factory=lambda n: made)
            except RuntimeError as e:
                return e

    def lines(self):
        if not os.path.isfile(self.verdicts):
            return []
        with open(self.verdicts, encoding='utf-8') as f:
            return [json.loads(ln) for ln in f]

    def test_failed_second_product_keeps_the_first_ones_night(self):
        rc = self.run_night()
        saved = steps.load_json('state.json', {})
        self.assertEqual(saved.get('taibe', {}).get('rev'), self.head)
        self.assertNotIn('hr', saved)
        report = steps.load_json('runs/latest.json', {})
        self.assertIn('git fetch: no answer', report['targets']['hr']['error'])
        self.assertIn('hr', report['summary'])
        self.assertIn('git fetch: no answer', report['summary'])
        self.assertEqual(rc, 1)

    def test_next_night_neither_judges_nor_reverts_again(self):
        self.run_night()
        self.assertEqual((len(self.lines()), self.reverts), (1, ['taibe']))
        self.run_night()
        self.assertEqual((len(self.lines()), self.reverts), (1, ['taibe']))

    def test_failed_first_product_does_not_stop_the_second(self):
        with mock.patch.object(daily.g, 'refresh_worktree', side_effect=RuntimeError('taibe down')), \
                mock.patch.object(daily.g, 'fetch', lambda *a: self.head):
            self.run_night()
        self.assertEqual(steps.load_json('state.json', {}).get('hr', {}).get('rev'), self.head)
        self.assertIn('taibe down', steps.load_json('runs/latest.json', {})['targets']['taibe']['error'])

    def test_failed_product_keeps_its_own_state_and_queue_untouched(self):
        self.run_night(target='taibe', marker='NOPE')   # a tie-heavy verdict: the artifact waits for new cases
        path = os.path.join(self.state, 'state.json')
        saved = steps.load_json('state.json', {})
        saved['taibe']['date'] = '2026-11-01'           # the next night counts it, then fails
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(saved, f)
        queue = steps.load_json('queue.json', [])
        self.assertTrue(queue)
        with mock.patch.object(daily.g, 'short', side_effect=RuntimeError('git rev-parse')):
            self.run_night(target='taibe', marker='NOPE')
        self.assertIn('git rev-parse', steps.load_json('runs/latest.json', {})['targets']['taibe'].get('error', ''))
        self.assertEqual(steps.load_json('state.json', {}), saved)
        self.assertEqual(steps.load_json('queue.json', []), queue)

    def test_dry_run_saves_nothing(self):
        self.run_night('--dry-run')
        self.assertEqual([n for n in os.listdir(self.state) if n != 'run.lock'], [])


if __name__ == '__main__':
    unittest.main()
