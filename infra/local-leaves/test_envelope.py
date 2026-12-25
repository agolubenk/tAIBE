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


class PrecheckTest(unittest.TestCase):
    """Spec v0.6, item 3: the SE-60 run lost 3 of 12 attempts to a missing file or code that did not compile."""

    def test_good_answer_gives_empty_reason(self):
        self.assertEqual(m.precheck({"a.py": "x = 1\n", "b.md": "( text\n"}, ["a.py", "b.md"], ["test_a.py"]), "")

    def test_test_file_in_answer(self):
        why = m.precheck({"a.py": "x = 1\n", "test_a.py": "x = 2\n"}, ["a.py"], ["test_a.py"])
        self.assertEqual(why, "the answer changes the test file test_a.py: the tests are fixed, give only the code "
                              "files")

    def test_test_file_check_comes_before_missing_file(self):
        why = m.precheck({"test_a.py": "x = (\n"}, ["a.py"], ["test_a.py"])
        self.assertTrue(why.startswith("the answer changes the test file test_a.py"), why)

    def test_missing_leaf_file(self):
        why = m.precheck({"a.py": "x = 1\n"}, ["a.py", "b.py"], [])
        self.assertEqual(why, "the answer has no block for b.py: give the full text of each file in the list")

    def test_missing_file_check_comes_before_compile(self):
        why = m.precheck({"a.py": "x = (\n"}, ["a.py", "b.py"], [])
        self.assertTrue(why.startswith("the answer has no block for b.py"), why)

    def test_syntax_error_names_file_and_line(self):
        why = m.precheck({"a.py": "x = 1\n\ndef f(:\n    pass\n"}, ["a.py"], [])
        self.assertTrue(why.startswith("a.py does not compile: SyntaxError line 3: "), why)

    def test_indentation_error_is_a_syntax_error(self):
        why = m.precheck({"a.py": "def f():\nreturn 1\n"}, ["a.py"], [])
        self.assertTrue(why.startswith("a.py does not compile: IndentationError line 2: "), why)

    def test_null_byte(self):
        why = m.precheck({"a.py": "x = 1\x00\n"}, ["a.py"], [])
        self.assertTrue(why.startswith("a.py does not compile: "), why)
        self.assertNotIn("line None", why, "OPS-112 N3: у SyntaxError без строки нет «line None»")

    def test_code_is_not_run(self):
        self.assertEqual(m.precheck({"a.py": "raise SystemExit(3)\nimport no_such_module\n"}, ["a.py"], []), "")

    def test_only_python_files_compile(self):
        self.assertEqual(m.precheck({"a.ts": "const x = (\n"}, ["a.ts"], []), "")

    def test_gate_syntax_is_3_12_not_the_host(self):
        """OPS-112 N1: синтаксис сверяется с питоном гейта (3.12), а не хоста (Mac 3.14)."""
        self.assertEqual(m.GATE_PY, (3, 12))
        self.assertEqual(m.syntax_error("x = 1\n", "a.py"), "")
        # понижение границы до 3.9 отсекает match — feature_version доходит до ast.parse
        why = m.syntax_error("match x:\n    case 1:\n        pass\n", "a.py", feature_version=(3, 9))
        self.assertTrue(why.startswith("a.py does not compile: SyntaxError line 3: "), why)

    def test_deep_nesting_is_too_deep_not_a_run_error(self):
        """OPS-112 N2: RecursionError компилятора — причина precheck, а не run_error."""
        text = "x = " + "+".join(["1"] * 100000) + "\n"
        self.assertEqual(m.precheck({"a.py": text}, ["a.py"], []), "a.py is nested too deep")
        big = "x = 1\n" * 20000
        self.assertNotEqual(m.syntax_error(big, "a.py"), "a.py is nested too deep")

    def test_unchanged_test_copy_is_dropped_not_rejected(self):
        """OPS-112 N4: копия теста, равная тексту на base, — не правка теста и не потеря попытки."""
        files = {"a.py": "x = 1\n", "test_a.py": "import a\nassert a.x == 1\n"}
        base = {"test_a.py": "import a\r\nassert a.x == 1\r\n"}
        self.assertEqual(m.drop_unchanged_tests(files, ["test_a.py"], base), {"a.py": "x = 1\n"})
        changed = {"a.py": "x = 2\n", "test_a.py": "import a\nassert a.x == 2\n"}
        self.assertEqual(m.drop_unchanged_tests(changed, ["test_a.py"], base), changed)
        self.assertEqual(m.precheck(m.drop_unchanged_tests(files, ["test_a.py"], base), ["a.py"], ["test_a.py"]), "")


if __name__ == '__main__':
    unittest.main()
