#!/usr/bin/env python3
"""test_packet.py: checks fence, log_tail and build against the packet contract. Run: python3 -I infra/local-leaves/test_packet.py"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import packet as m  # noqa: E402


class PacketTest(unittest.TestCase):
    def test_fence_keeps_text(self):
        self.assertEqual(m.fence("hello"), "```\nhello\n```")

    def test_fence_adds_newline_only_when_needed(self):
        self.assertEqual(m.fence("hello\n"), "```\nhello\n```")

    def test_fence_five_backticks(self):
        self.assertEqual(m.fence("````"), "`````\n````\n`````")

    def test_fence_with_lang(self):
        self.assertEqual(m.fence("x", "py"), "```py\nx\n```")

    def test_log_tail_last_n(self):
        self.assertEqual(m.log_tail("a\nb\nc\nd", 2), "c\nd")

    def test_log_tail_all_when_fewer(self):
        self.assertEqual(m.log_tail("a\nb", 200), "a\nb")

    def test_log_tail_zero_raises(self):
        with self.assertRaises(ValueError):
            m.log_tail("a\nb", 0)

    def test_build_main(self):
        leaf = {
            "id": "L2",
            "card": "OPS-101",
            "goal": "Fix the parser.",
            "context": [
                {"title": "Spec", "lang": "text", "text": "Use STE100."},
                {"title": "Code", "lang": "python", "text": "def f():\n    return 1"},
            ],
            "files": ["a.py", "b.py"],
            "constraints": ["Keep it fast."],
            "gate": "make test",
            "acceptance": ["Tests pass."],
            "max_answer_tokens": 4096,
            "timeout_min": 15,
        }
        expected = (
            "IDS: card=OPS-101 leaf=L2 base_sha=abc attempt=1\n\n"
            "GOAL: Fix the parser.\n\n"
            "CONTEXT:\n1. Spec:\n```text\nUse STE100.\n```\n2. Code:\n```python\ndef f():\n    return 1\n```\n\n"
            "CONSTRAINTS:\n1. Change only these files: `a.py`, `b.py`. Do not change other files.\n"
            "2. Keep it fast.\n\n"
            "ACCEPTANCE: The command `make test` runs from the repository root and exits with code 0.\n"
            "1. Tests pass.\n\n"
            "RETURN: For each file in the list of files, give its full new text in this form: a "
            "line `=== FILE: <path> ===`, then the full text of the file, then a line `=== END FILE ===`. Do not "
            "use code fences inside these blocks. Do not give a diff. After the last block, write a summary of max "
            "3 lines. Do not call tools: all data is in this packet.\n\n"
            "BUDGET: The answer has max 4096 tokens. The call has a time limit of 15 minutes.\n\n"
            "EGRESS: This packet contains only code and the task text. It contains no secrets and no personal data.\n"
        )
        self.assertEqual(m.build(leaf, "abc", 1), expected)

    def test_build_retry_last(self):
        leaf = {
            "id": "L2",
            "card": "OPS-101",
            "goal": "Fix the parser.",
            "context": [],
            "files": ["a.py"],
            "constraints": [],
            "gate": "make test",
            "acceptance": [],
            "max_answer_tokens": 4096,
            "timeout_min": 15,
        }
        retry = {"reason": "gate failed", "diff": "x", "log": "err1\nerr2"}
        result = m.build(leaf, "abc", 2, retry)
        self.assertTrue(result.startswith("IDS: card=OPS-101 leaf=L2 base_sha=abc attempt=2\n"))
        self.assertIn("RETRY: Attempt 1 failed: gate failed. Give the full new text of each file again. Fix the "
                      "cause and keep the parts that worked.\n1. Your change in attempt 1, as a diff against base_sha:\n"
                      "```diff\nx\n```\n2. The last lines of the log:\n```text\nerr1\nerr2\n```", result)
        self.assertEqual(result.split("\n\n")[-1].startswith("RETRY:"), True)

    def test_build_missing_key(self):
        leaf = {"id": "L2", "card": "OPS-101", "goal": "g", "context": [], "files": []}
        with self.assertRaises(ValueError) as ctx:
            m.build(leaf, "abc", 1)
        self.assertEqual(str(ctx.exception), "missing key: constraints")

    def test_build_attempt_zero(self):
        leaf = {
            "id": "L2", "card": "OPS-101", "goal": "g", "context": [], "files": [],
            "constraints": [], "gate": "t", "acceptance": [], "max_answer_tokens": 1, "timeout_min": 1,
        }
        with self.assertRaises(ValueError):
            m.build(leaf, "abc", 0)

    def test_build_retry_at_attempt_one(self):
        leaf = {
            "id": "L2", "card": "OPS-101", "goal": "g", "context": [], "files": [],
            "constraints": [], "gate": "t", "acceptance": [], "max_answer_tokens": 1, "timeout_min": 1,
        }
        with self.assertRaises(ValueError):
            m.build(leaf, "abc", 1, {"reason": "r", "diff": "", "log": ""})

    def test_build_empty_constraints(self):
        leaf = {
            "id": "L2", "card": "OPS-101", "goal": "g", "context": [], "files": [],
            "constraints": [], "gate": "t", "acceptance": ["ok"], "max_answer_tokens": 1, "timeout_min": 1,
        }
        result = m.build(leaf, "abc", 1)
        self.assertIn("CONSTRAINTS:\n1. Change only these files: . Do not change other files.\n", result)

    def test_build_empty_acceptance(self):
        leaf = {
            "id": "L2", "card": "OPS-101", "goal": "g", "context": [], "files": [],
            "constraints": ["c"], "gate": "t", "acceptance": [], "max_answer_tokens": 1, "timeout_min": 1,
        }
        result = m.build(leaf, "abc", 1)
        self.assertIn("ACCEPTANCE: The command `t` runs from the repository root and exits with code 0.\n", result)

    def test_build_tests_and_exact(self):
        """Spec v0.6: the tests of the contract commit are fixed, the contract formulas come as code."""
        leaf = {
            "id": "L2", "card": "OPS-101", "goal": "g", "context": [], "files": ["a.py"],
            "tests": ["test_a.py", "test_b.py"], "exact": ["age = int((now - hb) // 60)", "x = 1\ny = 2"],
            "constraints": ["c"], "gate": "t", "acceptance": [], "max_answer_tokens": 1, "timeout_min": 1,
        }
        result = m.build(leaf, "abc", 1)
        self.assertIn(
            "CONSTRAINTS:\n1. Change only these files: `a.py`. Do not change other files.\n"
            "2. Do not write tests. The tests `test_a.py`, `test_b.py` are fixed and the gate runs them. Make them "
            "pass.\n3. c\n\n"
            "EXACT: The contract gives these expressions as code. Use each one in the code exactly as it is written "
            "here. Do not write it in a different form.\n"
            "1. ```\nage = int((now - hb) // 60)\n```\n2. ```\nx = 1\ny = 2\n```\n\n"
            "ACCEPTANCE: ", result)

    def test_build_empty_tests_and_exact_change_nothing(self):
        leaf = {
            "id": "L2", "card": "OPS-101", "goal": "g", "context": [], "files": ["a.py"],
            "constraints": ["c"], "gate": "t", "acceptance": [], "max_answer_tokens": 1, "timeout_min": 1,
        }
        self.assertEqual(m.build({**leaf, "tests": [], "exact": []}, "abc", 1), m.build(leaf, "abc", 1))
        self.assertNotIn("EXACT:", m.build(leaf, "abc", 1))


if __name__ == '__main__':
    unittest.main()
