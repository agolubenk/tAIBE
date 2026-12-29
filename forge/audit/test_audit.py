#!/usr/bin/env python3
"""Тесты forge audit: запись, хэш промпта, запросы, экспорт, prune, зеркало, CLI."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

import audit


class Clock:
    def __init__(self, now=1_800_000_000):
        self.now = now

    def __call__(self):
        return self.now


class AuditLogTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = os.path.join(self.tmp.name, "state")
        self.clock = Clock()
        self.log = audit.AuditLog(self.state, clock=self.clock)

    def tearDown(self):
        self.tmp.cleanup()

    def _mirror_lines(self):
        with open(os.path.join(self.state, "audit.jsonl"), encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]

    def test_record_stores_fields_and_hashes_prompt(self):
        entry = self.log.record("mcp.call", bot="forge-bot-executor", model="particle-1", session="SCO-1",
                                prompt="fix the pipeline", branch="feature/x", commit="abc1234", task="SCO-1",
                                project="taibe/forge", source="mcp", outcome="ok")
        self.assertEqual(entry["seq"], 1)
        self.assertEqual(entry["action"], "mcp.call")
        self.assertEqual(entry["prompt_hash"], audit.prompt_digest("fix the pipeline"))
        self.assertNotIn("prompt", entry)
        self.assertEqual(entry["at"], audit.iso(self.clock.now))
        lines = self._mirror_lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["seq"], 1)
        self.assertNotIn("fix the pipeline", json.dumps(lines[0]))

    def test_record_rejects_bad_fields(self):
        for fields in [
            {"unknown": "x"},
            {"session": "S" * (audit.MAX_SESSION + 1)},
            {"bot": 5},
            {"prompt": "x", "prompt_hash": "a" * 64},
            {"prompt_hash": "abc"},
            {"prompt_hash": "Z" * 64},
            {"prompt": 7},
        ]:
            with self.assertRaises(ValueError):
                self.log.record("mcp.call", **fields)
        with self.assertRaises(ValueError):
            self.log.record("", bot="b")
        with self.assertRaises(ValueError):
            self.log.record("x" * 101, bot="b")
        self.assertEqual(self.log.count(), 0)

    def test_query_filters_and_limits(self):
        self.log.record("token.issued", bot="forge-bot-executor", session="SCO-1")
        self.log.record("mcp.call", bot="forge-bot-reviewer", session="SCO-2", source="mcp")
        self.log.record("mcp.call", bot="forge-bot-executor", session="SCO-1", source="mcp")
        self.assertEqual([e["seq"] for e in self.log.query(action="mcp.call")], [2, 3])
        self.assertEqual([e["seq"] for e in self.log.query(session="SCO-1")], [1, 3])
        self.assertEqual([e["seq"] for e in self.log.query(bot="forge-bot-reviewer")], [2])
        self.assertEqual([e["seq"] for e in self.log.query(source="mcp")], [2, 3])
        self.assertEqual([e["seq"] for e in self.log.query(since_seq=2)], [3])
        self.assertEqual([e["seq"] for e in self.log.query(limit=1)], [1])
        self.assertEqual(len(self.log.query(action="mcp.call", session="SCO-1")), 1)
        with self.assertRaises(ValueError):
            self.log.query(limit=0)
        with self.assertRaises(ValueError):
            self.log.query(session=5)

    def test_prune_and_export(self):
        self.log.record("mcp.call", session="SCO-1")
        self.clock.now += 10 * 86400
        self.log.record("mcp.call", session="SCO-2")
        out = os.path.join(self.tmp.name, "export.jsonl")
        self.assertEqual(self.log.export_jsonl(out), 2)
        with open(out, encoding="utf-8") as f:
            self.assertEqual([json.loads(line)["seq"] for line in f], [1, 2])
        self.assertEqual(self.log.prune(self.clock.now - 86400), 1)
        self.assertEqual([e["seq"] for e in self.log.query()], [2])
        with self.assertRaises(ValueError):
            self.log.prune("x")

    def test_mirror_heals_and_honours_cursor(self):
        self.log.record("mcp.call", session="SCO-1")
        self.log.record("mcp.call", session="SCO-2")
        mirror = os.path.join(self.state, "audit.jsonl")
        lines = self._mirror_lines()
        with open(mirror, "w", encoding="utf-8") as f:
            f.write(json.dumps(lines[0]) + "\n" + '{"seq": 2, "part')
        audit.AuditLog(self.state, clock=self.clock)
        self.assertEqual([x["seq"] for x in self._mirror_lines()], [1, 2])
        os.remove(mirror)
        audit.AuditLog(self.state, clock=self.clock)
        self.assertEqual([x["seq"] for x in self._mirror_lines()], [1, 2])

    def test_mirror_rotates_by_size(self):
        state = os.path.join(self.tmp.name, "rot")
        small = audit.AuditLog(state, clock=self.clock, mirror_max_bytes=150)
        for i in range(3):
            small.record("mcp.call", session=f"SCO-{i}")
        fresh = audit.AuditLog(state, clock=self.clock, mirror_max_bytes=150)
        mirror = os.path.join(state, "audit.jsonl")
        self.assertTrue(os.path.exists(mirror + ".1"))
        with open(mirror + ".1", encoding="utf-8") as f:
            old = [json.loads(line)["seq"] for line in f if line.strip()]
        self.assertEqual(old, [1, 2])
        with open(mirror, encoding="utf-8") as f:
            seqs = [json.loads(line)["seq"] for line in f if line.strip()]
        self.assertEqual(seqs, [3])
        fresh.record("mcp.call", session="SCO-3")
        with open(mirror, encoding="utf-8") as f:
            seqs = [json.loads(line)["seq"] for line in f if line.strip()]
        self.assertEqual(seqs, [3, 4])

    def test_shares_journal_with_other_writers(self):
        self.log.record("token.issued", session="SCO-9")
        other = audit.AuditLog(self.state, clock=self.clock)
        self.assertEqual([e["seq"] for e in other.query(action="token.issued")], [1])
        other.record("mcp.call", session="SCO-9")
        self.assertEqual([x["seq"] for x in self._mirror_lines()], [1, 2])

    def test_cli_bad_state_path_is_clean_error(self):
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "audit.py")
        blocker = os.path.join(self.tmp.name, "file")
        with open(blocker, "w", encoding="utf-8") as f:
            f.write("x")
        r = subprocess.run([sys.executable, script, "--state", os.path.join(blocker, "state"), "query"],
                           capture_output=True, text=True, timeout=20)
        self.assertEqual(r.returncode, 2)
        self.assertNotIn("Traceback", r.stderr)

    def test_cli_roundtrip(self):
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "audit.py")
        cmd = [sys.executable, script, "--state", self.state]
        payload = json.dumps({"action": "mcp.call", "bot": "forge-bot-executor", "session": "SCO-5",
                              "prompt": "hello"})
        r = subprocess.run(cmd + ["append", payload], capture_output=True, text=True, timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)
        seq = json.loads(r.stdout)["seq"]
        r = subprocess.run(cmd + ["query", "--session", "SCO-5"], capture_output=True, text=True, timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)
        rows = [json.loads(line) for line in r.stdout.splitlines() if line.strip()]
        self.assertEqual([row["seq"] for row in rows], [seq])
        self.assertEqual(rows[0]["prompt_hash"], audit.prompt_digest("hello"))
        r = subprocess.run(cmd + ["prune", "--days", "0"], capture_output=True, text=True, timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == "__main__":
    unittest.main()
