"""The nightly context audit (d-f63b-economy-0711, item 4): `layer_metrics` runs the run worktree's context_audit.py
over the last 24 h, keeps the JSON in runs/ (30 nights) and reports money, cold causes and generations.

Run: python3 -I -m unittest discover -s eval/evolve -p 'test_daily_audit.py'
"""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import daily  # noqa: E402
import daily_git as g  # noqa: E402
import daily_steps as steps  # noqa: E402
from test_daily_open_pr import RepoTest, fake_gh, pr_list  # noqa: E402

STUB = '''import json, sys
args = sys.argv[1:]
assert args[:3] == ['--hours', '24', '--all'], args
json.dump({'total': 12.5, 'cold': {'ToolSearch': {'n': 2, 'usd': 3.14159}},
           'generations': {'> 500K': {'sessions': 1, 'life_min': 30.0, 'call_usd': 0.1, 'handoff_share': None}}},
          open(args[args.index('--json') + 1], 'w'))
'''


class NightlyContextAuditTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.wt = os.path.join(self.tmp.name, 'wt')
        self.state = os.path.join(self.tmp.name, 'state')
        os.makedirs(os.path.join(self.wt, 'eval', 'tools'))
        patcher = mock.patch.object(steps, 'STATE_DIR', self.state)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_summary_and_file(self):
        with open(os.path.join(self.wt, 'eval', 'tools', 'context_audit.py'), 'w') as f:
            f.write(STUB)
        out = steps.context_audit(self.wt)
        self.assertEqual(out['exit'], 0)
        self.assertEqual(out['usd'], 12.5)
        self.assertEqual(out['cold'], {'ToolSearch': {'n': 2, 'usd': 3.14}})
        self.assertEqual(out['generations'], {'> 500K': {'sessions': 1, 'life_min': 30.0, 'call_usd': 0.1,
                                                         'handoff_share': None}})
        with open(out['file'], encoding='utf-8') as f:
            self.assertEqual(json.load(f)['total'], 12.5)

    def test_keeps_thirty_nights(self):
        with open(os.path.join(self.wt, 'eval', 'tools', 'context_audit.py'), 'w') as f:
            f.write(STUB)
        runs = os.path.join(self.state, 'runs')
        os.makedirs(runs)
        for day in range(1, 41):
            open(os.path.join(runs, 'context-audit-202601%02d.json' % day if day < 32 else
                              'context-audit-202602%02d.json' % (day - 31)), 'w').close()
        steps.context_audit(self.wt)
        left = [n for n in os.listdir(runs) if n.startswith('context-audit-')]
        self.assertEqual(len(left), steps.AUDIT_KEEP)
        self.assertNotIn('context-audit-20260101.json', left)

    def test_a_failed_second_run_does_not_report_the_first(self):
        tools = os.path.join(self.wt, 'eval', 'tools', 'context_audit.py')
        with open(tools, 'w') as f:
            f.write(STUB)
        self.assertEqual(steps.context_audit(self.wt)['usd'], 12.5)
        with open(tools, 'w') as f:
            f.write('import sys; sys.exit("boom")')
        out = steps.context_audit(self.wt)
        self.assertNotIn('usd', out)
        self.assertEqual(steps.audit_line(out, 'd'), '')

    def test_a_report_of_another_form_is_an_error(self):  # #478, Control N2
        tool = os.path.join(self.wt, 'eval', 'tools', 'context_audit.py')
        forms = {'cold without n': {'total': 1.0, 'cold': {'x': {'usd': 1.0}}}, 'a list': [1],
                 'generations without call_usd': {'total': 1.0, 'generations': {'w1': {'handoff_share': 0.1}}},
                 'generations as a list': {'total': 1.0, 'generations': [1]},
                 'total as text': {'total': '1.0'}, 'life_min as text': {'total': 1.0, 'generations': {
                     'w1': {'life_min': '30', 'call_usd': 0.1}}}}
        for why, rep in forms.items():
            with self.subTest(why):
                with open(tool, 'w') as f:
                    f.write('import json, sys\njson.dump(%s, open(sys.argv[sys.argv.index("--json") + 1], "w"))\n'
                            % json.dumps(rep))
                out = steps.context_audit(self.wt)
                self.assertEqual(out['exit'], 0)
                self.assertIn('report of another form', out['error'])
                self.assertNotIn('usd', out)
                self.assertEqual(steps.audit_line(out, 'd'), '')

    def test_timeout_does_not_break_the_night(self):
        with open(os.path.join(self.wt, 'eval', 'tools', 'context_audit.py'), 'w') as f:
            f.write(STUB)
        with mock.patch.object(steps.subprocess, 'run', side_effect=steps.subprocess.TimeoutExpired('x', 600)):
            out = steps.context_audit(self.wt)
        self.assertIsNone(out['exit'])
        self.assertIn('600', out['error'])

    def test_audit_line_for_the_card(self):
        audit = {'usd': 597.0, 'cold': {'ToolSearch': {'n': 42, 'usd': 73.0}, 'старт': {'n': 78, 'usd': 17.7}},
                 'generations': {'≤ 250K': {'handoff_share': 0.22, 'call_usd': 0.05, 'life_min': 21.0},
                                 '> 500K': {'handoff_share': None, 'call_usd': 0.139, 'life_min': 706.8}}}
        line = steps.audit_line(audit, '2026-11-08')
        self.assertEqual(line, 'контекст 2026-11-08, 24 ч: $597; холодные вызовы $91 (15 %), больше всего — '
                               'ToolSearch $73; окна: ≤ 250K — передача 22 %, ход $0.05, жизнь 21 мин; '
                               '> 500K — передача —, ход $0.14, жизнь 707 мин')
        import guard
        self.assertEqual(guard.scan(line), [])
        self.assertEqual(steps.audit_line({'usd': 3.0}, 'd'), 'контекст d, 24 ч: $3; холодные вызовы $0 (0 %); окна: —')
        for empty in (None, 'skipped: old revision', {'exit': 1, 'error': 'x'}, {'usd': 0}):
            self.assertEqual(steps.audit_line(empty, 'd'), '')

    def test_old_revision_and_failure(self):
        self.assertIn('skipped', steps.context_audit(self.wt))
        with open(os.path.join(self.wt, 'eval', 'tools', 'context_audit.py'), 'w') as f:
            f.write('import sys; sys.exit("boom")')
        out = steps.context_audit(self.wt)
        self.assertEqual(out['exit'], 1)
        self.assertIn('boom', out['error'])

    def test_repeats_skill_list_and_start_median(self):  # SE-112
        rep = {'total': 100.0, 'cold': {'сжатие': {'n': 1, 'usd': 5.0}},
               'nested': {'CLAUDE.md': {'n': 2, 'tok': 400, 'dup': 300},
                          '.claude/rules/00-x.md': {'n': 3, 'tok': 900, 'dup': 600}},
               'held': {'вложение:skill_listing': {'n': 1, 'tok': 700, 'tail_tok': 0}},
               'base': [42000, 30000, 39000]}
        with open(os.path.join(self.wt, 'eval', 'tools', 'context_audit.py'), 'w') as f:
            f.write('import json, sys\njson.dump(%s, open(sys.argv[sys.argv.index("--json") + 1], "w"))\n'
                    % json.dumps(rep, ensure_ascii=False))
        out = steps.context_audit(self.wt)
        self.assertEqual((out['usd'], out['repeats'], out['skill_list'], out['cold_usd']),
                         (100.0, 900, 700, 5.0))
        self.assertEqual((out['start_median'], out['start_sessions']), (39000, 3))


