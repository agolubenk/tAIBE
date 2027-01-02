#!/usr/bin/env python3
"""Тесты forge identity: роли, выдача/ротация/отзыв токенов, аудит, HTTP."""
import contextlib
import io
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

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


class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        roles_path = os.path.join(self.tmp.name, "roles.json")
        with open(roles_path, "w", encoding="utf-8") as f:
            json.dump(ROLES, f)
        self.roles = identity.load_roles(roles_path)
        self.clock = Clock()
        self.state = os.path.join(self.tmp.name, "state")
        self.svc = identity.TokenService(self.state, self.roles, clock=self.clock)

    def tearDown(self):
        self.tmp.cleanup()

    def _audit_lines(self):
        with open(os.path.join(self.state, "audit.jsonl"), encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]

    def test_issue_returns_working_token_and_meta_without_secret(self):
        token, meta = self.svc.issue("executor", "SCO-1")
        self.assertTrue(token.startswith("frg_"))
        self.assertEqual(meta["role"], "executor")
        self.assertEqual(meta["session"], "SCO-1")
        self.assertEqual(meta["projects"], ["taibe/forge", "taibe/boards"])
        self.assertIsNone(meta["revoked_at"])
        self.assertNotIn("hash", meta)
        self.assertNotIn(token.split(".", 1)[1], json.dumps(meta))
        got = self.svc.validate(token)
        self.assertEqual(got["id"], meta["id"])
        lines = self._audit_lines()
        self.assertEqual([x["action"] for x in lines], ["token.issued"])
        self.assertEqual(lines[0]["token_id"], meta["id"])
        self.assertNotIn(token, json.dumps(lines))

    def test_scope_is_narrowed_and_checked(self):
        token, meta = self.svc.issue("executor", "SCO-2", projects=["taibe/forge"], actions=["api"])
        self.assertEqual(meta["projects"], ["taibe/forge"])
        self.assertEqual(meta["actions"], ["api"])
        self.assertEqual(self.svc.validate(token, project="taibe/forge", action="api")["role"], "executor")
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.validate(token, project="taibe/boards")
        self.assertEqual((ctx.exception.code, ctx.exception.error), (403, "project not in token scope"))
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.validate(token, action="create_mr")
        self.assertEqual(ctx.exception.code, 403)

    def test_issue_rejects_scope_outside_role(self):
        for kwargs, error in [
            ({"projects": ["other/repo"]}, "invalid projects"),
            ({"projects": []}, "invalid projects"),
            ({"actions": ["admin"]}, "invalid actions"),
            ({"actions": []}, "invalid actions"),
        ]:
            with self.assertRaises(identity.IdentityError) as ctx:
                self.svc.issue("reviewer", "SCO-3", **kwargs)
            self.assertEqual(ctx.exception.code, 400)
            self.assertIn(error, ctx.exception.error)
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.issue("nobody", "SCO-3")
        self.assertEqual(ctx.exception.code, 400)
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.issue("reviewer", "  ")
        self.assertEqual(ctx.exception.code, 400)

    def test_ttl_bounds(self):
        token, meta = self.svc.issue("reviewer", "SCO-4", ttl_seconds=60)
        self.assertEqual(meta["expires_at"], identity.iso(self.clock.now + 60))
        self.clock.now += 61
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.validate(token)
        self.assertEqual((ctx.exception.code, ctx.exception.error), (401, "token expired"))
        for bad in (0, -5, identity.MAX_TTL + 1, "60", True):
            with self.assertRaises(identity.IdentityError) as ctx:
                self.svc.issue("reviewer", "SCO-4", ttl_seconds=bad)
            self.assertEqual(ctx.exception.code, 400)

    def test_validate_rejects_garbage_and_tampered_token(self):
        token, _ = self.svc.issue("reviewer", "SCO-5")
        tampered = token[:-1] + ("A" if token[-1] != "A" else "B")
        for bad in ("", "nope", "frg_xyz.secret", tampered, token + "x"):
            with self.assertRaises(identity.IdentityError) as ctx:
                self.svc.validate(bad)
            self.assertEqual(ctx.exception.code, 401)

    def test_revoke_invalidates_token_and_is_idempotent(self):
        token, meta = self.svc.issue("reviewer", "SCO-6")
        revoked = self.svc.revoke(meta["id"])
        self.assertIsNotNone(revoked["revoked_at"])
        self.svc.revoke(meta["id"])
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.validate(token)
        self.assertEqual((ctx.exception.code, ctx.exception.error), (401, "token revoked"))
        self.assertEqual([x["action"] for x in self._audit_lines()], ["token.issued", "token.revoked"])
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.revoke("missing")
        self.assertEqual(ctx.exception.code, 404)

    def test_rotate_invalidates_old_and_keeps_scope(self):
        old, old_meta = self.svc.issue("executor", "SCO-7", projects=["taibe/forge"], actions=["api"])
        new, new_meta = self.svc.rotate(old_meta["id"])
        self.assertNotEqual(old, new)
        self.assertEqual(new_meta["rotated_from"], old_meta["id"])
        self.assertEqual(new_meta["projects"], ["taibe/forge"])
        self.assertEqual(new_meta["actions"], ["api"])
        self.assertEqual(new_meta["session"], "SCO-7")
        self.assertEqual(self.svc.get(old_meta["id"])["rotated_to"], new_meta["id"])
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.validate(old)
        self.assertEqual(ctx.exception.code, 401)
        self.assertEqual(self.svc.validate(new)["id"], new_meta["id"])
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.rotate(old_meta["id"])
        self.assertEqual((ctx.exception.code, ctx.exception.error), (409, "token revoked"))
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.rotate("missing")
        self.assertEqual(ctx.exception.code, 404)
        self.assertEqual([x["action"] for x in self._audit_lines()], ["token.issued", "token.rotated"])

    def test_rotate_does_not_extend_session_expiry(self):
        _, meta = self.svc.issue("reviewer", "SCO-7b", ttl_seconds=100)
        _, rotated = self.svc.rotate(meta["id"], ttl_seconds=5000)
        self.assertEqual(rotated["expires_at"], meta["expires_at"])
        _, rotated_short = self.svc.rotate(rotated["id"], ttl_seconds=10)
        self.assertEqual(rotated_short["expires_at"], identity.iso(self.clock.now + 10))

    def test_audit_mirror_heals_after_crash(self):
        self.svc.issue("reviewer", "SCO-7c")
        self.svc.issue("reviewer", "SCO-7d")
        audit_path = os.path.join(self.state, "audit.jsonl")
        with open(audit_path, encoding="utf-8") as f:
            lines = f.read().splitlines()
        with open(audit_path, "w", encoding="utf-8") as f:
            f.write(lines[0] + "\n" + lines[1][:10])
        healed = identity.TokenService(self.state, self.roles, clock=self.clock)
        with open(audit_path, encoding="utf-8") as f:
            restored = [json.loads(line) for line in f if line.strip()]
        self.assertEqual([x["seq"] for x in restored], [1, 2])
        self.assertEqual(healed.audit_count(), 2)

    def test_audit_mirror_restores_after_file_loss(self):
        self.svc.issue("reviewer", "SCO-7f")
        audit_path = os.path.join(self.state, "audit.jsonl")
        os.remove(audit_path)
        identity.TokenService(self.state, self.roles, clock=self.clock)
        with open(audit_path, encoding="utf-8") as f:
            lines = [json.loads(line) for line in f if line.strip()]
        self.assertEqual([x["seq"] for x in lines], [1])

    def test_issue_survives_broken_audit_mirror(self):
        self.svc.issue("reviewer", "SCO-7g0")
        audit_path = os.path.join(self.state, "audit.jsonl")
        os.remove(audit_path)
        os.mkdir(audit_path)
        token, meta = self.svc.issue("reviewer", "SCO-7g")
        self.assertIsNotNone(token)
        self.assertEqual(self.svc.validate(token)["id"], meta["id"])
        os.rmdir(audit_path)
        identity.TokenService(self.state, self.roles, clock=self.clock)
        with open(audit_path, encoding="utf-8") as f:
            self.assertEqual(len([line for line in f if line.strip()]), 2)

    def test_session_length_and_type_checks(self):
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.issue("reviewer", "S" * (identity.MAX_SESSION + 1))
        self.assertEqual(ctx.exception.code, 400)
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.issue({"role": "x"}, "SCO-7h")
        self.assertEqual(ctx.exception.code, 400)
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.issue("reviewer", "SCO-7h", projects={"taibe/forge"})
        self.assertEqual(ctx.exception.code, 400)

    def test_issue_idempotency_key(self):
        token, meta = self.svc.issue("reviewer", "SCO-7e", idempotency_key="k1")
        self.assertIsNotNone(token)
        again, meta2 = self.svc.issue("reviewer", "SCO-7e", idempotency_key="k1")
        self.assertIsNone(again)
        self.assertEqual(meta2["id"], meta["id"])
        self.assertEqual(self.svc.count(), 1)
        self.assertEqual(self.svc.audit_count(), 1)
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.issue("reviewer", "SCO-OTHER", idempotency_key="k1")
        self.assertEqual(ctx.exception.code, 409)

    def test_idempotency_key_ignores_scope_order_and_default_ttl_form(self):
        token, meta = self.svc.issue("executor", "SCO-7f", projects=["taibe/boards", "taibe/forge"],
                                     actions=["comment", "api"], idempotency_key="k2")
        self.assertIsNotNone(token)
        again, meta2 = self.svc.issue("executor", "SCO-7f", projects=["taibe/forge", "taibe/boards"],
                                      actions=["api", "comment"], ttl_seconds=identity.DEFAULT_TTL,
                                      idempotency_key="k2")
        self.assertIsNone(again)
        self.assertEqual(meta2["id"], meta["id"])
        self.assertEqual(self.svc.count(), 1)

    def test_rotate_expired_is_rejected(self):
        _, meta = self.svc.issue("reviewer", "SCO-8", ttl_seconds=10)
        self.clock.now += 11
        with self.assertRaises(identity.IdentityError) as ctx:
            self.svc.rotate(meta["id"])
        self.assertEqual((ctx.exception.code, ctx.exception.error), (409, "token expired"))

    def test_roles_file_validation(self):
        dup = os.path.join(self.tmp.name, "dup.json")
        with open(dup, "w", encoding="utf-8") as f:
            f.write('{"roles": {"a": {"username": "u", "projects": ["x/y"], "actions": ["api"]},'
                    ' "a": {"username": "u", "projects": ["x/y"], "actions": ["api"]}}}')
        with self.assertRaises(ValueError):
            identity.load_roles(dup)
        bad = [
            {},
            {"roles": {}},
            {"roles": {"x": {"username": "u", "projects": ["a/b"], "actions": ["api"], "extra": 1}}},
            {"roles": {"x": {"projects": ["a/b"], "actions": ["api"]}}},
            {"roles": {"x": {"username": "u", "projects": ["nope"], "actions": ["api"]}}},
            {"roles": {"x": {"username": "u", "projects": ["a/b"], "actions": []}}},
        ]
        for i, data in enumerate(bad):
            path = os.path.join(self.tmp.name, f"bad{i}.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f)
            with self.assertRaises(ValueError):
                identity.load_roles(path)

    def test_concurrent_issues_do_not_collide(self):
        tokens = []
        lock = threading.Lock()

        def worker():
            token, _ = self.svc.issue("reviewer", "SCO-9")
            with lock:
                tokens.append(token)

        threads = [threading.Thread(target=worker) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(set(tokens)), 8)
        self.assertEqual(self.svc.count(), 8)


class HttpTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        roles_path = os.path.join(self.tmp.name, "roles.json")
        with open(roles_path, "w", encoding="utf-8") as f:
            json.dump(ROLES, f)
        self.svc = identity.TokenService(os.path.join(self.tmp.name, "state"), identity.load_roles(roles_path))
        self.admin = "admin-secret"
        self.server = identity.make_server("127.0.0.1", 0, self.svc, self.admin)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _call(self, method, path, body=None, headers=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method=method,
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode())

    def test_full_lifecycle_over_http(self):
        auth = {"Authorization": f"Bearer {self.admin}"}
        code, body = self._call("POST", "/tokens", {"role": "executor", "session": "SCO-10"},
                                {**auth, "Idempotency-Key": "req-1"})
        self.assertEqual(code, 201)
        token, token_id = body["token"], body["meta"]["id"]
        code, body = self._call("POST", "/tokens", {"role": "executor", "session": "SCO-10"},
                                {**auth, "Idempotency-Key": "req-1"})
        self.assertEqual(code, 200)
        self.assertIsNone(body["token"])
        self.assertEqual(body["meta"]["id"], token_id)

        code, body = self._call("POST", "/validate", {"token": token, "project": "taibe/forge", "action": "api"})
        self.assertEqual(code, 200)
        self.assertEqual(body["token"]["id"], token_id)

        code, body = self._call("GET", f"/tokens/{token_id}")
        self.assertEqual(code, 200)
        self.assertNotIn("hash", body["token"])

        code, body = self._call("POST", f"/tokens/{token_id}/rotate", {}, auth)
        self.assertEqual(code, 201)
        new_token, new_id = body["token"], body["meta"]["id"]
        code, _ = self._call("POST", "/validate", {"token": token})
        self.assertEqual(code, 401)
        code, _ = self._call("POST", "/validate", {"token": new_token})
        self.assertEqual(code, 200)

        code, body = self._call("POST", f"/tokens/{new_id}/revoke", {}, auth)
        self.assertEqual(code, 200)
        self.assertIsNotNone(body["token"]["revoked_at"])
        code, body = self._call("POST", "/validate", {"token": new_token})
        self.assertEqual(code, 401)

        code, body = self._call("GET", "/health")
        self.assertEqual(code, 200)
        self.assertTrue(body["ok"])

    def test_admin_token_required_for_mutations(self):
        code, body = self._call("POST", "/tokens", {"role": "reviewer", "session": "SCO-11"})
        self.assertEqual((code, body["error"]), (401, "admin token required"))
        ro_svc = identity.TokenService(os.path.join(self.tmp.name, "state-ro"), self.svc.roles)
        ro_server = identity.make_server("127.0.0.1", 0, ro_svc, "")
        ro_port = ro_server.server_address[1]
        ro_thread = threading.Thread(target=ro_server.serve_forever, daemon=True)
        ro_thread.start()
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{ro_port}/tokens",
                                         data=json.dumps({"role": "reviewer", "session": "SCO-11"}).encode(),
                                         method="POST", headers={"Content-Type": "application/json"})
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req, timeout=5)
            self.assertEqual(ctx.exception.code, 401)
        finally:
            ro_server.shutdown()
            ro_server.server_close()
        code, _ = self._call("POST", "/tokens", {"role": "reviewer", "session": "SCO-11"},
                             {"Authorization": "Bearer wrong"})
        self.assertEqual(code, 401)
        code, body = self._call("POST", "/tokens", {"role": "reviewer", "session": "SCO-11"},
                                {"Authorization": f"Bearer {self.admin}"})
        self.assertEqual(code, 201)
        code, _ = self._call("POST", f"/tokens/{body['meta']['id']}/revoke", {})
        self.assertEqual(code, 401)

    def test_bad_http_framing_gets_json_errors(self):
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.putrequest("POST", "/validate", skip_accept_encoding=True)
        conn.putheader("Content-Type", "application/json")
        conn.putheader("Content-Length", "abc")
        conn.endheaders()
        resp = conn.getresponse()
        self.assertEqual(resp.status, 400)
        self.assertFalse(json.loads(resp.read().decode())["ok"])
        conn.close()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("POST", "/validate", body=b"\xff\xfe", headers={"Content-Type": "application/json",
                                                                      "Content-Length": "2"})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 400)
        conn.close()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("DELETE", "/tokens/x")
        resp = conn.getresponse()
        self.assertEqual(resp.status, 405)
        self.assertFalse(json.loads(resp.read().decode())["ok"])
        conn.close()

    def test_bad_requests(self):
        auth = {"Authorization": f"Bearer {self.admin}"}
        code, body = self._call("POST", "/tokens", {"role": "reviewer"}, auth)
        self.assertEqual((code, body["ok"]), (400, False))
        code, body = self._call("POST", "/validate", {"token": "frg_bad"})
        self.assertEqual(code, 401)
        code, _ = self._call("GET", "/tokens/missing")
        self.assertEqual(code, 404)
        code, _ = self._call("POST", "/tokens/missing/rotate", {}, auth)
        self.assertEqual(code, 404)
        code, _ = self._call("POST", "/nope", {})
        self.assertEqual(code, 404)
        code, body = self._call("POST", "/tokens", {"role": {"x": 1}, "session": "S"}, auth)
        self.assertEqual((code, body["error"]), (400, "unknown role"))
        code, body = self._call("POST", "/tokens", {"role": "reviewer", "session": "S"},
                                {**auth, "Idempotency-Key": "http-1"})
        self.assertEqual(code, 201)
        code, body = self._call("POST", "/tokens", {"role": "reviewer", "session": "S2"},
                                {**auth, "Idempotency-Key": "http-1"})
        self.assertEqual((code, body["ok"]), (409, False))
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/validate", data=b"{not json", method="POST",
                                     headers={"Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)


class MainCliTest(unittest.TestCase):
    def _main_with_roles(self, content):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "roles.json")
            with open(path, "w", encoding="utf-8") as f:
                f.write(content)
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = identity.main(["--state", tmp, "--roles", path])
        return code, err.getvalue()

    def test_missing_roles_file_is_clean_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = identity.main(["--state", tmp, "--roles", os.path.join(tmp, "missing.json")])
        self.assertEqual(code, 2)
        self.assertIn("forge identity:", err.getvalue())
        self.assertNotIn("Traceback", err.getvalue())

    def test_invalid_roles_json_is_clean_error(self):
        code, err = self._main_with_roles("{not json")
        self.assertEqual(code, 2)
        self.assertIn("forge identity:", err)
        self.assertNotIn("Traceback", err)

    def test_wrong_shape_roles_json_is_clean_error(self):
        code, err = self._main_with_roles('{"roles": []}')
        self.assertEqual(code, 2)
        self.assertIn("forge identity:", err)
        self.assertNotIn("Traceback", err)


class ExampleConfigTest(unittest.TestCase):
    def test_example_roles_load_and_actions_have_gitlab_permissions(self):
        here = os.path.dirname(os.path.abspath(__file__))
        roles = identity.load_roles(os.path.join(here, "roles.example.json"))
        self.assertTrue(roles)
        with open(os.path.join(here, "gitlab_permissions.example.json"), encoding="utf-8") as f:
            permissions = json.load(f)
        actions = {action for role in roles.values() for action in role.actions}
        self.assertEqual(sorted(actions - set(permissions)), [])


if __name__ == "__main__":
    unittest.main()
