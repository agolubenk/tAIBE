#!/usr/bin/env python3
"""Тесты forge mcp: конвейер ключ → scope → квота → аудит → прокси, ошибки, /me."""
import contextlib
import io
import json
import os
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import facade


class Clock:
    def __init__(self, now=1_800_000_000):
        self.now = now

    def __call__(self):
        return self.now


class Upstream:
    def __init__(self, status=200, body=None):
        self.requests = []
        self.status = status
        self.body = body if body is not None else json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"ok": True}}).encode()
        up = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                data = self.rfile.read(length)
                up.requests.append({"path": self.path, "headers": dict(self.headers), "body": data})
                self.send_response(up.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(up.body)))
                self.end_headers()
                self.wfile.write(up.body)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/mcp"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


ROLES = {
    "roles": {
        "executor": {"username": "forge-bot-executor", "projects": ["taibe/forge"],
                     "actions": ["api", "write_repository", "create_mr", "comment"]},
        "reviewer": {"username": "forge-bot-reviewer", "projects": ["taibe/forge"], "actions": ["api", "comment"]},
    }
}
RULES = {
    "defaults": {"requests_per_minute": 10, "requests_per_day": 100, "parallel_sessions": 2,
                 "ci_minutes_per_day": 60},
    "roles": {}, "projects": {},
}


class FacadeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.roles_path = os.path.join(self.tmp.name, "roles.json")
        self.rules_path = os.path.join(self.tmp.name, "quotas.json")
        self._write(self.roles_path, ROLES)
        self._write(self.rules_path, RULES)
        self.state = os.path.join(self.tmp.name, "state")
        self.clock = Clock()
        self.upstream = Upstream()
        self.facade = facade.Facade(self.state, self.roles_path, self.rules_path, self.upstream.url,
                                    "svc-secret", clock=self.clock)
        self.server = facade.make_server("127.0.0.1", 0, self.facade)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.upstream.close()
        self.tmp.cleanup()

    @staticmethod
    def _write(path, data):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f)

    def _call(self, method, path, body=None, headers=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method=method,
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                raw = r.read()
                return r.status, dict(r.headers), (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read()
            return e.code, dict(e.headers), (json.loads(raw) if raw else None)

    @staticmethod
    def _list():
        return {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}

    def _issue(self, role="executor", **kwargs):
        token, meta = self.facade.tokens.issue(role, "SCO-1", **kwargs)
        return token, meta

    def _audit_rows(self):
        conn = sqlite3.connect(os.path.join(self.state, "forge.db"))
        rows = conn.execute("SELECT action, record FROM audit").fetchall()
        conn.close()
        return rows

    def test_proxy_flow_and_audit(self):
        token, meta = self._issue()
        body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        headers = {"Authorization": f"Bearer {token}", "X-Forge-Model": "particle-1",
                   "X-Forge-Branch": "feature/x", "X-Forge-Task": "SCO-1"}
        code, _, payload = self._call("POST", "/mcp", body, headers)
        self.assertEqual(code, 200)
        self.assertEqual(payload["result"], {"ok": True})
        self.assertEqual(len(self.upstream.requests), 1)
        up = self.upstream.requests[0]
        up_headers = {k.lower(): v for k, v in up["headers"].items()}
        self.assertEqual(up_headers["private-token"], "svc-secret")
        self.assertNotIn("authorization", up_headers)
        self.assertEqual(json.loads(up["body"].decode()), body)
        self.assertEqual(up["path"], "/mcp")
        rows = [json.loads(r[1]) for r in self._audit_rows() if r[0] == "mcp.call"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["bot"], "forge-bot-executor")
        self.assertEqual(rows[0]["session"], "SCO-1")
        self.assertEqual(rows[0]["model"], "particle-1")
        self.assertEqual(rows[0]["branch"], "feature/x")
        self.assertEqual(rows[0]["outcome"], "tools/list")
        self.assertEqual(rows[0]["source"], "mcp")
        self.assertNotIn(token, json.dumps(rows))

        code, _, me = self._call("GET", "/me", headers={"Authorization": f"Bearer {token}"})
        self.assertEqual(code, 200)
        self.assertEqual(me["token"]["id"], meta["id"])
        self.assertEqual(me["bot"], "forge-bot-executor")
        self.assertNotIn(token.split(".", 1)[1], json.dumps(me))

    def test_auth_and_scope(self):
        token, meta = self._issue(projects=["taibe/forge"], actions=["api"])
        self.assertEqual(self._call("POST", "/mcp", self._list(), {})[0], 401)
        self.assertEqual(self._call("POST", "/mcp", self._list(), {"Authorization": "Bearer nope"})[0], 401)
        self.assertEqual(self._call("GET", "/me", headers={"Authorization": f"Bearer {token}"})[0], 200)
        code, _, body = self._call("POST", "/mcp", self._list(),
                                   {"Authorization": f"Bearer {token}", "X-Forge-Project": "other/repo"})
        self.assertEqual(code, 403)
        self.assertIn("project", body["error"])
        code, _, body = self._call("POST", "/mcp", self._list(),
                                   {"Authorization": f"Bearer {token}", "X-Forge-Action": "create_mr"})
        self.assertEqual(code, 403)
        self.assertIn("action", body["error"])
        self.assertIsNotNone(self.facade.tokens.revoke(meta["id"])["revoked_at"])
        self.assertEqual(self._call("POST", "/mcp", self._list(), {"Authorization": f"Bearer {token}"})[0], 401)
        token2, meta2 = self._issue(ttl_seconds=30)
        self.clock.now += 31
        self.assertEqual(self._call("POST", "/mcp", self._list(), {"Authorization": f"Bearer {token2}"})[0], 401)

    def test_tool_call_scope_from_body(self):
        token, meta = self._issue(projects=["taibe/forge"], actions=["api", "create_mr"])
        auth = {"Authorization": f"Bearer {token}"}
        call = {"jsonrpc": "2.0", "id": 5, "method": "tools/call",
                "params": {"name": "create_merge_request",
                           "arguments": {"project": "taibe/forge", "title": "x"}}}
        code, _, _ = self._call("POST", "/mcp", call, auth)
        self.assertEqual(code, 200)
        rows = [json.loads(r[1]) for r in self._audit_rows() if r[0] == "mcp.call"]
        self.assertEqual(rows[-1]["project"], "taibe/forge")
        self.assertEqual(rows[-1]["outcome"], "tools/call:create_merge_request")
        other = {"jsonrpc": "2.0", "id": 6, "method": "tools/call",
                 "params": {"name": "create_merge_request",
                            "arguments": {"project": "other/repo"}}}
        self.assertEqual(self._call("POST", "/mcp", other, auth)[0], 403)
        write = {"jsonrpc": "2.0", "id": 7, "method": "tools/call",
                 "params": {"name": "create_branch", "arguments": {"project": "taibe/forge"}}}
        self.assertEqual(self._call("POST", "/mcp", write, auth)[0], 403)
        unknown = {"jsonrpc": "2.0", "id": 8, "method": "tools/call",
                   "params": {"name": "delete_everything", "arguments": {"project": "taibe/forge"}}}
        self.assertEqual(self._call("POST", "/mcp", unknown, auth)[0], 403)
        noproj = {"jsonrpc": "2.0", "id": 9, "method": "tools/call",
                  "params": {"name": "create_merge_request", "arguments": {}}}
        self.assertEqual(self._call("POST", "/mcp", noproj, auth)[0], 403)
        ambiguous = {"jsonrpc": "2.0", "id": 9, "method": "tools/call",
                     "params": {"name": "create_merge_request",
                                "arguments": {"project": "taibe/forge", "project_path": "other/repo"}}}
        self.assertEqual(self._call("POST", "/mcp", ambiguous, auth)[0], 403)
        mismatch = {"jsonrpc": "2.0", "id": 10, "method": "tools/call",
                    "params": {"name": "create_merge_request",
                               "arguments": {"project": "taibe/forge"}}}
        self.assertEqual(self._call("POST", "/mcp", mismatch,
                                    {**auth, "X-Forge-Project": "other/repo"})[0], 403)
        bad_method = {"jsonrpc": "2.0", "id": 11, "method": "sampling/createMessage"}
        self.assertEqual(self._call("POST", "/mcp", bad_method, auth)[0], 403)
        denied = [json.loads(r[1]) for r in self._audit_rows() if r[0] == "mcp.denied"]
        self.assertTrue(denied)
        self.assertEqual(denied[0]["session"], "SCO-1")

    def test_lowercase_headers_are_honoured(self):
        import http.client
        token, _ = self._issue(projects=["taibe/forge"], actions=["api"])
        body = json.dumps(self._list()).encode()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.putrequest("POST", "/mcp")
        conn.putheader("authorization", f"Bearer {token}")
        conn.putheader("x-forge-project", "other/repo")
        conn.putheader("content-type", "application/json")
        conn.putheader("Content-Length", str(len(body)))
        conn.endheaders()
        conn.send(body)
        resp = conn.getresponse()
        self.assertEqual(resp.status, 403)
        resp.read()
        conn.close()

    def test_quota_exceeded_returns_429_retry_after(self):
        self._write(self.rules_path, {**RULES, "defaults": {**RULES["defaults"], "requests_per_minute": 1}})
        self.facade.quota.rules = self.facade.quota_mod.load_rules(self.rules_path)
        token, _ = self._issue()
        auth = {"Authorization": f"Bearer {token}"}
        self.assertEqual(self._call("POST", "/mcp", self._list(), auth)[0], 200)
        code, headers, body = self._call("POST", "/mcp", self._list(), auth)
        self.assertEqual(code, 429)
        self.assertEqual(headers["Retry-After"], "60")
        self.assertEqual(body["scope"], "requests_per_minute")
        self.assertEqual(len(self.upstream.requests), 1)
        self.clock.now += 60
        self.assertEqual(self._call("POST", "/mcp", self._list(), auth)[0], 200)

    def test_upstream_errors(self):
        token, _ = self._issue()
        auth = {"Authorization": f"Bearer {token}"}
        self.upstream.status = 500
        self.upstream.body = b'{"error": "boom"}'
        code, _, payload = self._call("POST", "/mcp", self._list(), auth)
        self.assertEqual(code, 500)
        self.assertEqual(payload, {"error": "boom"})
        rows = [json.loads(r[1]) for r in self._audit_rows() if r[0] == "mcp.call"]
        self.assertEqual(rows[-1]["outcome"], "tools/list")
        dead = facade.Facade(self.state, self.roles_path, self.rules_path, "http://127.0.0.1:1/mcp", "")
        code, _, payload = dead.forward(b"{}", "application/json", "application/json")
        self.assertEqual(code, 502)
        self.assertFalse(json.loads(payload)["ok"])

    def test_framing_and_routes(self):
        token, _ = self._issue()
        auth = {"Authorization": f"Bearer {token}"}
        self.assertEqual(self._call("GET", "/health")[0], 200)
        self.assertEqual(self._call("GET", "/nope")[0], 404)
        self.assertEqual(self._call("POST", "/nope", self._list(), auth)[0], 404)
        self.assertEqual(self._call("DELETE", "/mcp", None, auth)[0], 405)
        self.assertEqual(self._call("POST", "/mcp", {"no_method": 1}, auth)[0], 400)
        self.assertEqual(self._call("POST", "/mcp", {"jsonrpc": "2.0", "method": "tools/call"}, auth)[0], 400)
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.putrequest("POST", "/mcp")
        conn.putheader("Authorization", f"Bearer {token}")
        conn.putheader("Content-Length", str(facade.MAX_BODY + 1))
        conn.endheaders()
        resp = conn.getresponse()
        self.assertEqual(resp.status, 413)
        conn.close()

    def test_no_upstream_token_header_when_unset(self):
        self.facade.upstream_token = ""
        token, _ = self._issue()
        code, _, _ = self._call("POST", "/mcp", self._list(), {"Authorization": f"Bearer {token}"})
        self.assertEqual(code, 200)
        self.assertNotIn("private-token", {k.lower() for k in self.upstream.requests[0]["headers"]})

    def test_audit_failure_is_503_without_upstream_call(self):
        token, _ = self._issue()

        def boom(*args, **kwargs):
            raise RuntimeError("disk full")

        self.facade.audit.record = boom
        code, _, payload = self._call("POST", "/mcp", self._list(),
                                      {"Authorization": f"Bearer {token}"})
        self.assertEqual(code, 503)
        self.assertEqual(payload, {"ok": False, "error": "audit unavailable"})
        self.assertEqual(len(self.upstream.requests), 0)

    def test_denied_request_does_not_consume_quota(self):
        self._write(self.rules_path, {**RULES, "defaults": {**RULES["defaults"], "requests_per_minute": 1}})
        self.facade.quota.rules = self.facade.quota_mod.load_rules(self.rules_path)
        token, _ = self._issue()
        auth = {"Authorization": f"Bearer {token}"}
        denied = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                  "params": {"name": "push_files", "arguments": {}}}
        self.assertEqual(self._call("POST", "/mcp", denied, auth)[0], 403)
        self.assertEqual(self._call("POST", "/mcp", self._list(), auth)[0], 200)


class ExampleConfigTest(unittest.TestCase):
    def test_example_tool_actions_load_and_match_role_actions(self):
        here = os.path.dirname(os.path.abspath(__file__))
        actions = facade.load_tool_actions(os.path.join(here, "tool_actions.example.json"))
        self.assertIn("create_merge_request", actions)
        with open(os.path.join(here, "..", "identity", "roles.example.json"), encoding="utf-8") as f:
            role_actions = {a for spec in json.load(f)["roles"].values() for a in spec["actions"]}
        self.assertEqual(sorted(set(actions.values()) - role_actions), [])


class CliTest(unittest.TestCase):
    def test_corrupt_state_db_is_clean_error(self):
        here = os.path.dirname(os.path.abspath(__file__))
        roles = os.path.join(here, "..", "identity", "roles.example.json")
        rules = os.path.join(here, "..", "quota", "quotas.example.json")
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, "forge.db"), "w", encoding="utf-8") as f:
                f.write("garbage")
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = facade.main(["--state", tmp, "--roles", roles, "--rules", rules,
                                    "--upstream", "http://127.0.0.1:9/mcp"])
            self.assertEqual(code, 2)
            self.assertIn("forge mcp:", err.getvalue())
            self.assertNotIn("Traceback", err.getvalue())


if __name__ == "__main__":
    unittest.main()
