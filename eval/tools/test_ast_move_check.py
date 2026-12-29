#!/usr/bin/env python3
"""Тесты ast_move_check.py: перенос функции без правок проходит, правка — нет."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import ast_move_check as M  # noqa: E402


class AstMoveCheckTest(unittest.TestCase):
    def test_moved_function_with_new_line_numbers_passes(self):
        old = "def a():\n    return 1\n\ndef b():\n    return 2\n"
        new = "# header\n\n\ndef b():\n    return 2\n"
        ok, lines = M.compare(old, new)
        self.assertTrue(ok, lines)
        self.assertIn("совпало: 1", lines[0])
        self.assertIn("только в старом: a", lines[1])

    def test_changed_body_fails(self):
        ok, lines = M.compare("def a():\n    return 1\n", "def a():\n    return 2\n")
        self.assertFalse(ok)
        self.assertIn("изменено: a", lines[-1])

    def test_class_methods_are_compared(self):
        old = "class C:\n    def m(self):\n        return 1\n"
        new = "class C:\n    def m(self):\n        return 1\n\n    def n(self):\n        return 2\n"
        ok, lines = M.compare(old, new)
        self.assertFalse(ok)
        self.assertIn("изменено: C (", lines[-1])
        self.assertIn("совпало: 1", lines[0])

    def test_no_shared_definitions_is_not_a_move(self):
        ok, lines = M.compare("def a():\n    return 1\n", "def b():\n    return 2\n")
        self.assertFalse(ok)
        self.assertIn("совпало: 0", lines[0])
        self.assertIn("переноса нет", lines[-1])

    def test_cli_exit_codes(self):
        import io
        import tempfile
        from contextlib import redirect_stdout
        with tempfile.TemporaryDirectory() as d:
            a, b = os.path.join(d, "a.py"), os.path.join(d, "b.py")
            with open(a, "w") as f:
                f.write("def x():\n    return 1\n")
            with open(b, "w") as f:
                f.write("def x():\n    return 1\n")
            with redirect_stdout(io.StringIO()):
                self.assertEqual(M.main(["ast-move-check.py", a, b]), 0)
            with open(b, "w") as f:
                f.write("def x():\n    return 2\n")
            with redirect_stdout(io.StringIO()):
                self.assertEqual(M.main(["ast-move-check.py", a, b]), 1)
            with open(b, "w") as f:
                f.write("def y():\n    return 1\n")
            with redirect_stdout(io.StringIO()):
                self.assertEqual(M.main(["ast-move-check.py", a, b]), 1)


if __name__ == "__main__":
    unittest.main()