REPORT = {'usd': 200.0, 'repeats': 1000, 'skill_list': 70000, 'cold_usd': 5.0, 'start_median': 39000,
          'start_sessions': 4, 'cold': {'сжатие': {'n': 3, 'usd': 4.0}, 'пауза ≥ 60 мин': {'n': 1, 'usd': 1.0}}}
REPORT_LINE = ('контекст 2026-12-25, 24 ч: $200; повторы правил 1K; список скиллов 70K; медиана старта 39K '
               '(сессий 4); холодные вызовы $5 (2 %): сжатие 3 $4, пауза ≥ 60 мин 1 $1')


class AuditReportLineTest(unittest.TestCase):
    def test_line_with_causes_and_no_growth(self):
        self.assertEqual(steps.audit_report_line(REPORT, None, '2026-12-25'), REPORT_LINE)
        same = dict(REPORT)
        self.assertEqual(steps.audit_report_line(REPORT, same, '2026-12-25'), REPORT_LINE)

    def test_growth_is_a_signal(self):
        prev = dict(REPORT, usd=100.0, repeats=800, cold_usd=5.0, start_median=40000, skill_list=66000)
        line = steps.audit_report_line(REPORT, prev, '2026-12-25')
        self.assertEqual(line, REPORT_LINE + '; рост к прошлым суткам: деньги +100 %, повторы правил +25 %')
        for label in ('список скиллов', 'холодные вызовы', 'медиана старта'):
            self.assertNotIn(label + ' +', line)

    def test_no_money_no_line(self):
        for empty in (None, {}, {'usd': 0}, 'skipped', {'exit': 1, 'error': 'x'}):
            self.assertEqual(steps.audit_report_line(empty, REPORT, '2026-12-25'), '')

    def test_zero_money_day_with_sessions_gives_a_line(self):  # SE-112: the roles on GLM spend no Claude money
        glm = dict(REPORT, usd=0, cold_usd=0.0, cold={'старт': {'n': 18, 'usd': 0.0}})
        self.assertEqual(steps.audit_report_line(glm, None, '2026-12-30'),
                         'контекст 2026-12-30, 24 ч: $0; повторы правил 1K; список скиллов 70K; медиана старта 39K '
                         '(сессий 4); холодные вызовы $0 (0 %): старт 18 $0')
        self.assertEqual(steps.audit_line(dict(glm, generations={}), '2026-12-30'),
                         'контекст 2026-12-30, 24 ч: $0; холодные вызовы $0 (0 %), больше всего — старт $0; окна: —')


