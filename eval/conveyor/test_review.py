"""Unit tests for the GLM review helpers (no network, no GLM calls)."""
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import review  # noqa: E402


def write_report(data):
    path = os.path.join(tempfile.mkdtemp(prefix="conveyor-rev-"), "out.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    return path


class VerdictTest(unittest.TestCase):
    def test_accept(self):
        path = write_report({"_meta": {"backend": "glm", "not_passed": []},
                             "корректность": {"parts": [{"ok": True, "verdict": "accept"}], "findings": []}})
        verdict, summary = review.read_verdict(path)
        self.assertEqual(verdict, "accept")
        self.assertIn("ревью GLM", summary)

    def test_fail_with_findings(self):
        path = write_report({"_meta": {"backend": "glm", "not_passed": []},
                             "ресурсы": {"parts": [{"ok": True, "verdict": "fail"}],
                                        "findings": [{"severity": "high", "where": "a.py:1", "scenario": "гонка", "fix": "лок"}]}})
        verdict, summary = review.read_verdict(path)
        self.assertEqual(verdict, "fail")
        self.assertIn("high", summary)
        self.assertIn("a.py:1", summary)

    def test_incomplete(self):
        path = write_report({"_meta": {"backend": "glm", "not_passed": ["линза (весь дифф)"]},
                             "линза": {"parts": [{"ok": False, "verdict": None}], "findings": []}})
        verdict, _ = review.read_verdict(path)
        self.assertEqual(verdict, "incomplete")

    def test_missing_or_broken(self):
        self.assertEqual(review.read_verdict("/nonexistent/out.json")[0], "unknown")
        path = os.path.join(tempfile.mkdtemp(prefix="conveyor-rev-"), "out.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write("not json")
        self.assertEqual(review.read_verdict(path)[0], "unknown")


class QuotaTest(unittest.TestCase):
    def test_missing_script(self):
        ok, reason = review.quota_can(tempfile.mkdtemp(prefix="conveyor-q-"), 1000)
        self.assertFalse(ok)
        self.assertIn("glm_quota", reason)


if __name__ == "__main__":
    unittest.main()
