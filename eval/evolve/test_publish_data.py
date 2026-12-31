#!/usr/bin/env python3
"""SE-263: `daily.py publish` takes a new verdict line only when it says what the night's report says, and a line that
is not an object is a refusal of its file, not a crash of the whole publish.
Run: python3 -I -m unittest discover -s eval/evolve -p 'test_*.py'"""
import argparse
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import daily_git as g  # noqa: E402
import daily_session as session  # noqa: E402
import daily_steps as steps  # noqa: E402

BASE = '{"id": "old"}\n'
MINE = {'id': 'v1', 'target': 'taibe', 'path': 'x.md', 'a': 'a1', 'b': 'b1', 'status': 'insufficient', 'pick': None, 'action': 'none',
        'reasons': ['few cases'], 'cases': 6}
REPORT = {'started': 'run-1', 'date': '2026-12-31', 'targets': {
    'taibe': {'judged': [dict({k: v for k, v in MINE.items() if k != 'cases'}, pr=None),
                         {'path': 'y.md', 'status': 'not measured', 'reasons': ['no judge']}]},
    'hr': {'error': 'RuntimeError: fetch'}}}
CASE_LINES = ''.join(json.dumps({'id': 'c%d' % n, 'task': 't', 'expect': 'e'}) + '\n' for n in range(6))


def line(**changes):
    return json.dumps(dict(MINE, **changes)) + '\n'


class PublishDataTest(unittest.TestCase):
    def publish(self, files, base=BASE):
        """(rows printed by a dry publish) for a worktree whose changed files are `files`."""
        with tempfile.TemporaryDirectory() as wt:
            for path, text in files.items():
                os.makedirs(os.path.dirname(os.path.join(wt, path)), exist_ok=True)
                with open(os.path.join(wt, path), 'wb') as f:
                    f.write(text if isinstance(text, bytes) else text.encode('utf-8'))
            status = ''.join('?? %s\n' % p for p in files)
            out = io.StringIO()
            with mock.patch.object(g, 'main_repo', lambda here: wt), \
                    mock.patch.object(g, 'git', lambda repo, *a, **k: 'head\n' if a[0] == 'rev-parse' else status), \
                    mock.patch.object(g, 'file_at', lambda repo, rev, path: base), \
                    mock.patch.object(g, 'open_data_cases', lambda repo, base: {}), \
                    mock.patch.object(steps, 'load_json', lambda name, default: REPORT), \
                    contextlib.redirect_stdout(out):
                session.cmd_publish(argparse.Namespace(worktree='.', dry_run=True))
            return json.loads(out.getvalue())

    def refused(self, new_lines):
        rows = self.publish({session.VERDICTS: BASE + new_lines})
        return [r['why'] for r in rows if r.get('refused') == session.VERDICTS]

    def test_the_nights_own_line_and_a_brak_review_pass(self):
        self.assertEqual(self.refused(line()), [])
        self.assertEqual(self.refused(line() + '{"supersedes": "v1", "status": "brak"}\n'), [])

    def test_a_changed_verdict_under_a_known_id_is_refused(self):
        for changes in ({'status': 'accepted'}, {'pick': 'b'}, {'action': 'pin'}, {'path': 'z.md'}, {'b': 'b2'}, {'target': 'hr'},
                        {'reasons': ['B wins 6 of 6 decisive']}):
            with self.subTest(changes):
                self.assertTrue(self.refused(line(**changes)))

    def test_a_second_line_of_one_verdict_is_refused(self):
        self.assertTrue(self.refused(line() + line(cases=11)))

    def test_a_line_without_an_id_is_refused(self):
        self.assertTrue(self.refused('{"path": "y.md", "status": "accepted"}\n'))

    def test_a_removed_verdict_of_the_night_is_refused(self):
        """The session took out the line of tonight's verdict: with another new line, and with none at all."""
        self.assertTrue(self.refused('{"supersedes": "v1", "status": "brak"}\n'))
        rows = self.publish({'eval/evolve/cases/good.jsonl': CASE_LINES})
        self.assertEqual([r['refused'] for r in rows if 'refused' in r], [session.VERDICTS])

    def test_an_unreadable_file_refuses_itself_only(self):
        good, bad = 'eval/evolve/cases/good.jsonl', 'eval/evolve/cases/bad.jsonl'
        for name, data in (('not utf-8', b'\xff\xfe\n'), ('too deep', '[' * 200000 + '\n')):
            with self.subTest(name):
                rows = self.publish({session.VERDICTS: BASE + line(), bad: data, good: CASE_LINES})
                self.assertEqual([r['refused'] for r in rows if 'refused' in r], [bad])
                self.assertEqual([r['files'] for r in rows if 'would_open' in r], [[good, session.VERDICTS]])
        rows = self.publish({session.VERDICTS: BASE + line() + '[' * 200000 + '\n', good: CASE_LINES})
        self.assertEqual([r['refused'] for r in rows if 'refused' in r], [session.VERDICTS])

    def test_a_line_glued_to_the_last_old_one_is_refused(self):
        base = BASE.rstrip('\n')
        rows = self.publish({session.VERDICTS: base + line()}, base=base)
        self.assertEqual([r['refused'] for r in rows if 'refused' in r], [session.VERDICTS])
        self.assertFalse([r for r in self.publish({session.VERDICTS: base + '\n' + line()}, base=base)
                          if 'refused' in r])

    def test_a_line_that_is_no_object_refuses_its_file_only(self):
        good = 'eval/evolve/cases/good.jsonl'
        for bad in ('null', '[]', '"x"', '{"id": ["v1"]}', '{"supersedes": ["v1"], "status": "brak"}'):
            with self.subTest(verdict=bad):
                rows = self.publish({session.VERDICTS: BASE + bad + '\n', good: CASE_LINES})
                self.assertEqual([r['refused'] for r in rows if 'refused' in r], [session.VERDICTS])
                self.assertEqual([r['files'] for r in rows if 'would_open' in r], [[good]])
        for bad in ('null', '[]', '"x"', '{"id": ["c"], "task": "t", "expect": "e"}'):
            with self.subTest(case=bad):
                path = 'eval/evolve/cases/bad.jsonl'
                rows = self.publish({session.VERDICTS: BASE + line(), path: CASE_LINES + bad + '\n',
                                     good: CASE_LINES})
                self.assertEqual([r['refused'] for r in rows if 'refused' in r], [path])
                self.assertEqual([r['files'] for r in rows if 'would_open' in r], [[good, session.VERDICTS]])


if __name__ == '__main__':
    unittest.main()
