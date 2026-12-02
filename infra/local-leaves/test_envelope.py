#!/usr/bin/env python3
"""test_envelope.py: the facts extract_files and outside must satisfy. Run: python3 -I infra/local-leaves/test_envelope.py"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import envelope as m  # noqa: E402


class EnvelopeTest(unittest.TestCase):
    def test_two_files_in_order(self):
        answer = (
            "=== FILE: a.py ===\nhello\n=== END FILE ===\n"
            "=== FILE: b.py ===\nworld\n=== END FILE ===\n"
        )
        self.assertEqual(
            m.extract_files(answer),
            {"a.py": "hello\n", "b.py": "world\n"},
        )

    def test_end_with_path_closes_only_same_path(self):
        answer = "=== FILE: a.py ===\nx\n=== END FILE: a.py ===\n"
        self.assertEqual(m.extract_files(answer), {"a.py": "x\n"})

    def test_end_with_wrong_path_does_not_close(self):
        answer = "=== FILE: a.py ===\nx\n=== END FILE: b.py ===\n"
        with self.assertRaises(m.BadAnswer) as ctx:
            m.extract_files(answer)
        self.assertEqual(str(ctx.exception), "unclosed file block: a.py")

    def test_removes_code_fence_lines(self):
        answer = "=== FILE: a.py ===\n```python\nprint(1)\n```\n=== END FILE ===\n"
        self.assertEqual(m.extract_files(answer), {"a.py": "print(1)\n"})

    def test_keeps_middle_fence(self):
        answer = "=== FILE: a.md ===\n# Title\n```python\nprint(1)\n```\nend\n=== END FILE ===\n"
        self.assertEqual(m.extract_files(answer), {"a.md": "# Title\n```python\nprint(1)\n```\nend\n"})

    def test_trailing_spaces_on_marker_lines(self):
        answer = "=== FILE: a.py ===  \n```python\nx = 1\n```  \n=== END FILE ===   \n"
        self.assertEqual(m.extract_files(answer), {"a.py": "x = 1\n"})

    def test_summary_before_and_after_ignored(self):
        answer = "notes\n=== FILE: a.py ===\nx\n=== END FILE ===\nmore notes\n"
        self.assertEqual(m.extract_files(answer), {"a.py": "x\n"})

    def test_no_file_block(self):
        with self.assertRaises(m.BadAnswer) as ctx:
            m.extract_files("just text")
        self.assertEqual(str(ctx.exception), "no file block")

    def test_unclosed_block(self):
        with self.assertRaises(m.BadAnswer) as ctx:
            m.extract_files("=== FILE: a.py ===\nx\n")
        self.assertEqual(str(ctx.exception), "unclosed file block: a.py")

    def test_duplicate_file(self):
        answer = "=== FILE: a.py ===\nx\n=== END FILE ===\n=== FILE: a.py ===\ny\n=== END FILE ===\n"
        with self.assertRaises(m.BadAnswer) as ctx:
            m.extract_files(answer)
        self.assertEqual(str(ctx.exception), "duplicate file: a.py")

    def test_empty_path(self):
        with self.assertRaises(m.BadAnswer) as ctx:
            m.extract_files("=== FILE:  ===\nx\n=== END FILE ===\n")
        self.assertEqual(str(ctx.exception), "empty path")

    def test_unsafe_absolute_path(self):
        with self.assertRaises(m.BadAnswer) as ctx:
            m.extract_files("=== FILE: /etc/x ===\nx\n=== END FILE ===\n")
        self.assertEqual(str(ctx.exception), "unsafe path: /etc/x")

    def test_unsafe_relative_dotdot(self):
        with self.assertRaises(m.BadAnswer) as ctx:
            m.extract_files("=== FILE: ../x ===\nx\n=== END FILE ===\n")
        self.assertEqual(str(ctx.exception), "unsafe path: ../x")

    def test_empty_body(self):
        self.assertEqual(m.extract_files("=== FILE: a.py ===\n=== END FILE ===\n"), {"a.py": "\n"})

    def test_outside_sorted(self):
        self.assertEqual(m.outside(["b.py", "a.py", "c.py"], ["a.py"]), ["b.py", "c.py"])

    def test_outside_all_allowed(self):
        self.assertEqual(m.outside(["a.py", "b.py"], ["a.py", "b.py"]), [])


if __name__ == '__main__':
    unittest.main()
