#!/usr/bin/env python3
"""rag_query.py — CLI-поиск по RAG-индексу: пустой/битый индекс, stale-предупреждения, --no-log.

Запуск: python3 -I .claude/scripts/test_rag_query.py  (exit 1 при расхождении).
Скрипт исполняется подпроцессом в temp-хосте (TAIBE_HOST_ROOT), сеть выключена (DAMS_GLM=off).
"""
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "rag_query.py"
sys.path.insert(0, str(HERE))

from index_rebuild import SCHEMA  # noqa: E402


def make_root(tmp, with_db=True):
    root = Path(tmp).resolve()
    (root / ".claude/rag").mkdir(parents=True, exist_ok=True)
    if with_db:
        conn = sqlite3.connect(str(root / ".claude/rag/index.db"))
        conn.executescript(SCHEMA)
        conn.commit()
        conn.close()
    return root


def add_doc(root, doc_id, title, content, status="active", doc_type="rule_chunk", module="core"):
    conn = sqlite3.connect(str(root / ".claude/rag/index.db"))
    conn.execute(
        "INSERT INTO rag_docs (doc_id, doc_type, module, title, content, metadata, tags, status) "
        "VALUES (?, ?, ?, ?, ?, '{}', '', ?)", (doc_id, doc_type, module, title, content, status))
    conn.execute("INSERT OR REPLACE INTO rag_meta (doc_id, doc_type, file_path) VALUES (?, ?, ?)",
                 (doc_id, doc_type, doc_id + ".md"))
    conn.commit()
    conn.close()


def run(root, *args):
    env = {**os.environ, "TAIBE_HOST_ROOT": str(root), "DAMS_GLM": "off"}
    return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True,
                          env=env, timeout=60)


def query_log(root):
    conn = sqlite3.connect(str(root / ".claude/rag/index.db"))
    rows = conn.execute("SELECT query, source, session_id FROM rag_query_log").fetchall()
    conn.close()
    return rows


class RagQueryTest(unittest.TestCase):
    def test_missing_index_says_how_to_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp, with_db=False)
            got = run(root, "felling contract")
            self.assertEqual(got.returncode, 0, got.stderr)
            self.assertIn("Индекс не найден", got.stdout)
            self.assertIn("index_rebuild.py", got.stdout)

    def test_found_doc_prints_row_and_logs_query(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            add_doc(root, "rule:felling:1", "Felling contract", "felled trees are read only")
            got = run(root, "felling contract")
            self.assertEqual(got.returncode, 0, got.stderr)
            self.assertIn("[rule_chunk|core] rule:felling:1", got.stdout)
            self.assertIn("Felling contract", got.stdout)
            self.assertIn("rule:felling:1.md", got.stdout)
            self.assertEqual(query_log(root), [("felling contract", "cli", "cli")])

    def test_no_log_keeps_index_read_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            add_doc(root, "rule:felling:1", "Felling contract", "felled trees are read only")
            got = run(root, "felling contract", "--no-log")
            self.assertEqual(got.returncode, 0, got.stderr)
            self.assertIn("rule:felling:1", got.stdout)
            self.assertEqual(query_log(root), [])

    def test_full_prints_document_body(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            add_doc(root, "rule:felling:1", "Felling contract", "felled trees are read only")
            got = run(root, "felling contract", "--full", "--no-log")
            self.assertIn("felled trees are read only", got.stdout)

    def test_stale_row_is_marked_and_warned(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            add_doc(root, "rule:felling:1", "Felling contract", "felled trees are read only", status="stale")
            got = run(root, "felling contract", "--no-log")
            self.assertEqual(got.returncode, 0, got.stderr)
            self.assertIn("индекс устарел", got.stdout)
            self.assertIn("[rule_chunk|core] [stale] rule:felling:1", got.stdout)

    def test_no_match_is_not_a_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            add_doc(root, "rule:felling:1", "Felling contract", "felled trees are read only")
            got = run(root, "parachute packing", "--no-log")
            self.assertEqual(got.returncode, 0, got.stderr)
            self.assertIn("Ничего не найдено", got.stdout)

    def test_broken_index_is_a_failure_not_an_empty_answer(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp, with_db=False)
            sqlite3.connect(str(root / ".claude/rag/index.db")).close()  # файл есть, таблиц нет
            got = run(root, "felling contract")
            self.assertEqual(got.returncode, 2, got.stderr)
            self.assertIn("Индекс не ответил", got.stdout)
            self.assertIn("no such table", got.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
