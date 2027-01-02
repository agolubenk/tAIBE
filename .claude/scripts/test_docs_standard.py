#!/usr/bin/env python3
"""docs_standard.py: баннер статуса с ISO-датой у каждой спеки. Run: python3 -I .claude/scripts/test_docs_standard.py"""
import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("docs_standard", pathlib.Path(__file__).with_name("docs_standard.py"))
docs_standard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(docs_standard)


class BannerTest(unittest.TestCase):
    def check(self, body):
        return docs_standard.banner_problem(body.split("\n"))

    def test_valid_banner_passes(self):
        self.assertIsNone(self.check("# Спека\n\n> **Статус (2027-01-02):** ✅ сверено с кодом.\n"))

    def test_missing_banner_is_reported(self):
        self.assertIn("баннер", self.check("# Спека\n\nТекст.\n"))

    def test_banner_after_the_head_is_reported(self):
        body = "# Спека\n" + "\n" * docs_standard.HEAD_LINES + "> **Статус (2027-01-02):** x\n"
        self.assertIn("баннер", self.check(body))

    def test_non_iso_date_is_reported(self):
        self.assertIn("ISO", self.check("# Спека\n\n> **Статус (02.01.2027):** x\n"))

    def test_template_placeholder_is_not_a_valid_date(self):
        self.assertIn("ISO", self.check("# Спека\n\n> **Статус (YYYY-MM-DD):** x\n"))


class ScanTest(unittest.TestCase):
    def test_claude_md_is_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            specs = root / "docs/specs"
            specs.mkdir(parents=True)
            (specs / "CLAUDE.md").write_text("# Роль\n", encoding="utf-8")
            (specs / "a.md").write_text("# A\n\n> **Статус (2027-01-02):** x\n", encoding="utf-8")
            self.assertEqual(docs_standard.problems(specs, root), [])

    def test_missing_banner_names_the_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            specs = root / "docs/specs"
            specs.mkdir(parents=True)
            (specs / "a.md").write_text("# A\n\nТекст.\n", encoding="utf-8")
            found = docs_standard.problems(specs, root)
            self.assertEqual(len(found), 1)
            self.assertIn("docs/specs/" + "a.md", found[0])

    def test_repository_specs_pass(self):
        self.assertEqual(docs_standard.problems(), [])


if __name__ == "__main__":
    unittest.main()
