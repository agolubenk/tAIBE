"""Every antigen in antigens.json has a command it must fire on and one it must stay quiet on.

Cases live in antigen_cases.json (the same file the nightly evolve guard checks): fires and quiet for every
row. A new row without cases fails `test_every_row_has_cases` (SE-191).
Run: python3 -I -m unittest discover -s eval/pipeline/genome -p 'test_*.py'
"""

import json
import os
import re
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, '..', 'reflex'))
import antigen  # noqa: E402
import build  # noqa: E402

B = 'Bash'
TS = 'ToolSearch'


with open(os.path.join(HERE, 'antigen_cases.json'), encoding='utf-8') as _f:
    _CASES_JSON = json.load(_f)


def _case(item):
    ctx = item.get('context')
    return (item['tool'], item.get('input', {}), *([] if ctx is None else [ctx]))


CASES = {aid: {'fire': [_case(i) for i in (c.get('fires') or [])],
               'quiet': [_case(i) for i in (c.get('quiet') or [])]}
         for aid, c in _CASES_JSON.items()}

def hook_matchers():
    for entry in build.hooks('python3')['PreToolUse']:
        if any(h['command'].endswith('antigen.py') for h in entry['hooks']):
            yield re.compile(entry['matcher'])


class AntigenCasesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.table = antigen.load_table()
        cls.rows = {row['id']: row for row in cls.table}

    def ids(self, tool, payload, context=None):
        return [row['id'] for row in antigen.matches(self.table, tool, payload, context)]

    def test_every_row_has_cases(self):
        self.assertEqual(sorted(self.rows), sorted(CASES))
        for aid, case in CASES.items():
            with self.subTest(aid):
                self.assertTrue(case['fire'] and case['quiet'])

    def test_fires(self):
        for aid, case in CASES.items():
            for tool, payload, *ctx in case['fire']:
                with self.subTest(aid, payload=payload, context=ctx):
                    self.assertIn(aid, self.ids(tool, payload, *ctx))

    def test_stays_quiet(self):
        for aid, case in CASES.items():
            for tool, payload, *ctx in case['quiet']:
                with self.subTest(aid, payload=payload, context=ctx):
                    self.assertNotIn(aid, self.ids(tool, payload, *ctx))

    def test_context_is_read_once_and_only_for_a_min_context_row(self):
        calls = []

        def ctx():
            calls.append(1)
            return 500000
        self.ids(B, {'command': 'gh pr merge 1'}, ctx)
        self.assertEqual(calls, [])
        self.assertIn('toolsearch-big-context', self.ids(TS, {'query': 'select:a'}, ctx))
        self.assertEqual(calls, [1])

    def test_respond_reads_the_context_from_the_transcript_tail(self):
        def answer(ctx, sidechain=False):
            return json.dumps({'type': 'assistant', 'isSidechain': sidechain, 'uuid': 'u', 'message': {
                'model': 'claude-opus-5-5', 'usage': {'input_tokens': 1, 'cache_read_input_tokens': ctx - 1,
                                                      'cache_creation_input_tokens': 0, 'output_tokens': 0}}})
        with tempfile.TemporaryDirectory() as tmp:
            for name, lines, fires in (('big', [answer(50000), answer(420000)], True),
                                       ('small', [answer(420000), answer(80000)], False),
                                       ('side', [answer(80000), answer(900000, sidechain=True)], False)):
                with self.subTest(name):
                    path = os.path.join(tmp, name + '.jsonl')
                    with open(path, 'w', encoding='utf-8') as f:
                        f.write('\n'.join(lines) + '\n')
                    event = {'tool_name': TS, 'tool_input': {'query': 'select:a'}, 'session_id': name,
                             'transcript_path': path}
                    out = antigen.respond(event, state_dir=tmp)
                    self.assertEqual(bool(out), fires)
                    if fires:
                        self.assertIn('toolsearch-big-context', out['hookSpecificOutput']['additionalContext'])
                        self.assertIsNone(antigen.respond(event, state_dir=tmp))  # once per session
            self.assertIsNone(antigen.respond({'tool_name': TS, 'tool_input': {'query': 'x'}, 'session_id': 'none'},
                                              state_dir=tmp))
            # a subagent's event with the parent's transcript: quiet, and the parent keeps its own lesson
            big = os.path.join(tmp, 'big.jsonl')
            sub = {'tool_name': TS, 'tool_input': {'query': 'x'}, 'session_id': 'p', 'transcript_path': big,
                   'agent_id': 'a1'}
            self.assertIsNone(antigen.respond(sub, state_dir=tmp))
            self.assertTrue(antigen.respond(dict(sub, agent_id=None), state_dir=tmp))

    def test_long_or_hostile_commands_stay_fast(self):
        """Review of #82: `A="x y z" ` × 8000 took 9.6 s (hook timeout 10 s). SE-212: the same command at 50 KB and
        at 100 KB in one run — linear ≈ 2, quadratic ≈ 4 — and a wide 2 s ceiling (the hook timeout is 10 s), not
        a 0.2 s wall limit that a busy CI runner breaks (0.229 s, TB-253). The fastest of three rounds counts, in
        CPU time; a 1 ms floor under the short run keeps a time smaller than the clock's noise from raising the
        ratio."""
        units = ['A="x y z" ', '\n', 'a=;', 'a=`', 'compose down ', 'cd worktrees/', 'ssh -o ', 'G="git -C', 'git ',
                 'git commit ', 't-boards ', 'npx vitest ', '--include=', 'mem-gate.sh |', 'bash -c ', '$R:', 'echo =',
                 '| grep ', 'jq .', 'for x in ', 'python3 -I -m unittest ', 'x']

        def fastest(tool, cmd):
            best = float('inf')
            for _ in range(3):
                started = time.process_time()
                self.ids(tool, {'command': cmd})
                best = min(best, time.process_time() - started)
            return best

        for unit in units:
            small = (unit * (50000 // len(unit) + 1))[:50000]
            large = (unit * (100000 // len(unit) + 1))[:100000]
            for tool in (B, 'Monitor'):
                with self.subTest(unit=unit, tool=tool):
                    t_small, t_large = fastest(tool, small), fastest(tool, large)
                    self.assertLess(t_large, 2.0)
                    self.assertLess(t_large / max(t_small, 0.001), 3)

    def test_only_head_of_a_huge_command_is_matched(self):
        self.assertIn('pr-merge', self.ids(B, {'command': 'gh pr merge 1' + ' ' * 30000}))
        self.assertNotIn('pr-merge', self.ids(B, {'command': ' ' * (antigen.MAX_TEXT + 1) + 'gh pr merge 1'}))

    def test_field_rows_ignore_description(self):
        self.assertEqual(self.ids(B, {'command': 'ls -la', 'description': 'curl the site; echo ===='}), [])

    def test_every_tool_reaches_the_hook(self):
        """A row whose tool the genome's antigen matcher does not cover would never fire."""
        matchers = list(hook_matchers())
        self.assertTrue(matchers)
        for aid, case in CASES.items():
            for tool, *_ in case['fire']:
                with self.subTest(aid, tool=tool):
                    self.assertTrue(any(m.fullmatch(tool) for m in matchers))

    def test_rows_are_well_formed(self):
        for row in self.table:
            with self.subTest(row['id']):
                self.assertTrue(row['lesson'])
                self.assertLessEqual(len(row['lesson']), 420)
                self.assertIn(row.get('field', 'command'), ('command',))
                if 'dormant' in row:
                    self.assertTrue(row['dormant'].strip())

    def test_table_is_valid_json_list(self):
        with open(antigen.TABLE, encoding='utf-8') as f:
            self.assertIsInstance(json.load(f), list)


if __name__ == '__main__':
    unittest.main()
