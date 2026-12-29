#!/usr/bin/env python3
"""DAMS-хуки: post-tool-use (stale + дедуп подсказки), stop-dams-reindex (авто-rebuild и его отказ),
post-session (разбор transcript → session/latest.md). До этого тестов не было — ключевое поведение
DAMS (инвалидация → подсказка → пересборка) держалось без проверки.

Запуск: python3 -I .claude/hooks/test_dams_hooks.py  (exit 1 при расхождении).
Хуки исполняются подпроцессом в temp-хосте (TAIBE_HOST_ROOT), сеть выключена (DAMS_GLM=off).
"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HOOKS = Path(__file__).resolve().parent
SCRIPTS = HOOKS.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))

from index_rebuild import SCHEMA  # noqa: E402


def run_hook(name, payload, root):
    env = {**os.environ, "TAIBE_HOST_ROOT": str(root), "DAMS_GLM": "off"}
    return subprocess.run(
        [sys.executable, str(HOOKS / name)],
        input=payload if isinstance(payload, str) else json.dumps(payload),
        capture_output=True, text=True, env=env, timeout=60,
    )


def make_root(tmp, with_db=True):
    root = Path(tmp).resolve()
    (root / ".claude" / "rag").mkdir(parents=True, exist_ok=True)
    (root / ".claude" / "memory" / "session").mkdir(parents=True, exist_ok=True)
    (root / ".claude" / "rules").mkdir(parents=True, exist_ok=True)
    if with_db:
        conn = sqlite3.connect(str(root / ".claude/rag/index.db"))
        conn.executescript(SCHEMA)
        conn.commit()
        conn.close()
    return root


def add_doc(root, doc_id, doc_type, file_path, status="active", title="T", content="c"):
    conn = sqlite3.connect(str(root / ".claude/rag/index.db"))
    conn.execute(
        "INSERT INTO rag_docs (doc_id, doc_type, module, title, content, metadata, tags, status) "
        "VALUES (?, ?, 'core', ?, ?, '{}', '', ?)", (doc_id, doc_type, title, content, status))
    conn.execute("INSERT OR REPLACE INTO rag_meta (doc_id, doc_type, file_path) VALUES (?, ?, ?)",
                 (doc_id, doc_type, file_path))
    conn.commit()
    conn.close()


def statuses(root):
    conn = sqlite3.connect(str(root / ".claude/rag/index.db"))
    rows = dict(conn.execute("SELECT doc_id, status FROM rag_docs").fetchall())
    conn.close()
    return rows


SPEC_THING = "docs" + "/specs/" + "thing.md"
SPEC_A = "docs" + "/specs/" + "a.md"
DOC_X = "docs" + "/x.ts"


class PostToolUseTest(unittest.TestCase):
    def test_marks_mapped_file_stale_and_hints_rebuild_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            add_doc(root, "spec:thing:0", "spec", SPEC_THING)
            payload = {"tool_name": "Write", "session_id": "s1",
                       "tool_input": {"file_path": str(root / SPEC_THING)}}
            first = run_hook("post-tool-use.py", payload, root)
            self.assertEqual(first.returncode, 0, first.stderr)
            out = json.loads(first.stdout)["hookSpecificOutput"]["additionalContext"]
            self.assertIn(SPEC_THING, out)
            self.assertIn("index_rebuild.py --type spec", out)
            self.assertEqual(statuses(root)["spec:thing:0"], "stale")
            # повторная правка того же файла: записей уже нет в active, подсказка дедуплицируется
            second = run_hook("post-tool-use.py", payload, root)
            self.assertEqual(second.stdout.strip(), "")

    def test_rules_file_maps_to_rule_chunk(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            add_doc(root, "rule:x:1", "rule_chunk", ".claude/rules/x.md")
            payload = {"tool_name": "Edit", "session_id": "s2",
                       "tool_input": {"file_path": str(root / ".claude/rules/x.md")}}
            got = run_hook("post-tool-use.py", payload, root)
            out = json.loads(got.stdout)["hookSpecificOutput"]["additionalContext"]
            self.assertIn("--type rule_chunk", out)
            self.assertEqual(statuses(root)["rule:x:1"], "stale")

    def test_unmapped_file_and_missing_index_silent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            payload = {"tool_name": "Write", "session_id": "s3",
                       "tool_input": {"file_path": str(root / "src/app.ts")}}
            self.assertEqual(run_hook("post-tool-use.py", payload, root).stdout.strip(), "")
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp, with_db=False)
            payload = {"tool_name": "Write", "session_id": "s4",
                       "tool_input": {"file_path": str(root / SPEC_THING)}}
            self.assertEqual(run_hook("post-tool-use.py", payload, root).stdout.strip(), "")


class PostToolUseLintTest(unittest.TestCase):
    def _shim(self, tmp, body):
        bin_dir = Path(tmp) / "bin"
        bin_dir.mkdir(exist_ok=True)
        npx = bin_dir / "npx"
        npx.write_text("#!/bin/sh\n" + body + "\n", encoding="utf-8")
        npx.chmod(0o755)
        return bin_dir

    def test_lint_problems_become_hint(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            (root / "apps/backend").mkdir(parents=True)
            bin_dir = self._shim(tmp, 'echo "1:1 error no-unused-vars"\nexit 1')
            env_backup = os.environ.get("PATH", "")
            payload = {"tool_name": "Edit",
                       "tool_input": {"file_path": str(root / "apps/backend/src/a.ts")}}
            env = {**os.environ, "TAIBE_HOST_ROOT": str(root), "PATH": f"{bin_dir}:{env_backup}"}
            got = subprocess.run([sys.executable, str(HOOKS / "post-tool-use-lint.py")],
                                 input=json.dumps(payload),
                                 capture_output=True, text=True, env=env, timeout=60)
            self.assertEqual(got.returncode, 0, got.stderr)
            out = json.loads(got.stdout)["hookSpecificOutput"]["additionalContext"]
            self.assertIn("ESLint (apps/backend/src/a.ts)", out)
            self.assertIn("no-unused-vars", out)

    def test_clean_lint_and_non_app_file_silent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            (root / "apps/backend").mkdir(parents=True)
            bin_dir = self._shim(tmp, "exit 0")
            env = {**os.environ, "TAIBE_HOST_ROOT": str(root), "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}"}
            for fp in (root / "apps/backend/src/a.ts", root / DOC_X):
                payload = {"tool_name": "Write", "tool_input": {"file_path": str(fp)}}
                got = subprocess.run([sys.executable, str(HOOKS / "post-tool-use-lint.py")],
                                     input=json.dumps(payload),
                                     capture_output=True, text=True, env=env, timeout=60)
                self.assertEqual(got.returncode, 0, got.stderr)
                self.assertEqual(got.stdout.strip(), "", fp)


class StopDamsReindexTest(unittest.TestCase):
    def _root_with_stale_rule(self, tmp, link_scripts=True):
        root = make_root(tmp)
        if link_scripts:
            os.symlink(str(SCRIPTS), str(root / ".claude/scripts"))
        (root / ".claude/rules/01-x.md").write_text("---\npaths: []\n---\n## Rule\nтело правила\n",
                                                    encoding="utf-8")
        add_doc(root, "rule:01-x:1", "rule_chunk", ".claude/rules/01-x.md", status="stale")
        return root

    def test_stale_known_type_is_rebuilt_and_becomes_active(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self._root_with_stale_rule(tmp)
            got = run_hook("stop-dams-reindex.py", {"session_id": "s1"}, root)
            self.assertEqual(got.returncode, 0, got.stderr)
            self.assertEqual(got.stdout.strip(), "")
            conn = sqlite3.connect(str(root / ".claude/rag/index.db"))
            stale = conn.execute("SELECT COUNT(*) FROM rag_docs WHERE status='stale'").fetchone()[0]
            active = conn.execute("SELECT title FROM rag_docs WHERE doc_type='rule_chunk'").fetchall()
            conn.close()
            self.assertEqual(stale, 0)
            self.assertEqual(len(active), 1)
            self.assertIn("[01-x]", active[0][0])

    def test_unknown_type_is_not_rebuilt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            add_doc(root, "mystery:1", "mystery", "x.txt", status="stale")
            got = run_hook("stop-dams-reindex.py", {}, root)
            self.assertEqual(got.stdout.strip(), "")
            self.assertEqual(statuses(root)["mystery:1"], "stale")

    def test_stop_hook_active_skips_rebuild(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self._root_with_stale_rule(tmp)
            got = run_hook("stop-dams-reindex.py", {"stop_hook_active": True}, root)
            self.assertEqual(got.stdout.strip(), "")
            self.assertEqual(statuses(root)["rule:01-x:1"], "stale")

    def test_failed_rebuild_says_so_instead_of_silence(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self._root_with_stale_rule(tmp, link_scripts=False)
            got = run_hook("stop-dams-reindex.py", {}, root)
            self.assertEqual(got.returncode, 0, got.stderr)
            out = json.loads(got.stdout)["hookSpecificOutput"]["additionalContext"]
            self.assertIn("не удался", out)
            self.assertIn("index_rebuild.py --type rule_chunk", out)
            self.assertEqual(statuses(root)["rule:01-x:1"], "stale")


class PostSessionTest(unittest.TestCase):
    def test_transcript_becomes_session_memory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = make_root(tmp)
            transcript = root / "t.jsonl"
            transcript.write_text("\n".join([
                '{"type":"user","message":{"content":"добавь экспорт кандидатов в csv"}}',
                '{"type":"assistant","isMeta":true,"message":{"content":[{"type":"text","text":"мета"}]}}',
                '{"type":"assistant","message":{"content":['
                '{"type":"tool_use","name":"Edit","input":{"file_path":"%s"}},'
                '{"type":"tool_use","name":"TodoWrite","input":{"todos":['
                '{"content":"написать тест","status":"in_progress"},'
                '{"content":"сделано давно","status":"completed"}]}},'
                '{"type":"text","text":"Готово, экспорт добавлен."}]}}'
                % (root / SPEC_A),
            ]) + "\n", encoding="utf-8")
            got = run_hook("post-session.py", {"session_id": "abcd1234-0000-4000-8000-000000000001",
                                               "transcript_path": str(transcript)}, root)
            self.assertEqual(got.returncode, 0, got.stderr)
            latest = (root / ".claude/memory/session/latest.md").read_text(encoding="utf-8")
            self.assertIn("добавь экспорт кандидатов в csv", latest)
            self.assertIn(SPEC_A, latest)
            self.assertIn("Готово, экспорт добавлен.", latest)
            self.assertIn("написать тест", latest)
            self.assertNotIn("сделано давно", latest)
            hist = list((root / ".claude/memory/session/history").glob("*-abcd1234.md"))
            self.assertEqual(len(hist), 1)

    def test_tail_of_large_transcript_is_parsed(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("ps", HOOKS / "post-session.py")
        ps = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ps)
        with tempfile.TemporaryDirectory() as tmp:
            transcript = Path(tmp) / "big.jsonl"
            head = '{"type":"user","message":{"content":"старая тема"}}\n' * 5
            tail = ('{"type":"user","message":{"content":"новая тема"}}\n'
                    '{"type":"assistant","message":{"content":[{"type":"text","text":"итог"}]}}\n')
            transcript.write_text(head + tail, encoding="utf-8")
            old = ps.TAIL_BYTES
            ps.TAIL_BYTES = len(tail.encode()) + 10  # срез попадает в середину старой строки — она не должна ломать разбор
            try:
                topic, last, files, prompts, _ = ps.parse_transcript(transcript)
            finally:
                ps.TAIL_BYTES = old
            self.assertEqual(topic, "новая тема")
            self.assertEqual(last, "итог")
            self.assertEqual(prompts, 1)
            self.assertEqual(files, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
