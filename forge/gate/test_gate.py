#!/usr/bin/env python3
"""Тесты forge gate: приём вебхука, токен, журнал, health."""
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

import gate


class GateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.journal_path = os.path.join(self.tmp.name, "events.jsonl")
        self.journal = gate.Journal(self.journal_path)
        self.secret = "s3cret"
        self.server = gate.make_server("127.0.0.1", 0, self.journal, self.secret)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _post(self, path, body, headers=None):
        data = json.dumps(body).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method="POST",
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode())

    def _get(self, path):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=5) as r:
            return r.status, json.loads(r.read().decode())

    def test_webhook_writes_event(self):
        payload = {"object_kind": "merge_request", "project": {"path_with_namespace": "taibe/forge"},
                   "object_attributes": {"action": "open", "iid": 7}, "user": {"username": "bot-exec"}}
        code, body = self._post("/webhook", payload, {"X-Gitlab-Token": self.secret})
        self.assertEqual(code, 202)
        self.assertTrue(body["ok"])
        self.assertEqual(body["event"]["kind"], "merge_request")
        self.assertEqual(body["event"]["iid"], 7)
        self.assertEqual(body["event"]["user"], "bot-exec")
        with open(self.journal_path, encoding="utf-8") as f:
            lines = [json.loads(line) for line in f if line.strip()]
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["project"], "taibe/forge")

        code, health = self._get("/health")
        self.assertEqual(code, 200)
        self.assertEqual(health["events"], 1)

    def test_push_event_has_actor_and_ref(self):
        payload = {"object_kind": "push", "ref": "refs/heads/main", "after": "abcdef1234567890",
                   "user_username": "bot-exec", "project": {"path_with_namespace": "taibe/forge"},
                   "commits": [{"id": "abcdef1"}, {"id": "abcdef2"}]}
        code, body = self._post("/webhook", payload, {"X-Gitlab-Token": self.secret})
        self.assertEqual(code, 202)
        self.assertEqual(body["event"]["kind"], "push")
        self.assertEqual(body["event"]["user"], "bot-exec")
        self.assertEqual(body["event"]["ref"], "refs/heads/main")
        self.assertEqual(body["event"]["after"], "abcdef123456")
        self.assertEqual(body["event"]["commits"], 2)

    def test_bad_token_is_rejected(self):
        code, body = self._post("/webhook", {"object_kind": "issue"}, {"X-Gitlab-Token": "wrong"})
        self.assertEqual(code, 401)
        self.assertFalse(body["ok"])
        self.assertEqual(self.journal.count(), 0)

    def test_missing_token_is_rejected(self):
        code, _ = self._post("/webhook", {"object_kind": "issue"})
        self.assertEqual(code, 401)

    def test_bad_json_is_rejected(self):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/webhook", data=b"{not json", method="POST",
                                     headers={"X-Gitlab-Token": self.secret, "Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)

    def test_unknown_path_is_404(self):
        code, _ = self._post("/nope", {})
        self.assertEqual(code, 404)


if __name__ == "__main__":
    unittest.main()
