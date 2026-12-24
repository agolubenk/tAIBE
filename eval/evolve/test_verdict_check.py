#!/usr/bin/env python3
"""SE-48 step 3: layer CI fails when a changed artifact has no accepted A/B verdict for its version (blob).
A temporary git repository with real commits. Run: python3 -I -m unittest discover -s eval/evolve -p 'test_*.py'"""
import contextlib
import io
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
import verdict_check as vc  # noqa: E402

SKILL = '.claude/skills/grill/SKILL.md'
RULE = '.claude/rules/50-x.md'
CASES = 'eval/evolve/cases/grill.jsonl'


class VerdictCheckTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.git('init', '-q')
        self.write(SKILL, 'v1\n')
        self.write(RULE, 'rule v1\n')
        self.write('.claude/hooks/gate.py', 'print(1)\n')
        self.write(CASES, '{}\n')
        self.v1 = self.commit('v1')

    def git(self, *args):
        return subprocess.run(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', '-C', self.root, *args],
                              check=True, capture_output=True, text=True).stdout.strip()

    def write(self, rel, text):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as f:
            f.write(text)

    def commit(self, msg):
        self.git('add', '-A')
        self.git('commit', '-qm', msg)
        return self.git('rev-parse', '--short', 'HEAD')

    def verdicts(self, *rows):
        self.write(vc.VERDICTS, ''.join(json.dumps(r) + '\n' for r in rows))

    def row(self, vid, a, b, status, pick=None, path=SKILL, **kw):
        return dict({'id': vid, 'date': '2026-11-20', 'target': 'taibe', 'path': path, 'a': a, 'b': b,
                     'status': status, 'pick': pick, 'reasons': ['why %s' % vid]}, **kw)

    def check(self, base, head='HEAD'):
        return {p: (level, msg) for p, level, msg in vc.check(self.root, base, head)}

    def test_no_verdict_with_and_without_cases_and_a_new_file(self):
        self.write(SKILL, 'v2\n')
        self.write(RULE, 'rule v2\n')
        self.write('.claude/hooks/gate.py', 'print(2)\n')           # a hook is code: not judged by A/B
        self.write('.claude/skills/new/SKILL.md', 'new\n')
        self.write('eval/evolve/cases/new.jsonl', '{}\n')
        self.commit('v2')
        got = self.check(self.v1)
        self.assertEqual(sorted(got), ['.claude/rules/50-x.md', '.claude/skills/grill/SKILL.md',
                                       '.claude/skills/new/SKILL.md'])
        self.assertEqual(got[SKILL][0], 'error')
        self.assertIn('положите принятый вердикт', got[SKILL][1])
        self.assertEqual(got[RULE][0], 'warning')
        self.assertIn('и не будет: нет кейсов eval/evolve/cases/rule-50-x.jsonl', got[RULE][1])
        self.assertIn('файл новый', got['.claude/skills/new/SKILL.md'][1])

    def test_cases_added_in_the_same_change_count(self):
        self.write(RULE, 'rule v2\n')
        self.write('eval/evolve/cases/rule-50-x.jsonl', '{}\n')
        self.commit('v2')
        level, msg = self.check(self.v1)[RULE]
        self.assertEqual(level, 'error')
        self.assertIn('положите принятый вердикт', msg)

    def test_a_deleted_artifact_says_nothing(self):
        os.remove(os.path.join(self.root, SKILL))
        self.commit('rm')
        self.assertEqual(self.check(self.v1), {})

    def test_verdict_on_this_version(self):
        self.write(SKILL, 'v2\n')
        v2 = self.commit('v2')
        self.write('README', 'later\n')                             # the verdict names the run's head, not the edit
        later = self.commit('later')
        for status, pick, level, words in (('accepted', 'b', 'notice', 'выиграла'),
                                           ('accepted', 'a', 'error', 'проиграла'),
                                           ('brak', None, 'error', 'есть, но не принят (brak')):
            self.verdicts(self.row('x1', self.v1, later, status, pick))
            self.commit(status + str(pick))
            level_got, msg = self.check(self.v1)[SKILL]
            self.assertEqual(level_got, level, status)
            self.assertIn(words, msg)
            self.assertIn(vc.g.blob_of(self.root, v2, SKILL)[:9], msg)

    def test_the_last_line_wins_and_a_brak_mark_overrides(self):
        self.write(SKILL, 'v2\n')
        v2 = self.commit('v2')
        self.verdicts(self.row('x1', self.v1, v2, 'insufficient'), self.row('x2', self.v1, v2, 'accepted', 'b'))
        self.commit('verdicts')
        self.assertEqual(self.check(self.v1)[SKILL][0], 'notice')
        self.verdicts(self.row('x1', self.v1, v2, 'insufficient'), self.row('x2', self.v1, v2, 'accepted', 'b'),
                      {'supersedes': 'x2', 'status': 'brak'})
        self.commit('session review')
        self.assertEqual(self.check(self.v1)[SKILL][0], 'error')
        self.assertIn('не принят (brak', self.check(self.v1)[SKILL][1])

    def test_a_revert_to_the_winning_baseline(self):
        """An accepted pick of A pins the baseline: a revert PR that restores it is a win, not «no verdict»."""
        self.write(SKILL, 'v2\n')
        v2 = self.commit('v2')
        self.verdicts(self.row('x1', self.v1, v2, 'accepted', 'a'))
        self.commit('verdict')
        self.write(SKILL, 'v1\n')
        self.commit('revert')
        level, msg = self.check('HEAD^1')[SKILL]
        self.assertEqual(level, 'notice')
        self.assertIn('выиграла', msg)

    def test_the_baseline_of_an_accepted_win_lost_and_of_an_unmeasured_one_has_no_verdict(self):
        self.write(SKILL, 'v2\n')
        v2 = self.commit('v2')
        self.verdicts(self.row('x1', self.v1, v2, 'insufficient'))
        self.commit('verdicts')
        self.write(SKILL, 'v1\n')
        self.commit('back to v1')
        self.assertEqual(self.check('HEAD^1')[SKILL][0], 'error')
        self.assertIn('вердикта для хэша', self.check('HEAD^1')[SKILL][1])
        self.verdicts(self.row('x1', self.v1, v2, 'insufficient'), self.row('x2', self.v1, v2, 'accepted', 'b'))
        self.commit('B won')
        self.assertEqual(self.check('HEAD~2')[SKILL][0], 'error')
        self.assertIn('проиграла (accepted 2026-11-20, вердикт x2)', self.check('HEAD~2')[SKILL][1])

    def test_other_targets_other_paths_and_missing_commits(self):
        self.write(SKILL, 'v2\n')
        v2 = self.commit('v2')
        self.verdicts(self.row('hr', self.v1, v2, 'accepted', 'b', target='hr'),
                      self.row('rule', self.v1, v2, 'accepted', 'b', path=RULE),
                      self.row('gone', self.v1, 'deadbeef1', 'accepted', 'b'))
        self.commit('verdicts')
        level, msg = self.check(self.v1)[SKILL]
        self.assertEqual(level, 'error')
        self.assertIn('положите принятый вердикт', msg)
        self.assertIn('не сверено вердиктов: 1 (коммита нет в истории)', msg)

    def test_main_annotations_summary_and_exit_codes(self):
        self.write(SKILL, 'v2\n')
        self.commit('v2')
        summary = os.path.join(self.root, 'summary.md')
        out = io.StringIO()
        with mock.patch.dict(os.environ, {'GITHUB_STEP_SUMMARY': summary}), contextlib.redirect_stdout(out):
            self.assertEqual(vc.main(['--repo', self.root]), 1)
        line = out.getvalue().strip()
        self.assertTrue(line.startswith('::error file=.claude/skills/grill/SKILL.md,title=A/B verdict::'), line)
        with open(summary, encoding='utf-8') as f:
            self.assertIn('| `.claude/skills/grill/SKILL.md` | A/B: вердикта для хэша', f.read())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):                           # an unknown base: fail closed
            self.assertEqual(vc.main(['--repo', self.root, '--base', 'nope', '--head', 'HEAD']), 1)
        self.assertIn('::error title=A/B verdict::проверка вердиктов не выполнена', out.getvalue())

    def test_ab_record_writes_the_acceptance_status_the_gate_reads(self):
        self.write(SKILL, 'v2\n')
        v2 = self.commit('v2')
        import ab
        res = [{'id': 'c%d' % i, 'winner': 'b'} for i in range(5)] + [{'id': 'c5', 'winner': 'a'}]
        verdict = ab.select(res, 100, 120)
        row = ab.verdict_line('2026-12-24', SKILL, self.v1, v2, 'instructions', 'gateway:glm', res, verdict)
        self.assertEqual(row['status'], 'accepted')
        self.verdicts(row)
        self.commit('verdict')
        self.assertEqual(self.check(self.v1)[SKILL][0], 'notice')
        # below the nightly evidence bar (6 cases, 4 decisive, winner 80 %) is recorded but never satisfies the gate
        res = [{'id': 'c%d' % i, 'winner': 'b'} for i in range(2)]
        row = ab.verdict_line('2026-12-24', SKILL, self.v1, v2, 'instructions', 'gateway:glm', res,
                              ab.select(res, 100, 120))
        self.assertEqual(row['status'], 'insufficient')
        self.verdicts(row)
        self.commit('insufficient')
        self.assertEqual(self.check(self.v1)[SKILL][0], 'error')

    def test_escape(self):
        self.assertEqual(vc.escape('50%\nx: y, z'), '50%25%0Ax: y, z')
        self.assertEqual(vc.escape('a:b,c', prop=True), 'a%3Ab%2Cc')


if __name__ == '__main__':
    unittest.main()
