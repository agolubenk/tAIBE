"""claude-mem-capture-bridge: tails Continue, Goose and VS Code chat stores without a live worker."""
import contextlib
import importlib.util
import io
import json
import os
import sqlite3
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "claude-mem-capture-bridge.py")


def load_module():
    spec = importlib.util.spec_from_file_location("claude_mem_capture_bridge", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Bridge(unittest.TestCase):
    def setUp(self):
        self.mod = load_module()
        self.calls = []
        self.mod.worker_post = self.fake_post
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def fake_post(self, base, path, payload, timeout=15.0):
        self.calls.append((path, payload))
        return {"status": "queued"}

    def test_default_paths_follow_platform_and_env(self):
        self.assertEqual(
            self.mod.default_vscode_storage("darwin", {}, "/Users/u"),
            "/Users/u/Library/Application Support/Code/User/workspaceStorage",
        )
        self.assertEqual(
            self.mod.default_vscode_storage("win32", {"APPDATA": "C:/Users/u/AppData/Roaming"}, "C:/Users/u"),
            "C:/Users/u/AppData/Roaming/Code/User/workspaceStorage",
        )
        self.assertEqual(
            self.mod.default_vscode_storage("linux", {}, "/home/u"),
            "/home/u/.config/Code/User/workspaceStorage",
        )
        self.assertEqual(
            self.mod.default_goose_db("win32", {"APPDATA": "C:/Users/u/AppData/Roaming"}, "C:/Users/u"),
            "C:/Users/u/AppData/Roaming/Block/goose/sessions/sessions.db",
        )
        self.assertEqual(
            self.mod.default_continue_dir("/home/u", {"CLAUDE_MEM_CONTINUE_DIR": "/custom"}),
            "/custom",
        )

    def test_continue_skips_history_then_forwards_new_session(self):
        sessions = os.path.join(self.tmp.name, "continue")
        os.makedirs(sessions)
        old = {
            "sessionId": "old",
            "workspaceDirectory": "file:///tmp/tAIBE",
            "history": [{"message": {"role": "assistant", "content": "old"}}],
        }
        with open(os.path.join(sessions, "old.json"), "w", encoding="utf-8") as handle:
            json.dump(old, handle)

        state = {}
        self.mod.process_continue("http://worker", state, sessions)
        self.assertEqual(self.calls, [])
        self.assertEqual(state["continue"]["old"]["count"], 1)

        fresh = {
            "sessionId": "fresh",
            "workspaceDirectory": "file:///tmp/tAIBE",
            "history": [
                {"message": {"role": "user", "content": [{"type": "text", "text": "question"}]}},
                {"message": {"role": "assistant", "content": "answer"}},
            ],
        }
        with open(os.path.join(sessions, "fresh.json"), "w", encoding="utf-8") as handle:
            json.dump(fresh, handle)

        self.mod.process_continue("http://worker", state, sessions)
        self.assertEqual([path for path, _ in self.calls], ["/api/sessions/init", "/api/sessions/observations"])
        self.assertEqual(self.calls[0][1]["contentSessionId"], "continue-fresh")
        self.assertEqual(self.calls[1][1]["tool_response"], "answer")

    def test_goose_skips_existing_rows_then_forwards_new_messages(self):
        db = os.path.join(self.tmp.name, "sessions.db")
        con = sqlite3.connect(db)
        con.executescript(
            "create table sessions (id text primary key, working_dir text);"
            "create table messages (id integer primary key autoincrement, session_id text, role text, content_json text);"
            "insert into sessions values ('g1', '/tmp/tAIBE');"
            "insert into messages (session_id, role, content_json) values ('g1', 'user', '[{\"type\":\"text\",\"text\":\"old\"}]');"
        )
        con.commit()
        con.close()

        state = {}
        self.mod.process_goose("http://worker", state, db)
        self.assertEqual(self.calls, [])

        con = sqlite3.connect(db)
        con.executemany(
            "insert into messages (session_id, role, content_json) values (?, ?, ?)",
            [
                ("g1", "user", '[{"type":"text","text":"new question"}]'),
                ("g1", "assistant", '[{"type":"text","text":"new answer"}]'),
            ],
        )
        con.commit()
        con.close()

        self.mod.process_goose("http://worker", state, db)
        self.assertEqual([path for path, _ in self.calls], ["/api/sessions/init", "/api/sessions/observations"])
        self.assertEqual(self.calls[0][1]["contentSessionId"], "goose-g1")
        self.assertEqual(self.calls[1][1]["tool_response"], "new answer")

    def test_vscode_parses_patch_log_and_forwards_only_new_request(self):
        storage = os.path.join(self.tmp.name, "workspaceStorage", "ws1")
        os.makedirs(os.path.join(storage, "chatSessions"))
        with open(os.path.join(storage, "workspace.json"), "w", encoding="utf-8") as handle:
            json.dump({"folder": "file:///tmp/tAIBE"}, handle)
        path = os.path.join(storage, "chatSessions", "chat.jsonl")
        first = {
            "requestId": "r1", "timestamp": 1, "result": {"ok": True}, "responseTimestamp": 2,
            "message": {"text": "first question"},
            "response": [{"value": "first answer"}],
        }
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(json.dumps({"kind": 0, "v": {"requests": []}}) + "\n")
            handle.write(json.dumps({"kind": 2, "k": ["requests"], "v": [first]}) + "\n")

        state = {}
        self.mod.process_vscode("http://worker", state, os.path.join(self.tmp.name, "workspaceStorage"))
        self.assertEqual(self.calls, [])

        second = {
            "requestId": "r2", "timestamp": 3, "result": {"ok": True}, "responseTimestamp": 4,
            "message": {"text": "second question"},
            "response": [{"value": "second answer"}],
        }
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps({"kind": 2, "k": ["requests"], "v": [second]}) + "\n")

        self.mod.process_vscode("http://worker", state, os.path.join(self.tmp.name, "workspaceStorage"))
        self.assertEqual([path for path, _ in self.calls], ["/api/sessions/init", "/api/sessions/observations"])
        self.assertEqual(self.calls[0][1]["contentSessionId"], "vscode-copilot-r2")
        self.assertEqual(self.calls[1][1]["tool_response"], "second answer")

    def test_vscode_forwards_append_even_when_mtime_is_unchanged(self):
        storage = os.path.join(self.tmp.name, "workspaceStorage", "ws2")
        os.makedirs(os.path.join(storage, "chatSessions"))
        path = os.path.join(storage, "chatSessions", "chat.jsonl")
        first = {"requestId": "r1", "timestamp": 1, "result": {"ok": True}, "responseTimestamp": 2,
                 "message": {"text": "first"}, "response": []}
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(json.dumps({"kind": 0, "v": {"requests": []}}) + "\n")
            handle.write(json.dumps({"kind": 2, "k": ["requests"], "v": [first]}) + "\n")
        state = {}
        self.mod.process_vscode("http://worker", state, storage)
        before = os.stat(path)
        second = {"requestId": "r2", "timestamp": 3, "result": {"ok": True}, "responseTimestamp": 4,
                  "message": {"text": "second"}, "response": []}
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps({"kind": 2, "k": ["requests"], "v": [second]}) + "\n")
        # Грубый клок файловой системы: изменение в том же тике даёт прежний mtime, отличается только размер.
        os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        self.mod.process_vscode("http://worker", state, storage)
        self.assertIn("vscode-copilot-r2", [p.get("contentSessionId") for _, p in self.calls])

    def test_goose_broken_db_does_not_raise(self):
        path = os.path.join(self.tmp.name, "broken.db")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("not a database")
        state = {}
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertTrue(self.mod.process_goose("http://worker", state, path))
        self.assertIn("error", state["goose"])

    def test_goose_broken_db_logs_once_and_clears_after_recovery(self):
        path = os.path.join(self.tmp.name, "broken.db")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("not a database")
        state = {}
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            # первая ошибка — state изменился (её надо сохранить), повтор той же — нет
            self.assertTrue(self.mod.process_goose("http://worker", state, path))
            self.assertFalse(self.mod.process_goose("http://worker", state, path))
        self.assertEqual(err.getvalue().count("goose:"), 1)
        os.remove(path)
        con = sqlite3.connect(path)
        con.executescript(
            "create table sessions (id text primary key, working_dir text);"
            "create table messages (id integer primary key autoincrement, session_id text, role text, content_json text);"
        )
        con.commit()
        con.close()
        self.assertTrue(self.mod.process_goose("http://worker", state, path))
        self.assertNotIn("error", state.get("goose", {}))

    def test_main_saves_state_when_a_source_fails_after_mutating(self):
        state_path = os.path.join(self.tmp.name, "state.json")

        def failing_continue(url, state, path):
            state["continue"] = {"sent": 1}
            raise RuntimeError("boom")

        self.mod.worker_ready = lambda url: True
        self.mod.process_continue = failing_continue
        self.mod.process_goose = lambda *a: False
        self.mod.process_vscode = lambda *a: False
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.mod.main(["--once", "--state", state_path]), 0)
        with open(state_path, encoding="utf-8") as handle:
            self.assertEqual(json.load(handle), {"continue": {"sent": 1}})


if __name__ == "__main__":
    unittest.main()