class AuditNerveTest(unittest.TestCase):
    def setUp(self):
        state = tempfile.TemporaryDirectory()
        self.addCleanup(state.cleanup)
        patcher = mock.patch.object(steps, 'STATE_DIR', state.name)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_emit_through_the_main_checkout(self):
        with tempfile.TemporaryDirectory() as repo:
            nerve = os.path.join(repo, 'eval', 'nerve', 'nerve.py')
            os.makedirs(os.path.dirname(nerve))
            with open(nerve, 'w', encoding='utf-8') as f:
                f.write('import json, os, sys\nopen(os.path.join(os.path.dirname(__file__), "argv"), "w")'
                        '.write(json.dumps([os.getcwd()] + sys.argv[1:]))\n')
            self.assertEqual(steps.audit_nerve(repo, REPORT, '2026-12-25'), 'emitted')
            with open(os.path.join(os.path.dirname(nerve), 'argv'), encoding='utf-8') as f:
                self.assertEqual(json.load(f), [os.path.realpath(repo), 'emit', '--product', 'taibe', '--kind',
                                                'report', 'coord', REPORT_LINE])
            self.assertEqual(steps.audit_nerve(repo, REPORT, '2026-12-25'), 'already sent for 2026-12-25')
            with open(nerve, 'w', encoding='utf-8') as f:
                f.write('import sys\nprint("неизвестная роль", file=sys.stderr)\nsys.exit(2)\n')
            self.assertEqual(steps.audit_nerve(repo, REPORT, '2026-12-26'), 'not emitted: неизвестная роль')
            self.assertEqual(steps.load_json('audit-sent.json', {}), {'day': '2026-12-25'})

    def test_no_line_no_emit(self):
        with mock.patch.object(steps.subprocess, 'run') as run:
            self.assertEqual(steps.audit_nerve('/nowhere', None, '2026-12-25'), 'no line')
            self.assertEqual(steps.audit_nerve('/nowhere', {'exit': 3, 'error': 'x'}, '2026-12-25'), 'no line')
        run.assert_not_called()

    def test_the_previous_day_comes_from_the_neighbouring_file(self):
        runs = os.path.join(steps.STATE_DIR, 'runs')
        os.makedirs(runs)
        prev, today = (os.path.join(runs, 'context-audit-%s.json' % d) for d in ('20261224', '20261225'))
        with open(prev, 'w', encoding='utf-8') as f:
            json.dump({'total': 100.0, 'cold': {}, 'nested': {'CLAUDE.md': {'n': 1, 'tok': 10, 'dup': 400}},
                       'held': {}, 'base': [40000]}, f)
        self.assertEqual(steps.prev_audit({'file': today}), {
            'usd': 100.0, 'repeats': 400, 'skill_list': 0, 'cold': {}, 'cold_usd': 0.0,
            'start_median': 40000, 'start_sessions': 1})
        self.assertIsNone(steps.prev_audit({'file': prev}))  # nothing older
        self.assertIsNone(steps.prev_audit({}))
        with open(prev, 'w', encoding='utf-8') as f:
            f.write('not json')
        self.assertIsNone(steps.prev_audit({'file': today}))


class NightAuditEmitTest(RepoTest):
    """`run` sends the day's context audit line through the main checkout, and not with --no-card or --dry-run."""

    def setUp(self):
        super().setUp()
        self.write('README.md', 'base\n')
        self.git('add', '.')
        self.git('commit', '-qm', 'base')
        head, self.sent = self.git('rev-parse', 'HEAD'), []
        self.patches += [mock.patch.object(g, 'refresh_worktree', lambda *a: head),
                         mock.patch.object(g, 'since_day_ago', lambda *a: head),
                         mock.patch.object(steps, 'audit_nerve',
                                           lambda repo, a, d: self.sent.append((repo, a, d)) or 'sent')]
        for p in self.patches[-3:]:
            p.start()

    def night(self, *flags):
        argv = ['run', '--target', 'taibe', '--cases', os.path.join(self.root, 'cases'), '--worktree', '.',
                '--verdicts', os.path.join(self.state, 'verdicts.jsonl'), '--no-pr', '--keep-state',
                '--judges', 'claude:claude-sonnet-5-5,claude:claude-haiku-5-5', *flags]
        with mock.patch.object(steps, 'layer_metrics', lambda wt: {'context_audit': REPORT}), \
                mock.patch.object(g, 'gh', fake_gh(pr_list())), \
                mock.patch.object(daily, 'print', lambda *a, **k: None, create=True):
            daily.main(argv, factory=lambda n: None)
        return steps.load_json('runs/latest.json', {})

    def test_line_goes_out_only_without_no_card_and_dry_run(self):
        night = self.night()
        self.assertEqual(night.get('audit_nerve'), 'sent')
        self.assertEqual(self.sent, [(self.root, REPORT, night['date'])])
        for flag in ('--no-card', '--dry-run'):
            with self.subTest(flag):
                self.assertNotIn('audit_nerve', self.night(flag))
        self.assertEqual(len(self.sent), 1)


if __name__ == '__main__':
    unittest.main()
