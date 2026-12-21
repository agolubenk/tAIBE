#!/usr/bin/env python3
"""Tests for fail-closed model evaluation results."""
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from io import StringIO

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "eval"))
from result_status import incomplete_rows, require_complete, save_rows, write_report  # noqa: E402


class ResultStatusTest(unittest.TestCase):
    def test_complete_verdicts_are_scoreable(self):
        rows = [{"verdict": "approve"}, {"verdict": "changes", "findings": []}]
        self.assertEqual(incomplete_rows(rows), [])
        require_complete(rows)

    def test_call_errors_make_the_run_incomplete(self):
        rows = [{"verdict": "approve"}, {"error": "HTTP 500"}]
        self.assertEqual(incomplete_rows(rows), [rows[1]])

    def test_invalid_verdicts_make_the_run_incomplete(self):
        rows = [{"verdict": "approve"}, {"parse": "bad: no JSON"}]
        self.assertEqual(incomplete_rows(rows), [rows[1]])

    def test_incomplete_run_exits_nonzero_and_names_the_case_count(self):
        rows = [{"error": "HTTP 500"}, {"parse": "bad: no JSON"}]
        stderr = StringIO()
        with redirect_stderr(stderr), self.assertRaises(SystemExit) as raised:
            require_complete(rows)
        self.assertEqual(raised.exception.code, 2)
        self.assertIn("INCOMPLETE: 2/2 cases", stderr.getvalue())

    def test_incomplete_report_is_persisted_before_exit(self):
        rows = [{"error": "HTTP 500"}]
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "run.json")
            with self.assertRaises(SystemExit) as raised:
                write_report(path, rows)
            self.assertEqual(raised.exception.code, 2)
            with open(path, encoding="utf-8") as fh:
                self.assertEqual(json.load(fh), rows)

    def test_complete_report_is_written_without_exit(self):
        rows = [{"verdict": "approve"}, {"verdict": "changes", "findings": []}]
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "run.json")
            write_report(path, rows)
            with open(path, encoding="utf-8") as fh:
                self.assertEqual(json.load(fh), rows)

    def test_empty_run_is_incomplete(self):
        stderr = StringIO()
        with redirect_stderr(stderr), self.assertRaises(SystemExit) as raised:
            require_complete([])
        self.assertEqual(raised.exception.code, 2)
        self.assertIn("INCOMPLETE: 0/0 cases", stderr.getvalue())

    def test_unknown_verdict_makes_the_run_incomplete(self):
        rows = [{"verdict": "approve"}, {"verdict": "ok"}]
        self.assertEqual(incomplete_rows(rows), [rows[1]])

    def test_non_dict_row_exits_two_instead_of_crashing(self):
        rows = [{"verdict": "approve"}, 42]
        with self.assertRaises(SystemExit) as raised:
            require_complete(rows)
        self.assertEqual(raised.exception.code, 2)

    def test_save_rows_persists_partial_rows_without_the_gate(self):
        """Mid-run save after every case: an incomplete run must not raise — the crash report keeps done rows."""
        rows = [{"verdict": "approve"}, {"error": "HTTP 500"}]
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "run.json")
            save_rows(path, rows)  # no SystemExit, unlike write_report
            with open(path, encoding="utf-8") as fh:
                self.assertEqual(json.load(fh), rows)


if __name__ == "__main__":
    unittest.main()
