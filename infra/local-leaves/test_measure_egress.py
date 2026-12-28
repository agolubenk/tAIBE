#!/usr/bin/env python3
"""measure_egress.py: типовой пакет из деревьев, оверхед egress.scan, ложные срабатывания по тексту репозитория.
Run: python3 -I infra/local-leaves/test_measure_egress.py"""
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import measure_egress as m  # noqa: E402


class MeasureEgressTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        os.makedirs(os.path.join(self.root, "infra", "local-leaves", "trees"))
        os.makedirs(os.path.join(self.root, "src"))
        self.write("src/clean.py", "def total(u):\n    return u.get('n', 0)\n")
        self.write("src/contact.md", "a\ncontact: ivan.petrov@mail.ru\n")
        self.write("infra/local-leaves/trees/T-1.json", json.dumps({"leaves": [
            {"id": "L1", "context": [{"path": "src/clean.py"}]},
            {"id": "L2", "context": [{"path": "src/clean.py"}, {"title": "text", "text": "inline"}]}]}))

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, rel, text):
        with open(os.path.join(self.root, rel), "w", encoding="utf-8") as fh:
            fh.write(text)

    def test_packet_text_takes_the_context_files_of_the_trees(self):
        self.assertEqual(m.context_paths(self.root), ["src/clean.py"])
        self.assertEqual(m.packet_text(self.root), "def total(u):\n    return u.get('n', 0)\n")

    def test_missing_context_file_does_not_break_the_packet(self):
        os.remove(os.path.join(self.root, "src/clean.py"))
        self.assertEqual(m.packet_text(self.root), "")

    def test_overhead_reports_size_runs_and_time(self):
        out = m.overhead("x = 1\n", runs=3)
        self.assertEqual(out["bytes"], 6)
        self.assertEqual(out["runs"], 3)
        self.assertGreaterEqual(out["median_ms"], 0)
        self.assertEqual(out["findings"], 0)

    def test_false_positives_count_flagged_files_and_kinds(self):
        out = m.false_positives(self.root)
        self.assertEqual(out["files"], 3)
        self.assertEqual(out["flagged_files"], 1)
        self.assertEqual(out["flagged_lines"], 1)
        self.assertEqual(out["kinds"], {"e-mail": 1})
        self.assertEqual(out["top"][0][0], os.path.join("src", "contact.md"))

    def test_kind_of_drops_the_line_number(self):
        self.assertEqual(m.kind_of("line 3: e-mail"), "e-mail")
        self.assertEqual(m.kind_of("line 12: secret openai-key"), "secret openai-key")

    def test_json_mode_prints_both_parts(self):
        import io
        from contextlib import redirect_stdout
        buf = io.StringIO()
        with redirect_stdout(buf):
            self.assertEqual(m.main(["--root", self.root, "--runs", "1", "--json"]), 0)
        out = json.loads(buf.getvalue())
        self.assertEqual(out["packet"]["findings"], 0)
        self.assertEqual(out["repo"]["flagged_files"], 1)


if __name__ == "__main__":
    unittest.main()
