# -*- coding: utf-8 -*-
"""The journal file of the Nerve: a line that is valid JSON but not an object (a hand edit, a merge accident) is
skipped like a broken line — one bad line must not stop the daemon or a tap.
python3 -I -m unittest discover -s eval/nerve -p 'test_journal.py'"""
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import journal  # noqa: E402


class JournalTest(unittest.TestCase):
    def test_a_non_object_line_is_skipped(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "journal.jsonl")
            rec = {"seq": 1, "ts": "2026-12-30T08:00:00+00:00", "key": "k", "kind": "assign",
                   "class": journal.DIGEST, "to": ["coord"], "text": "x", "src": "manual"}
            with open(path, "w", encoding="utf-8") as f:
                f.write('[]\n"text"\n42\nnull\n' + json.dumps(rec, ensure_ascii=False) + "\n")
            records, _ = journal.read_from(path, 0)
            self.assertEqual([r["seq"] for r in records], [1])
            j = journal.Journal(path)
            self.assertEqual((j.seq, sorted(j.keys)), (1, ["k"]))


if __name__ == "__main__":
    unittest.main()
