import importlib.util
import pathlib
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("done_index", pathlib.Path(__file__).with_name("done-index.py"))
done_index = importlib.util.module_from_spec(spec)
spec.loader.exec_module(done_index)


class TagTest(unittest.TestCase):
    def test_brand_inside_word_is_not_a_tag(self):
        self.assertEqual(done_index.TAG.findall("Lav[A]eon"), [])

    def test_real_tags_still_found(self):
        self.assertEqual(done_index.TAG.findall("[FAB] и [ONB-WS]"), ["FAB", "ONB-WS"])


class JournalFormatTest(unittest.TestCase):
    def journal_problems(self, body):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            done = root / "docs/plans/done"
            done.mkdir(parents=True)
            path = done / "x.md"
            path.write_text(body, encoding="utf-8")
            with mock.patch.object(done_index, "ROOT", root), mock.patch.object(done_index, "DONE_DIR", done):
                return done_index.journal_problems(path)

    def test_valid_entry_passes(self):
        self.assertEqual(
            self.journal_problems("## Журнал\n- **TB-1 — x** (2026-12-28 · `abc1234` · ЗАДАЧИ-1) — сделано #bug\n"),
            [],
        )

    def test_malformed_entry_is_reported(self):
        problems = self.journal_problems("## Журнал\n- **TB-1 — x** сделано\n")
        self.assertEqual(len(problems), 1)
        self.assertIn("Журнал", problems[0])

    def test_entries_outside_journal_are_not_checked(self):
        self.assertEqual(self.journal_problems("## Другое\n- **x** свободный текст\n"), [])


class ModuleLimitTest(unittest.TestCase):
    def test_too_many_entries_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            done = root / "docs/plans/done"
            done.mkdir(parents=True)
            module = done / "x.md"
            entries = "\n".join(f"- **TB-{i} — x** (2026-12-28 · `abc1234`) — y" for i in range(done_index.MAX_ENTRIES + 1))
            module.write_text(f"# Закрыто · X\n> **Область:** тест.\n\n## Журнал\n{entries}\n", encoding="utf-8")
            problems = []
            with mock.patch.object(done_index, "ROOT", root), mock.patch.object(done_index, "DONE_DIR", done):
                done_index.module_row(module, problems)
            self.assertTrue(any("лимит" in p for p in problems))


if __name__ == "__main__":
    unittest.main()
