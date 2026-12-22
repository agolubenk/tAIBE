#!/usr/bin/env python3
"""limits.py: the answer limit of the author and the leaf marks (OPS-114, improvement 4).
Run: python3 -I infra/local-leaves/test_limits.py"""
import ast
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import limits  # noqa: E402

M = "  " + limits.MARK + " L1"


def first_import(src):
    return next(n for n in ast.walk(ast.parse(src)) if isinstance(n, (ast.Import, ast.ImportFrom)))


class AnswerLimitTest(unittest.TestCase):
    def test_docstring_examples(self):
        self.assertEqual(limits.answer_limit(500), 4000)
        self.assertEqual(limits.answer_limit(2000), 8000)
        self.assertEqual(limits.answer_limit(5000), 12000)
        self.assertEqual(limits.answer_limit(2000, 6000), 6000)

    def test_bounds(self):
        self.assertEqual(limits.answer_limit(0), limits.LIMIT_MIN)
        self.assertEqual(limits.answer_limit(1000), 4000)
        self.assertEqual(limits.answer_limit(1001), 4004)
        self.assertEqual(limits.answer_limit(2999), 11996)
        self.assertEqual(limits.answer_limit(3000), 12000)
        self.assertEqual(limits.answer_limit(3001), 12000)

    def test_ceiling(self):
        self.assertEqual(limits.answer_limit(100, 3000), 3000)     # a ceiling below LIMIT_MIN wins
        self.assertEqual(limits.answer_limit(5000, 20000), 12000)  # LIMIT_MAX stays the top
        self.assertEqual(limits.answer_limit(1500, 6000), 6000)
        self.assertEqual(limits.answer_limit(1400, 6000), 5600)
        self.assertIsInstance(limits.answer_limit(1234, 9000), int)


class SizeTest(unittest.TestCase):
    def test_tokens(self):
        self.assertEqual((limits.chars_tokens(3000), limits.est_tokens("x" * 3000), limits.chars_tokens(0)),
                         (1100, 1100, 0))

    def test_room_error(self):
        self.assertEqual(limits.room_error(8000, 12000), "")
        self.assertEqual(limits.room_error(9000, 12000),
                         "answer room: the files have ~9000 tokens > 8000; split the leaf")
        self.assertEqual(limits.room_error(9000, 16000), limits.room_error(9000, 12000))  # LIMIT_MAX caps the room

    def test_leaf_limit(self):
        self.assertEqual([limits.leaf_limit(500, 12000, False), limits.leaf_limit(500, 12000, True),
                          limits.leaf_limit(500, 3000, True), limits.leaf_limit(500, 20000, True),
                          limits.leaf_limit(2000, 12000, False)], [4000, 12000, 3000, 12000, 8000])


class BoundNamesTest(unittest.TestCase):
    def test_forms(self):
        cases = {
            "import os": ["os"],
            "import os.path": ["os"],
            "import a.b.c as d": ["d"],
            "import numpy as np": ["np"],
            "import os, sys": ["os", "sys"],
            "from a.b import c, d as e": ["c", "e"],
            "from . import x": ["x"],
            "from x import *": [],
        }
        for src, want in cases.items():
            with self.subTest(src=src):
                self.assertEqual(limits.bound_names(first_import(src)), want)


class UsedNamesTest(unittest.TestCase):
    def test_names_in_any_context(self):
        tree = ast.parse("import os\nimport json\nx = os.path.join('a')\ndef f():\n    y = 1\n    return y\n")
        got = limits.used_names(tree)
        self.assertTrue({"os", "x", "y"} <= got)
        self.assertNotIn("json", got)

    def test_import_names_do_not_count(self):
        self.assertEqual(limits.used_names(ast.parse("import os\nfrom a import b as c\n")), set())

    def test_all_at_module_level(self):
        self.assertIn("sep", limits.used_names(ast.parse("from os import sep\n__all__ = ['sep']\n")))
        self.assertIn("sep", limits.used_names(ast.parse("from os import sep\n__all__ = ('sep',)\n")))

    def test_all_in_a_function_and_other_strings(self):
        got = limits.used_names(ast.parse("from os import sep\ndef f():\n    __all__ = ['sep']\nz = 'sep'\n"))
        self.assertNotIn("sep", got)


class StripMarksTest(unittest.TestCase):
    def test_used_import_loses_the_mark(self):
        src = "import ast" + M + "\n\nast.parse('')\n"
        self.assertEqual(limits.strip_marks(src), "import ast\n\nast.parse('')\n")

    def test_unused_import_keeps_the_mark(self):
        src = "import ast" + M + "\nimport re" + M + "\n\nast.parse('')\n"
        self.assertEqual(limits.strip_marks(src), "import ast\nimport re" + M + "\n\nast.parse('')\n")

    def test_partly_used_from_import_keeps_the_mark(self):
        src = "from os import path, sep" + M + "\nprint(path)\n"
        self.assertEqual(limits.strip_marks(src), src)

    def test_star_import_keeps_the_mark(self):
        src = "from os import *" + M + "\nprint(sep)\n"
        self.assertEqual(limits.strip_marks(src), src)

    def test_all_makes_the_import_used(self):
        src = "from os import sep" + M + "\n__all__ = ['sep']\n"
        self.assertEqual(limits.strip_marks(src), "from os import sep\n__all__ = ['sep']\n")

    def test_multiline_import_mark_on_first_line(self):
        src = "from os import (" + M + "\n    path,\n)\npath.join('a')\n"
        self.assertEqual(limits.strip_marks(src), "from os import (\n    path,\n)\npath.join('a')\n")

    def test_import_inside_a_function(self):
        src = "def f():\n    import json" + M + "\n    return json.dumps(1)\n"
        self.assertEqual(limits.strip_marks(src), "def f():\n    import json\n    return json.dumps(1)\n")

    def test_mark_on_a_line_that_is_not_an_import(self):
        src = "x = 1" + M + "\nprint(x)\n"
        self.assertEqual(limits.strip_marks(src), src)

    def test_other_noqa_comments_stay(self):
        src = "import os  # noqa: E402\nimport re" + M + "\nos.sep\nre.I\n"
        self.assertEqual(limits.strip_marks(src), "import os  # noqa: E402\nimport re\nos.sep\nre.I\n")

    def test_no_final_newline(self):
        src = "import re  " + limits.MARK + " L2\nre.compile('x')"
        self.assertEqual(limits.strip_marks(src), "import re\nre.compile('x')")

    def test_crlf_line_endings_stay(self):
        src = "import re" + M + "\r\nre.compile('x')\r\n"
        self.assertEqual(limits.strip_marks(src), "import re\r\nre.compile('x')\r\n")

    def test_text_that_does_not_parse(self):
        src = "import re" + M + "\ndef (:\n"
        self.assertEqual(limits.strip_marks(src), src)

    def test_idempotent(self):
        src = "import ast" + M + "\nimport re" + M + "\nast.parse('')\n"
        once = limits.strip_marks(src)
        self.assertEqual(limits.strip_marks(once), once)

    def test_no_marks_no_change(self):
        src = "import os\n\nprint(os.sep)\n"
        self.assertEqual(limits.strip_marks(src), src)


if __name__ == "__main__":
    unittest.main()
