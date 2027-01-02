#!/usr/bin/env python3
"""Тесты forge gate: приём вебхука, токен, журнал, health."""
import contextlib
import io
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from unittest import mock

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

    def test_journal_file_is_private(self):
        payload = {"object_kind": "issue", "project": {"path_with_namespace": "taibe/forge"},
                   "object_attributes": {"action": "open", "iid": 1}}
        self.assertEqual(self._post("/webhook", payload, {"X-Gitlab-Token": self.secret})[0], 202)
        self.assertEqual(os.stat(self.journal_path).st_mode & 0o777, 0o600)

    def test_missing_content_length_is_411(self):
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.putrequest("POST", "/webhook")
        conn.putheader("X-Gitlab-Token", self.secret)
        conn.endheaders()
        resp = conn.getresponse()
        self.assertEqual(resp.status, 411)
        resp.read()
        conn.close()

    def _main_with_subscribers(self, subscribers_path):
        env = {"FORGE_WEBHOOK_SECRET": self.secret, "FORGE_BUS_SUBSCRIBERS": subscribers_path,
               "FORGE_STATE_DIR": self.tmp.name}
        with mock.patch.dict(os.environ, env):
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = gate.main(["--port", "0"])
        return code, err.getvalue()

    def test_bad_subscribers_file_is_clean_error(self):
        code, err = self._main_with_subscribers("/nonexistent/subs.json")
        self.assertEqual(code, 2)
        self.assertIn("forge gate:", err)
        self.assertNotIn("Traceback", err)

    def test_invalid_subscribers_json_is_clean_error(self):
        path = os.path.join(self.tmp.name, "subs.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write("{not json")
        code, err = self._main_with_subscribers(path)
        self.assertEqual(code, 2)
        self.assertIn("forge gate:", err)
        self.assertNotIn("Traceback", err)

    def test_wrong_shape_subscribers_json_is_clean_error(self):
        path = os.path.join(self.tmp.name, "subs.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write('{"subscribers": []}')
        code, err = self._main_with_subscribers(path)
        self.assertEqual(code, 2)
        self.assertIn("forge gate:", err)
        self.assertNotIn("Traceback", err)

    def test_unconfigured_secret_fails_closed(self):
        server = gate.make_server("127.0.0.1", 0, self.journal, "")
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{port}/webhook", data=b"{}", method="POST",
                                         headers={"X-Gitlab-Token": ""})
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req, timeout=5)
            self.assertEqual(ctx.exception.code, 503)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
