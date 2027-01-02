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

    def test_plain_dash_entry_without_bold_is_reported(self):
        problems = self.journal_problems("## Журнал\n- TB-1 — x (2026-12-28 · `abc1234`) — сделано #bug\n")
        self.assertEqual(len(problems), 1)
        self.assertIn("Журнал", problems[0])

    def test_entries_outside_journal_are_not_checked(self):
        self.assertEqual(self.journal_problems("## Другое\n- **x** свободный текст\n"), [])

    def test_months_go_newest_first(self):
        self.assertEqual(
            self.journal_problems(
                "## Журнал\n### 2026-12\n- **TB-1 — x** (2026-12-28 · `abc`) — y\n"
                "### 2026-11\n- **TB-2 — z** (2026-11-01 · `def`) — y\n"
            ),
            [],
        )

    def test_older_month_above_newer_month_is_reported(self):
        problems = self.journal_problems(
            "## Журнал\n### 2026-11\n- **TB-1 — x** (2026-11-01 · `abc`) — y\n"
            "### 2026-12\n- **TB-2 — z** (2026-12-01 · `def`) — y\n"
        )
        self.assertEqual(len(problems), 1)
        self.assertIn("2026-12", problems[0])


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

    def test_too_large_module_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            done = root / "docs/plans/done"
            done.mkdir(parents=True)
            module = done / "x.md"
            entry = "- **TB-1 — x** (2026-12-28 · `abc1234`) — " + "y" * 1000
            entries = "\n".join(entry for _ in range(done_index.MAX_BYTES // len(entry) + 1))
            module.write_text(f"# Закрыто · X\n> **Область:** тест.\n\n## Журнал\n{entries}\n", encoding="utf-8")
            problems = []
            with mock.patch.object(done_index, "ROOT", root), mock.patch.object(done_index, "DONE_DIR", done):
                done_index.module_row(module, problems)
            self.assertTrue(any("лимит" in p for p in problems))


class MalformedEntryTest(unittest.TestCase):
    def test_unclosed_bold_does_not_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            done = root / "docs/plans/done"
            done.mkdir(parents=True)
            module = done / "x.md"
            module.write_text(
                "# Закрыто · X\n> **Область:** тест.\n\n## Журнал\n- **TB-1 — x (2026-12-28) — y\n",
                encoding="utf-8",
            )
            problems = []
            with mock.patch.object(done_index, "ROOT", root), mock.patch.object(done_index, "DONE_DIR", done):
                row, _ = done_index.module_row(module, problems)
            self.assertIn("| [X](done/x.md) |", row)
            self.assertTrue(any("не по формату" in p for p in problems))


class TableAndGateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.done = self.root / "docs/plans/done"
        self.done.mkdir(parents=True)
        self.index = self.root / "docs/plans/DONE.md"
        (self.done / "alpha.md").write_text(
            "# Закрыто · Альфа\n> **Область:** один.\n\n## Журнал\n"
            "- **TB-1 — первая** (2026-12-01 · `aaa`) — сделано #bug\n"
            "- **OPS-2 — вторая** (2026-12-28 · `bbb`) — сделано #infra\n",
            encoding="utf-8",
        )
        (self.done / "beta.md").write_text(
            "# Закрыто · Бета\n> **Область:** два.\n\n## Журнал\n"
            "- **SE-3 — третья** (2026-11-10 · `ccc`) — сделано #decision\n",
            encoding="utf-8",
        )
        self.patches = [
            mock.patch.object(done_index, "ROOT", self.root),
            mock.patch.object(done_index, "DONE_DIR", self.done),
            mock.patch.object(done_index, "INDEX", self.index),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def check(self):
        with mock.patch.object(done_index.sys, "argv", ["done-index.py", "--check"]):
            return done_index.main()

    def write_index(self, table):
        self.index.write_text(f"# Закрытое\n\n<!-- done-index:begin -->\n{table}\n<!-- done-index:end -->\n", encoding="utf-8")

    def test_table_lists_modules_periods_and_total(self):
        rows = done_index.build_table([]).split("\n")
        self.assertTrue(rows[2].startswith("| [Альфа](done/alpha.md) | один | OPS-, TB- | 2 | 2026-12-01 … 2026-12-28 |"))
        self.assertTrue(rows[3].startswith("| [Бета](done/beta.md) | два | SE- | 1 | 2026-11-10 … 2026-11-10 |"))
        self.assertIn("| **Всего** | | | **3** | |", rows[4])

    def test_current_table_passes_and_stale_table_fails(self):
        self.write_index(done_index.build_table([]))
        self.assertEqual(self.check(), 0)
        self.write_index("| Модуль | Что внутри | ID в записях | Записей | Период |\n|---|---|---|---|---|")
        self.assertEqual(self.check(), 1)

    def test_current_table_with_broken_journal_rule_still_fails(self):
        alpha = self.done / "alpha.md"
        alpha.write_text(
            alpha.read_text(encoding="utf-8").replace(
                "- **TB-1 — первая** (2026-12-01 · `aaa`) — сделано #bug\n",
                "- **TB-1 — первая** сделано #bug\n",
            ),
            encoding="utf-8",
        )
        self.write_index(done_index.build_table([]))
        self.assertEqual(self.check(), 1)

    def test_rebuild_rewrites_the_table(self):
        self.write_index("| Модуль | Что внутри | ID в записях | Записей | Период |\n|---|---|---|---|---|")
        with mock.patch.object(done_index.sys, "argv", ["done-index.py"]):
            self.assertEqual(done_index.main(), 0)
        self.assertIn("| [Альфа](done/alpha.md)", self.index.read_text(encoding="utf-8"))
        self.assertEqual(self.check(), 0)

    def test_year_file_entries_join_the_module_row(self):
        year = self.done / "alpha"
        year.mkdir()
        (year / "2025.md").write_text(
            "# Альфа · 2025\n\n## Журнал\n### 2025-12\n"
            "- **TB-0 — старая** (2025-12-01 · `zzz`) — сделано #bug\n",
            encoding="utf-8",
        )
        rows = done_index.build_table([]).split("\n")
        self.assertTrue(rows[2].startswith("| [Альфа](done/alpha.md) | один | TB-, OPS- | 3 | 2025-12-01 … 2026-12-28 |"))
        self.assertIn("| **Всего** | | | **4** | |", rows[4])

    def test_missing_markers_is_structure_error(self):
        self.index.write_text("# Закрытое\n", encoding="utf-8")
        self.assertEqual(self.check(), 2)

    def test_year_dir_without_module_file_is_structure_error(self):
        orphan = self.done / "gamma"
        orphan.mkdir()
        (orphan / "2026.md").write_text("# Гамма\n", encoding="utf-8")
        self.write_index("")
        self.assertEqual(self.check(), 2)


if __name__ == "__main__":
    unittest.main()
