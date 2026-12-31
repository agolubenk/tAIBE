#!/usr/bin/env python3
"""Проверка index_rebuild.py: сборка RAG-индекса на временном хосте (TAIBE_HOST_ROOT) — Prisma, proto, REST-роуты,
правила, спеки, DONE-записи; --type перестраивает только свой срез, --clean пересоздаёт базу, повтор не дублирует.

Запуск: python3 .claude/scripts/test_index_rebuild.py
"""
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().with_name("index_rebuild.py")

PRISMA = """\
model Candidate {
  id String @id
}

enum Stage {
  NEW
}
"""
PROTO = """\
service Candidates {
  rpc GetCandidate (GetReq) returns (GetRes);
  rpc Stream (stream Req) returns (stream Res);
}
"""
CONTROLLER = """\
@Controller('candidates')
export class CandidatesController {
  @Get(':id')
  async getOne() {}
}
"""
BOOTSTRAP = """\
app.setGlobalPrefix('api/v2');
"""
RULE = """\
---
paths: []
---
## Rule one
rule body
"""
SPEC = """\
---
title: spec
---
## Spec section
spec body
"""
DONE = """\
## Module
- **TB-1 Сделать вещь** (2026-12-01) — результат
  продолжение записи
- **TB-2 Вторая вещь** (2026-12-02) — ещё результат
"""


def write(root, rel, text):
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


class IndexRebuildTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="index-rebuild-")
        self.root = Path(self.tmp.name)
        write(self.root, "apps/backend/prisma/schema.prisma", PRISMA)
        write(self.root, "packages/proto/svc.proto", PROTO)
        write(self.root, "apps/backend/src/modules/candidates/candidates.controller.ts", CONTROLLER)
        write(self.root, "apps/backend/src/app/bootstrap/bootstrap-app.ts", BOOTSTRAP)
        write(self.root, ".claude/rules/01-x.md", RULE)
        # Paths are split: docs_linkcheck.py reads a whole docs path in this file as a link.
        write(self.root, "docs/" + "specs/x.md", SPEC)
        write(self.root, "docs/" + "plans/done/mod.md", DONE)
        self.db = self.root / ".claude/rag/index.db"

    def tearDown(self):
        self.tmp.cleanup()

    def run_rebuild(self, *args):
        env = {**os.environ, "TAIBE_HOST_ROOT": str(self.root)}
        return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, env=env,
                              timeout=30)

    def rows(self, sql, params=()):
        conn = sqlite3.connect(str(self.db))
        try:
            return conn.execute(sql, params).fetchall()
        finally:
            conn.close()

    def test_full_rebuild_indexes_every_slice(self):
        r = self.run_rebuild("--clean")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        doc_ids = {row[0] for row in self.rows("SELECT doc_id FROM rag_docs")}
        done_ids = {d for d in doc_ids if d.startswith("done:")}
        self.assertEqual(len(done_ids), 2)
        self.assertEqual(doc_ids - done_ids, {
            "prisma:Candidate", "prisma:Stage",
            "proto:Candidates.GetCandidate", "proto:Candidates.Stream",
            "route:GET /api/v2/candidates/:id",
            "rule:01-x:1", "spec:x:1",
        })
        # Фронтматтер правил и спек в тело не попадает.
        bodies = [row[0] for row in self.rows("SELECT content FROM rag_docs WHERE doc_type = 'rule_chunk'")]
        self.assertTrue(bodies and all("paths:" not in b for b in bodies))
        # metadata/шапка каждого документа в rag_meta.
        self.assertEqual(self.rows("SELECT COUNT(*) FROM rag_docs d LEFT JOIN rag_meta m ON m.doc_id = d.doc_id "
                                   "WHERE m.doc_id IS NULL")[0][0], 0)

    def test_type_rebuilds_only_its_slice_and_is_idempotent(self):
        self.assertEqual(self.run_rebuild("--clean").returncode, 0)
        before = self.rows("SELECT doc_id FROM rag_docs WHERE doc_type = 'prisma_model' ORDER BY doc_id")
        write(self.root, "apps/backend/prisma/schema.prisma", "model Vacancy {\n  id String @id\n}\n")
        r = self.run_rebuild("--type", "prisma_model")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        after = self.rows("SELECT doc_id FROM rag_docs WHERE doc_type = 'prisma_model' ORDER BY doc_id")
        self.assertEqual(after, [("prisma:Vacancy",)])
        self.assertNotEqual(after, before)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM rag_docs WHERE doc_type = 'rule_chunk'")[0][0], 1)
        self.assertEqual(self.run_rebuild("--type", "prisma_model").returncode, 0)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM rag_docs WHERE doc_type = 'prisma_model'")[0][0], 1)

    def test_clean_drops_stale_rows(self):
        self.assertEqual(self.run_rebuild("--clean").returncode, 0)
        conn = sqlite3.connect(str(self.db))
        conn.execute("INSERT INTO rag_docs (doc_id, doc_type, module, title, content, metadata, tags, status) "
                     "VALUES ('bogus:1', 'spec', 'core', 'bogus', 'x', '{}', '', 'active')")
        conn.commit()
        conn.close()
        self.assertEqual(self.run_rebuild("--clean").returncode, 0)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM rag_docs WHERE doc_id = 'bogus:1'")[0][0], 0)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM rag_docs WHERE doc_id = 'prisma:Candidate'")[0][0], 1)

    def test_unknown_type_fails(self):
        r = self.run_rebuild("--type", "nope")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("nope", r.stderr)


if __name__ == "__main__":
    unittest.main()
