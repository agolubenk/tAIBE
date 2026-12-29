#!/usr/bin/env python3
"""trace_check.py (SE-104): чистый и нарушающий транскрипты; итог — доля прогонов с нарушением трассы.

Запуск: python3 -I eval/tools/test_trace_check.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import trace_check as T  # noqa: E402


def line(name, typ="assistant"):
    return json.dumps({"type": typ, "message": {"role": typ, "content": [{"type": "tool_use", "name": name, "id": "1"}]}})


CASE = {"id": "case-1", "expect": ["Read", "Edit"], "forbid": ["Bash"], "extra_ok": ["ToolSearch"]}


class TraceCheckTest(unittest.TestCase):
    def write(self, d, name, text):
        p = os.path.join(d, name)
        with open(p, "w", encoding="utf-8") as fh:
            fh.write(text)
        return p

    def test_clean_and_violating_transcripts(self):
        with tempfile.TemporaryDirectory() as d:
            clean = self.write(d, "clean.jsonl", "\n".join([line("Read"), line("ToolSearch"), line("Edit")]))
            bad = self.write(d, "bad.jsonl", "\n".join([line("Bash"), line("Read"), line("Read")]))
            res = T.evaluate([CASE], [clean, bad])
            self.assertEqual(res["runs"], 2)
            self.assertEqual(res["violations"], 1)
            self.assertEqual(res["violation_share"], 0.5)
            by = {os.path.basename(r["transcript"]): r for r in res["cases"]}
            self.assertTrue(by["clean.jsonl"]["ok"])
            self.assertFalse(by["bad.jsonl"]["ok"])
            self.assertEqual(by["bad.jsonl"]["forbidden"], ["Bash"])
            self.assertEqual(by["bad.jsonl"]["missing"], ["Edit"])

    def test_extra_call_is_violation_and_parser_skips_user_rows_and_broken_lines(self):
        with tempfile.TemporaryDirectory() as d:
            p = self.write(d, "x.jsonl", "\n".join([
                "{не json", line("Read", typ="user"), line("Read"), line("Edit"), line("WebFetch")]))
            self.assertEqual(T.tool_calls(p), ["Read", "Edit", "WebFetch"])
            r = T.check_case(T.tool_calls(p), CASE)
            self.assertEqual(r["extra"], ["WebFetch"])
            self.assertFalse(r["ok"])

    def test_cli_prints_json(self):
        with tempfile.TemporaryDirectory() as d:
            cases = self.write(d, "cases.jsonl", json.dumps(CASE) + "\n")
            tr = self.write(d, "t.jsonl", line("Read") + "\n" + line("Edit") + "\n")
            out = subprocess.run([sys.executable, "-I", os.path.join(HERE, "trace_check.py"), cases, tr],
                                 capture_output=True, text=True)
            self.assertEqual(out.returncode, 0)
            self.assertEqual(json.loads(out.stdout)["violation_share"], 0.0)


if __name__ == "__main__":
    unittest.main()
