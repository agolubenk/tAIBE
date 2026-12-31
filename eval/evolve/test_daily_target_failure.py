#!/usr/bin/env python3
"""SE-258: a failure of the second product keeps the first product's night — its state, verdict and revert PR are
on disk before the next product starts, and a rerun does not judge or revert the same edit again.
Run: python3 -I -m unittest discover -s eval/evolve -p 'test_*.py'"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import daily  # noqa: E402
import daily_steps as steps  # noqa: E402
import judges as judging  # noqa: E402
from test_daily import CASES, NEW, OLD, judge  # noqa: E402
from test_daily_limit import START  # noqa: E402

SONNET, HAIKU = judging.CLAUDE_CANDIDATES[:2]


class SecondProductFailureTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.hr = tempfile.mkdtemp()
        self.state = tempfile.mkdtemp()
        self.git = self.init_repo(self.root)
        self.write(self.root, '.claude/skills/grill-task/SKILL.md', OLD)
        self.write(self.root, 'cases/grill-task.jsonl', ''.join(json.dumps(c) + '\n' for c in CASES))
        self.git('add', '.')
        self.git('commit', '-qm', 'v1')
        self.since = self.git('rev-parse', 'HEAD')
        self.write(self.root, '.claude/skills/grill-task/SKILL.md', NEW)
        self.git('commit', '-qam', 'v2')
        self.head = self.git('rev-parse', 'HEAD')
        hr_git = self.init_repo(self.hr)
        self.write(self.hr, 'a.txt', 'x\n')
        hr_git('add', '.')
        hr_git('commit', '-qm', 'hr')
        self.reverts = []
        self.targets = {'taibe': {'base': 'board-agents', 'auto_merge': True},
                        'hr': {'base': 'main', 'auto_merge': False, 'repo': self.hr}}
        self.patches = [mock.patch.object(daily, 'log', lambda *a: None),
                        mock.patch.object(steps, 'STATE_DIR', self.state),
                        mock.patch.object(daily, 'switch', lambda *a: True),
                        mock.patch.object(daily, 'TARGETS', self.targets),
                        mock.patch.object(daily.g, 'main_repo', lambda p: self.root),
                        mock.patch.object(daily.g, 'refresh_worktree', lambda *a: self.head),
                        mock.patch.object(daily.g, 'fetch', mock.Mock(side_effect=OSError('git fetch hung'))),
                        mock.patch.object(daily.g, 'since_day_ago', lambda *a: self.since),
                        mock.patch.object(daily.g, 'open_data_cases', lambda *a, **k: {}),
                        mock.patch.object(steps, 'layer_metrics', lambda wt: {}),
                        mock.patch.object(steps, 'post_card', lambda line: 'not posted (test)'),
                        mock.patch.object(judging, 'CLOCK', lambda: START),
                        mock.patch.object(judging, 'SLEEP', lambda s: None)]
        for p in self.patches:
            p.start()
        self.revert = mock.patch.object(daily, 'revert', side_effect=self.fake_revert)
        self.revert_mock = self.revert.start()

    def tearDown(self):
        self.revert.stop()
        for p in self.patches:
            p.stop()
        shutil.rmtree(self.root)
        shutil.rmtree(self.hr)
        shutil.rmtree(self.state)

    def init_repo(self, root):
        git = lambda *a: subprocess.run(['git', '-C', root, *a], check=True, capture_output=True,  # noqa: E731
                                        text=True).stdout.strip()
        git('init', '-q')
        git('config', 'user.email', 't@t')
        git('config', 'user.name', 't')
        return git

    def write(self, root, rel, text):
        path = os.path.join(root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as f:
            f.write(text)

    def fake_revert(self, repo, target, v, text_a, no_pr, run_id=''):
        self.reverts.append(v['id'])
        return 'https://example.invalid/revert/%s' % v['id']

    def run_night(self, factory):
        verdicts = os.path.join(self.state, 'verdicts.jsonl')
        argv = ['run', '--target', 'all', '--cases', os.path.join(self.root, 'cases'), '--verdicts', verdicts,
                '--worktree', '.', '--calibration-cases', os.path.join(self.root, 'cases/grill-task.jsonl'),
                '--no-card', '--no-pr', '--judges', 'claude:claude-sonnet-5-5,claude:claude-haiku-5-5']
        with mock.patch.object(daily, 'print', lambda *a, **k: None, create=True):
            daily.main(argv, factory=factory)
        lines = daily.load_verdicts(verdicts)
        with open(os.path.join(self.state, 'state.json'), encoding='utf-8') as f:
            state = json.load(f)
        report = steps.load_json('runs/latest.json', {})
        return lines, state, report

    def test_the_first_product_keeps_its_night_when_the_second_fails(self):
        lines, state, report = self.run_night(lambda n: judge())
        self.assertEqual([v['status'] for v in lines], ['accepted'])
        self.assertEqual(state['taibe']['rev'], self.head)
        self.assertEqual(state['taibe']['pending'], [])
        self.assertIn('git fetch hung', report['targets']['hr']['error'])
        self.assertEqual(len(self.reverts), 0)

    def test_a_rerun_neither_judges_nor_reverts_again(self):
        self.run_night(lambda n: judge())
        calls = []
        lines, state, report = self.run_night(lambda n: calls.append(n) or judge())
        self.assertEqual(calls, [])
        self.assertEqual(len(lines), 1)
        self.assertEqual(len(self.reverts), 0)
        self.assertIn('git fetch hung', report['targets']['hr']['error'])

    def test_a_verdict_on_file_is_not_judged_again_when_the_state_is_lost(self):
        lines, _, _ = self.run_night(lambda n: judge())
        self.assertEqual(lines[0]['action'], 'pin')
        os.remove(os.path.join(self.state, 'state.json'))
        calls = []
        lines, state, report = self.run_night(lambda n: calls.append(n) or judge())
        self.assertEqual(calls, [])
        self.assertEqual(len(lines), 1)
        self.assertEqual(len(self.reverts), 0)
        self.assertEqual(state['taibe']['rev'], self.head)
        self.assertEqual(state['taibe']['judged'],
                         {'.claude/skills/grill-task/SKILL.md':
                          self.git('rev-parse', 'HEAD:.claude/skills/grill-task/SKILL.md')})


if __name__ == '__main__':
    unittest.main()
