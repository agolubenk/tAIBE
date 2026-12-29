"""Unit tests for the GLM review helpers (no network, no GLM calls)."""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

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


class StartReviewTest(unittest.TestCase):
    def test_start_review_uses_glm_backend_under_quota_and_closes_log(self):
        root = tempfile.mkdtemp(prefix="conveyor-start-")
        out_path = os.path.join(root, "out.json")
        log_path = os.path.join(root, "pr.log")
        fake_proc = mock.Mock(pid=777)
        with mock.patch.object(review.subprocess, "Popen", return_value=fake_proc) as popen:
            proc = review.start_review({"repo": "agolubenk/taibe"}, root, 7, out_path, 1234,
                                       log_path=log_path, env={"PATH": "/usr/bin"})
        self.assertIs(proc, fake_proc)
        cmd = popen.call_args[0][0]
        self.assertIn("run", cmd)
        self.assertIn("--backend", cmd)
        self.assertEqual(cmd[cmd.index("--backend") + 1], "glm")
        self.assertNotIn("owui", cmd)
        self.assertIn("glm_quota.py", " ".join(cmd))
        self.assertIn("glm_pr_review.py", " ".join(cmd))
        self.assertEqual(cmd[cmd.index("--label") + 1], "conveyor-pr-7")
        self.assertEqual(cmd[cmd.index("--repo") + 1], "agolubenk/taibe")
        kwargs = popen.call_args[1]
        self.assertTrue(kwargs["stdout"].closed)
        self.assertEqual(kwargs["env"]["TAIBE_HOST_ROOT"], root)


class QuotaTest(unittest.TestCase):
    def test_missing_script(self):
        ok, reason = review.quota_can(tempfile.mkdtemp(prefix="conveyor-q-"), 1000)
        self.assertFalse(ok)
        self.assertIn("glm_quota", reason)


if __name__ == "__main__":
    unittest.main()
