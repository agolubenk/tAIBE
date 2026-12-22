#!/usr/bin/env python3
"""Tests of review_post.py without gh: comment text, critical as major, mentions, rerun without duplicates."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import review_post as rp  # noqa: E402

HEAD = "a" * 40
LENS = {"status": "ok", "verdict": "changes", "seconds": 12, "findings": [
    {"severity": "critical", "where": "x.py:1", "scenario": "key leaks to @someone", "fix": "drop <b>it</b>"},
    {"severity": "major", "where": "x.py:2", "scenario": "s2", "fix": "f2"},
    {"severity": "minor", "where": "x.py:3", "scenario": "s3", "fix": "f3"},
    {"severity": "major", "where": "x.py:2", "scenario": "s2", "fix": "dup"}]}


class BodyTest(unittest.TestCase):
    def test_critical_counts_as_major_and_text_is_safe(self):
        word, n_major, n_minor, text = rp.body("корректность", LENS, "tAIBE:pr-1", HEAD)
        self.assertEqual((word, n_major, n_minor), ("changes", 2, 1))
        self.assertTrue(text.startswith(f"Линза GLM корректность (цепочка review_chain, run `tAIBE:pr-1`): changes на {HEAD}"))
        self.assertIn("**critical**", text)
        self.assertNotIn("@someone", text)
        self.assertNotIn("<b>", text)

    def test_accept_without_findings(self):
        _, _, _, text = rp.body("ресурсы", {"status": "ok", "verdict": "accept", "findings": []}, "r", HEAD)
        self.assertIn("Находок нет.", text)


class MainTest(unittest.TestCase):
    def run_main(self, report, head2, have=(), rc=0):
        calls = []
        rp.posted_lines = lambda repo, pr: None if have is None else set(have)
        rp.gh = lambda args, text="": (calls.append(args) or (rc, "", "boom"))
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "r.json")
            with open(path, "w", encoding="utf-8") as fh:
                json.dump(report, fh)
            from io import StringIO
            out, old = StringIO(), sys.stdout
            sys.stdout = out
            try:
                rp.main(["o/tAIBE", "1", HEAD, head2, path])
            finally:
                sys.stdout = old
        return out.getvalue(), calls

    def test_head_unknown_or_moved_posts_nothing(self):
        line, calls = self.run_main({"l": LENS}, "")
        self.assertIn("неизвестна", line)
        self.assertEqual(calls, [])
        line, calls = self.run_main({"l": LENS}, "b" * 40)
        self.assertIn("сменилась", line)
        self.assertEqual(calls, [])

    def test_rerun_skips_posted_lens(self):
        have = [rp.first_line("l", "changes", "tAIBE:pr-1", HEAD)]
        line, calls = self.run_main({"l": LENS, "m": {**LENS, "verdict": "accept", "findings": []}}, HEAD, have)
        self.assertEqual(len(calls), 1)
        self.assertIn("уже было", line)
        self.assertTrue(line.split(": ", 1)[1].startswith("posted"))

    def test_failed_post_is_partial(self):
        line, _ = self.run_main({"l": LENS}, HEAD, rc=1)
        self.assertIn("partial", line)
        self.assertIn("НЕ ВЫЛОЖЕНО: boom", line)

    def test_one_lens_not_passed_is_partial(self):
        line, calls = self.run_main({"l": LENS, "m": {"status": "partial"}}, HEAD)
        self.assertEqual(len(calls), 1)  # the passed lens is posted
        self.assertTrue(line.split(": ", 1)[1].startswith("partial"))  # but the PR is rebuilt by the batch
        self.assertIn("m=partial", line)

    def test_comments_not_read_posts_nothing(self):
        line, calls = self.run_main({"l": LENS}, HEAD, have=None)
        self.assertEqual(calls, [])
        self.assertIn("partial", line)
        self.assertIn("не прочитаны", line)

    def test_no_lens_passed_is_partial(self):
        line, calls = self.run_main({"l": {"status": "partial"}}, HEAD)
        self.assertIn("partial -", line)
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main(verbosity=1)
