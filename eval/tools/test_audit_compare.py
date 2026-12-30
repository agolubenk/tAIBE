"""Тесты audit_compare.py: сравнение двух отчётов context_audit.py --json (SE-39).

Run: python3 -I eval/tools/test_audit_compare.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, 'audit_compare.py')
sys.path.insert(0, HERE)
import audit_compare  # noqa: E402


def report(usd, sessions, calls, ctx, models, cold_n=0, cold_usd=0.0):
    return {'money': {'вход': usd},
            'cold': {'старт': {'n': cold_n, 'usd': cold_usd}},
            'sessions': sessions, 'calls': calls, 'ctx_avg': ctx, 'models': models}


class TestAuditCompare(unittest.TestCase):
    def test_summarize_per_session_and_cold_share(self):
        s = audit_compare.summarize(report(10.0, 2, 100, 50000, {'claude-sonnet-5-6': 100}, 4, 2.5))
        self.assertEqual((s['usd'], s['sessions'], s['calls'], s['ctx_avg']), (10.0, 2, 100, 50000))
        self.assertAlmostEqual(s['usd_session'], 5.0)
        self.assertEqual(s['cold_n'], 4)
        self.assertAlmostEqual(s['cold_share'], 25.0)

    def test_zero_sessions_do_not_divide(self):
        s = audit_compare.summarize(report(0.0, 0, 0, 0, {}))
        self.assertEqual((s['usd_session'], s['cold_share']), (0.0, 0.0))

    def test_table_has_rows_and_models(self):
        base = audit_compare.summarize(report(864.1, 32, 1000, 161768, {'claude-opus-5-6': 1000}, 200, 123.9))
        exp = audit_compare.summarize(report(500.0, 20, 600, 120000, {'claude-sonnet-5-6': 600}, 60, 30.0))
        text = audit_compare.table(base, exp)
        self.assertIn('| $ на сессию |', text)
        self.assertIn('claude-sonnet-5-6: 600', text)
        self.assertIn('-42.1 %', text)

    def test_cli_reads_two_json_files(self):
        with tempfile.TemporaryDirectory() as d:
            paths = []
            for name, data in (('base.json', report(10.0, 1, 10, 1000, {'claude-opus-5-6': 10})),
                               ('day.json', report(5.0, 1, 10, 1000, {'claude-sonnet-5-6': 10}))):
                p = os.path.join(d, name)
                with open(p, 'w', encoding='utf-8') as f:
                    json.dump(data, f)
                paths.append(p)
            out = subprocess.run([sys.executable, '-I', TOOL, *paths], capture_output=True, text=True, check=True)
            self.assertIn('| Метрика |', out.stdout)
            self.assertIn('claude-sonnet-5-6: 10', out.stdout)


if __name__ == '__main__':
    unittest.main()
