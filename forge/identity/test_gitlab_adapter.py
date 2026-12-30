#!/usr/bin/env python3
"""Тесты forge gitlab_adapter: боты, PAT-сессии, credential-эндпоинт, вебхуки, CI-минуты."""
import json
import os
import secrets
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import gitlab_adapter
import identity

ROLES = {
    "roles": {
        "executor": {
            "username": "forge-bot-executor",
            "projects": ["taibe/forge", "taibe/boards"],
            "actions": ["api", "write_repository", "create_mr", "comment"],
        },
        "reviewer": {
            "username": "forge-bot-reviewer",
            "projects": ["taibe/forge"],
            "actions": ["api", "comment"],
        },
    }
}


class Clock:
    def __init__(self, now=1_800_000_000):
        self.now = now

    def __call__(self):
        return self.now


class FakeGitLab:
    def __init__(self, admin_token="fake-admin-token"):
        self.admin_token = admin_token
        self.lock = threading.Lock()
        self.users = {}
        self.pats = {}
        self.projects = {"taibe/forge": 101, "taibe/boards": 102}
        self.hooks = {101: [], 102: []}
        self.jobs = {101: [], 102: []}
        self.requests = []
        self._next_id = 1000
        fake = self

        class Handler(BaseHTTPRequestHandler):
            timeout = 10

            def log_message(self, *args):
                pass

            def _send(self, code, body=None):
                data = b"" if body is None else json.dumps(body).encode("utf-8")
                self.send_response(code)
                if data:
                    self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if data:
                    self.wfile.write(data)

            def _body(self):
                length = int(self.headers.get("Content-Length", "0") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                return json.loads(raw or b"{}")

            def _authorized(self):
                return self.headers.get("PRIVATE-TOKEN") == fake.admin_token

            def _parts(self):
                parsed = urllib.parse.urlsplit(self.path)
                return [urllib.parse.unquote(p) for p in parsed.path.split("/") if p], parsed.query

            def do_GET(self):  # noqa: N802
                if not self._authorized():
                    return self._send(401, {"message": "401 Unauthorized"})
                parts, query = self._parts()
                params = urllib.parse.parse_qs(query)
                if parts[:3] == ["api", "v4", "users"]:
                    username = (params.get("username") or [""])[0]
                    with fake.lock:
                        found = [u for u in fake.users.values() if u["username"] == username]
                    return self._send(200, found)
                if parts[:3] == ["api", "v4", "projects"] and len(parts) == 4:
                    pid = fake.projects.get(parts[3])
                    if pid is None:
                        return self._send(404, {"message": "404 Project Not Found"})
                    return self._send(200, {"id": pid, "path_with_namespace": parts[3]})
                if parts[:3] == ["api", "v4", "projects"] and len(parts) == 5:
                    pid = int(parts[3])
                    if parts[4] == "hooks":
                        page = int((params.get("page") or ["1"])[0])
                        per_page = int((params.get("per_page") or ["100"])[0])
                        with fake.lock:
                            items = list(fake.hooks.get(pid, []))
                        start = (page - 1) * per_page
                        return self._send(200, items[start:start + per_page])
                    if parts[4] == "jobs":
                        page = int((params.get("page") or ["1"])[0])
                        per_page = int((params.get("per_page") or ["100"])[0])
                        with fake.lock:
                            items = list(fake.jobs.get(pid, []))
                        start = (page - 1) * per_page
                        return self._send(200, items[start:start + per_page])
                return self._send(404, {"message": "404 Not Found"})

            def do_POST(self):  # noqa: N802
                if not self._authorized():
                    return self._send(401, {"message": "401 Unauthorized"})
                parts, _ = self._parts()
                payload = self._body()
                with fake.lock:
                    fake.requests.append(("POST", self.path, payload))
                if parts == ["api", "v4", "users"]:
                    with fake.lock:
                        if any(u["username"] == payload.get("username") for u in fake.users.values()):
                            return self._send(400, {"message": "username already taken"})
                        uid = fake._next_id
                        fake._next_id += 1
                        user = {"id": uid, "username": payload["username"], "name": payload.get("name")}
                        fake.users[uid] = user
                    return self._send(201, user)
                if parts[:3] == ["api", "v4", "users"] and len(parts) == 5 \
                        and parts[4] == "personal_access_tokens":
                    uid = int(parts[3])
                    with fake.lock:
                        if uid not in fake.users:
                            return self._send(404, {"message": "404 User Not Found"})
                        scopes = payload.get("granular_scopes")
                        if not isinstance(scopes, list) or not scopes \
                                or not all(isinstance(s, dict) and s.get("access") and s.get("permissions")
                                           for s in scopes):
                            return self._send(400, {"message": "granular_scopes required"})
                        if "scopes" in payload:
                            return self._send(400, {"message": "scopes and granular_scopes are exclusive"})
                        if not isinstance(payload.get("expires_at"), str):
                            return self._send(400, {"message": "expires_at required"})
                        pat_id = fake._next_id
                        fake._next_id += 1
                        raw = f"fake-pat-{pat_id}-{secrets.token_hex(4)}"
                        fake.pats[pat_id] = {"id": pat_id, "user_id": uid, "token": raw,
                                             "expires_at": payload["expires_at"],
                                             "granular_scopes": scopes, "name": payload.get("name")}
                    return self._send(201, {"id": pat_id, "token": raw,
                                            "expires_at": payload["expires_at"],
                                            "granular_scopes": scopes})
                if parts[:3] == ["api", "v4", "projects"] and len(parts) == 5 and parts[4] == "hooks":
                    pid = int(parts[3])
                    with fake.lock:
                        hook_id = fake._next_id
                        fake._next_id += 1
                        hook = {"id": hook_id, **payload}
                        fake.hooks.setdefault(pid, []).append(hook)
                    return self._send(201, hook)
                return self._send(404, {"message": "404 Not Found"})

            def do_PUT(self):  # noqa: N802
                if not self._authorized():
                    return self._send(401, {"message": "401 Unauthorized"})
                parts, _ = self._parts()
                payload = self._body()
                with fake.lock:
                    fake.requests.append(("PUT", self.path, payload))
                if parts[:3] == ["api", "v4", "projects"] and len(parts) == 6 and parts[4] == "hooks":
                    pid, hid = int(parts[3]), int(parts[5])
                    with fake.lock:
                        for i, hook in enumerate(fake.hooks.get(pid, [])):
                            if hook["id"] == hid:
                                fake.hooks[pid][i] = {"id": hid, **payload}
                                return self._send(200, fake.hooks[pid][i])
                    return self._send(404, {"message": "404 Not Found"})
                return self._send(404, {"message": "404 Not Found"})

            def do_DELETE(self):  # noqa: N802
                if not self._authorized():
                    return self._send(401, {"message": "401 Unauthorized"})
                parts, _ = self._parts()
                if parts[:3] == ["api", "v4", "personal_access_tokens"] and len(parts) == 4:
                    with fake.lock:
                        if fake.pats.pop(int(parts[3]), None) is None:
                            return self._send(404, {"message": "404 Not Found"})
                    return self._send(204)
                return self._send(404, {"message": "404 Not Found"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class AdapterTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.roles_path = os.path.join(self.tmp.name, "roles.json")
        with open(self.roles_path, "w", encoding="utf-8") as f:
            json.dump(ROLES, f)
        self.clock = Clock()
        self.state = os.path.join(self.tmp.name, "state")
        self.fake = FakeGitLab()
        self.adapter = self._adapter()

    def _adapter(self, **kwargs):
        return gitlab_adapter.GitLabAdapter(
            self.state, self.roles_path, self.fake.url, self.fake.admin_token, clock=self.clock, **kwargs)

    def tearDown(self):
        self.fake.close()
        self.tmp.cleanup()

    def _audit_lines(self):
        path = os.path.join(self.state, "audit.jsonl")
        with open(path, encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]

    def _quota_rules(self, ci_limit=1.5):
        path = os.path.join(self.tmp.name, "quotas.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"defaults": {"requests_per_minute": 10, "requests_per_day": 100,
                                    "parallel_sessions": 5, "ci_minutes_per_day": ci_limit}}, f)
        return path

    def test_bot_provisioning_is_idempotent(self):
        first = self.adapter.ensure_bot("executor")
        self.assertTrue(first["created"])
        self.assertEqual(first["username"], "forge-bot-executor")
        second = self.adapter.ensure_bot("executor")
        self.assertFalse(second["created"])
        self.assertEqual(second["id"], first["id"])
        self.assertEqual(len(self.fake.users), 1)
        bots = self.adapter.ensure_bots()
        self.assertEqual({b["role"] for b in bots}, {"executor", "reviewer"})
        actions = [x["action"] for x in self._audit_lines()]
        self.assertEqual(actions, ["gitlab.bot_provisioned", "gitlab.bot_provisioned",
                                   "gitlab.bot_provisioned", "gitlab.bot_provisioned"])
        with self.assertRaises(identity.IdentityError) as ctx:
            self.adapter.ensure_bot("nobody")
        self.assertEqual(ctx.exception.code, 404)

    def test_issue_pat_returns_secret_once_without_storing_it(self):
        token, meta = self.adapter.tokens.issue("executor", "SCO-10", ttl_seconds=3600)
        result = self.adapter.issue_pat(meta["id"])
        raw = result["token"]
        self.assertTrue(raw.startswith("fake-pat-"))
        self.assertEqual(result["bot"], "forge-bot-executor")
        self.assertEqual(result["session"], "SCO-10")
        self.assertEqual(result["expires_at"], datetime.fromtimestamp(
            self.clock.now + 3600, timezone.utc).strftime("%Y-%m-%d"))
        stored = self.adapter.tokens.get(meta["id"])
        self.assertEqual(stored["gitlab_token_id"], result["gitlab_token_id"])
        self.assertNotIn(raw, json.dumps(stored))
        self.assertEqual(self.adapter.tokens.validate(token)["id"], meta["id"])

        pat = self.fake.pats[int(result["gitlab_token_id"])]
        self.assertEqual(pat["granular_scopes"], [{
            "access": "selected_memberships",
            "permissions": sorted(set(
                gitlab_adapter.DEFAULT_PERMISSIONS["api"]
                + gitlab_adapter.DEFAULT_PERMISSIONS["write_repository"]
                + gitlab_adapter.DEFAULT_PERMISSIONS["create_mr"]
                + gitlab_adapter.DEFAULT_PERMISSIONS["comment"])),
            "project_ids": [101, 102],
        }])

        with self.assertRaises(identity.IdentityError) as ctx:
            self.adapter.issue_pat(meta["id"])
        self.assertEqual((ctx.exception.code, ctx.exception.error), (409, "gitlab token already issued"))
        with self.assertRaises(identity.IdentityError) as ctx:
            self.adapter.credential(token)
        self.assertEqual(ctx.exception.code, 409)

        db_bytes = b""
        for name in ("forge.db", "forge.db-wal", "forge.db-shm"):
            path = os.path.join(self.state, name)
            if os.path.exists(path):
                with open(path, "rb") as f:
                    db_bytes += f.read()
        self.assertNotIn(raw.encode(), db_bytes)
        self.assertNotIn(raw, json.dumps(self._audit_lines()))
        issued = [x for x in self._audit_lines() if x["action"] == "gitlab.pat_issued"]
        self.assertEqual(len(issued), 1)
        self.assertEqual(issued[0]["bot"], "forge-bot-executor")

    def test_issue_pat_rotation_scope_and_expiry(self):
        _, old = self.adapter.tokens.issue("executor", "SCO-11", ttl_seconds=3600)
        _, new = self.adapter.tokens.rotate(old["id"])
        with self.assertRaises(identity.IdentityError) as ctx:
            self.adapter.issue_pat(old["id"])
        self.assertEqual((ctx.exception.code, ctx.exception.error), (409, "token revoked"))
        result = self.adapter.issue_pat(new["id"])
        self.assertTrue(result["token"].startswith("fake-pat-"))
        self.assertEqual(result["gitlab_token_id"] != old.get("gitlab_token_id"), True)

        _, narrow = self.adapter.tokens.issue("reviewer", "SCO-12", projects=["taibe/forge"], actions=["comment"])
        narrow_result = self.adapter.issue_pat(narrow["id"])
        narrow_pat = self.fake.pats[int(narrow_result["gitlab_token_id"])]
        self.assertEqual(narrow_pat["granular_scopes"][0]["project_ids"], [101])
        self.assertEqual(narrow_pat["granular_scopes"][0]["permissions"],
                         sorted(gitlab_adapter.DEFAULT_PERMISSIONS["comment"]))

        _, expiring = self.adapter.tokens.issue("reviewer", "SCO-13", ttl_seconds=10)
        self.clock.now += 60
        with self.assertRaises(identity.IdentityError) as ctx:
            self.adapter.issue_pat(expiring["id"])
        self.assertEqual((ctx.exception.code, ctx.exception.error), (409, "token expired"))
        with self.assertRaises(identity.IdentityError) as ctx:
            self.adapter.issue_pat("0" * 16)
        self.assertEqual(ctx.exception.code, 404)

    def test_permissions_override_file(self):
        path = os.path.join(self.tmp.name, "perms.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"comment": ["create_note", "custom_perm"]}, f)
        adapter = self._adapter(permissions_path=path)
        _, meta = adapter.tokens.issue("reviewer", "SCO-14", projects=["taibe/forge"], actions=["comment"])
        result = adapter.issue_pat(meta["id"])
        pat = self.fake.pats[int(result["gitlab_token_id"])]
        self.assertEqual(pat["granular_scopes"][0]["permissions"], ["create_note", "custom_perm"])

    def test_audit_failure_rolls_back_pat(self):
        _, meta = self.adapter.tokens.issue("reviewer", "SCO-15", actions=["comment"])
        bot = self.adapter.ensure_bot("reviewer")
        self.adapter.ensure_bot = lambda role: bot

        def boom(*args, **kwargs):
            raise RuntimeError("audit down")

        self.adapter.audit.record = boom
        with self.assertRaises(identity.IdentityError) as ctx:
            self.adapter.issue_pat(meta["id"])
        self.assertEqual(ctx.exception.code, 503)
        self.assertEqual(self.fake.pats, {})
        self.assertIsNone(self.adapter.tokens.get(meta["id"])["gitlab_token_id"])

    def test_credential_http_and_revoke(self):
        token, meta = self.adapter.tokens.issue("executor", "SCO-16", ttl_seconds=3600)
        server = gitlab_adapter.make_server("127.0.0.1", 0, self.adapter, "id-admin-token")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            def call(method, path, headers=None, body=None):
                req = urllib.request.Request(base + path, method=method,
                                             data=None if body is None else json.dumps(body).encode())
                for key, value in (headers or {}).items():
                    req.add_header(key, value)
                try:
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        return resp.status, json.loads(resp.read() or b"{}")
                except urllib.error.HTTPError as e:
                    raw = e.read()
                    return e.code, json.loads(raw) if raw else {}

            status, body = call("POST", "/credentials")
            self.assertEqual(status, 401)
            status, body = call("POST", "/credentials", {"Authorization": "Bearer frg_bad.token"})
            self.assertEqual(status, 401)
            status, body = call("POST", "/credentials", {"Authorization": f"Bearer {token}"})
            self.assertEqual(status, 200)
            raw = body["token"]
            self.assertTrue(raw.startswith("fake-pat-"))
            status, body = call("POST", "/credentials", {"Authorization": f"Bearer {token}"})
            self.assertEqual(status, 409)

            status, body = call("POST", f"/tokens/{meta['id']}/revoke-pat")
            self.assertEqual(status, 401)
            status, body = call("POST", f"/tokens/{meta['id']}/revoke-pat",
                                {"Authorization": "Bearer id-admin-token"})
            self.assertEqual(status, 200)
            self.assertTrue(body["revoked"])
            self.assertEqual(self.fake.pats, {})
            status, body = call("POST", f"/tokens/{meta['id']}/revoke-pat",
                                {"Authorization": "Bearer id-admin-token"})
            self.assertEqual(status, 200)
            self.assertFalse(body["revoked"])

            status, body = call("GET", "/health")
            self.assertEqual((status, body), (200, {"ok": True, "gitlab": True}))
            status, _ = call("GET", "/nope")
            self.assertEqual(status, 404)
            status, _ = call("DELETE", "/credentials")
            self.assertEqual(status, 405)
            self.assertNotIn(raw, json.dumps(self._audit_lines()))
        finally:
            server.shutdown()
            server.server_close()

    def test_webhooks_created_then_updated(self):
        with self.assertRaises(ValueError):
            self.adapter.sync_webhooks()
        adapter = self._adapter(webhook_url="http://127.0.0.1:8088/webhook", webhook_secret="hook-secret")
        first = adapter.sync_webhooks()
        self.assertEqual({x["outcome"] for x in first}, {"created"})
        self.assertEqual(sorted(x["project"] for x in first), ["taibe/boards", "taibe/forge"])
        for pid in (101, 102):
            self.assertEqual(len(self.fake.hooks[pid]), 1)
            hook = self.fake.hooks[pid][0]
            self.assertEqual(hook["url"], "http://127.0.0.1:8088/webhook")
            self.assertEqual(hook["token"], "hook-secret")
            for flag in ("push_events", "issues_events", "merge_requests_events",
                         "note_events", "pipeline_events"):
                self.assertTrue(hook[flag])
        second = adapter.sync_webhooks()
        self.assertEqual({x["outcome"] for x in second}, {"updated"})
        for pid in (101, 102):
            self.assertEqual(len(self.fake.hooks[pid]), 1)
        outcomes = [x["outcome"] for x in self._audit_lines() if x["action"] == "gitlab.webhooks_synced"]
        self.assertEqual(outcomes.count("created"), 2)
        self.assertEqual(outcomes.count("updated"), 2)

    def test_ci_sync_sets_day_total_without_double_count(self):
        adapter = self._adapter(quota_rules_path=self._quota_rules(ci_limit=1.5))
        self.clock.now = int(datetime(2026, 12, 28, 12, tzinfo=timezone.utc).timestamp())
        self.fake.jobs[101] = [
            {"finished_at": "2026-12-28T10:00:00.000Z", "duration": 90.0},
            {"finished_at": "2026-12-28T11:00:00.000Z", "duration": 30.0},
            {"finished_at": "2026-12-27T11:00:00.000Z", "duration": 600.0},
            {"finished_at": None, "duration": None},
            {"finished_at": "2026-12-28T12:00:00.000Z", "duration": 0},
        ]
        first = {x["project"]: x for x in adapter.sync_ci_minutes()}
        self.assertEqual(first["taibe/forge"]["minutes"], 2.0)
        self.assertTrue(first["taibe/forge"]["changed"])
        self.assertFalse(first["taibe/boards"]["changed"])
        status = adapter.quota.ci_status("taibe/forge")
        self.assertEqual(status["used"], 2.0)
        self.assertEqual(status["remaining"], 0.0)
        second = {x["project"]: x for x in adapter.sync_ci_minutes()}
        self.assertFalse(second["taibe/forge"]["changed"])
        self.assertEqual(adapter.quota.ci_status("taibe/forge")["used"], 2.0)
        self.fake.jobs[101].append({"finished_at": "2026-12-28T11:30:00.000Z", "duration": 60.0})
        third = adapter.sync_ci_minutes("taibe/forge")
        self.assertEqual(third[0]["minutes"], 3.0)
        self.assertEqual(adapter.quota.ci_status("taibe/forge")["used"], 3.0)
        synced = [x for x in self._audit_lines() if x["action"] == "gitlab.ci_synced"]
        self.assertEqual(len(synced), 2)
        with self.assertRaises(ValueError):
            adapter.sync_ci_minutes("nope")
        with self.assertRaises(ValueError):
            self.adapter.sync_ci_minutes("taibe/forge")

    def test_ci_sync_paginates_jobs(self):
        adapter = self._adapter(quota_rules_path=self._quota_rules(ci_limit=100))
        self.clock.now = int(datetime(2026, 12, 28, 12, tzinfo=timezone.utc).timestamp())
        self.fake.jobs[101] = [
            {"finished_at": "2026-12-28T10:00:00.000Z", "duration": 6.0}
            for _ in range(101)
        ]
        result = adapter.sync_ci_minutes("taibe/forge")
        self.assertEqual(result[0]["minutes"], 10.1)


class IdentityGitLabFieldTest(unittest.TestCase):
    def test_gitlab_token_id_field_is_attached_once_and_migrated(self):
        with tempfile.TemporaryDirectory() as tmp:
            roles_path = os.path.join(tmp, "roles.json")
            with open(roles_path, "w", encoding="utf-8") as f:
                json.dump(ROLES, f)
            state = os.path.join(tmp, "state")
            svc = identity.TokenService(state, identity.load_roles(roles_path))
            _, meta = svc.issue("reviewer", "SCO-17")
            attached = svc.set_gitlab_token_id(meta["id"], "4242")
            self.assertEqual(attached["gitlab_token_id"], "4242")
            with self.assertRaises(identity.IdentityError) as ctx:
                svc.set_gitlab_token_id(meta["id"], "4343")
            self.assertEqual(ctx.exception.code, 409)
            cleared = svc.clear_gitlab_token_id(meta["id"], "4242")
            self.assertIsNone(cleared["gitlab_token_id"])
            with self.assertRaises(identity.IdentityError) as ctx:
                svc.get("missing")
            self.assertEqual(ctx.exception.code, 404)

            old_state = os.path.join(tmp, "old-state")
            os.makedirs(old_state)
            import sqlite3
            conn = sqlite3.connect(os.path.join(old_state, "forge.db"))
            conn.executescript("""
                CREATE TABLE tokens (
                    id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
                    session TEXT NOT NULL, projects TEXT NOT NULL, actions TEXT NOT NULL,
                    issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
                    rotated_from TEXT, rotated_to TEXT, idempotency_key TEXT UNIQUE,
                    idempotency_request TEXT);
            """)
            conn.close()
            migrated = identity.TokenService(old_state, identity.load_roles(roles_path))
            token, meta = migrated.issue("reviewer", "SCO-18")
            self.assertIsNone(meta["gitlab_token_id"])
            self.assertEqual(migrated.set_gitlab_token_id(meta["id"], "1")["gitlab_token_id"], "1")


class ExampleConfigTest(unittest.TestCase):
    def test_example_permissions_load_with_defaults(self):
        here = os.path.dirname(os.path.abspath(__file__))
        permissions = gitlab_adapter.load_permissions(os.path.join(here, "gitlab_permissions.example.json"))
        self.assertEqual(permissions["comment"], ["create_note"])
        self.assertIn("api", permissions)


if __name__ == "__main__":
    unittest.main()
