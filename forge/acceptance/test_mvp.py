#!/usr/bin/env python3
"""Тесты forge acceptance: чек-лист приёмки MVP против фейкового GitLab CE."""
import json
import os
import secrets
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import mvp


class FakeStand:
    """Минимальный GitLab CE: проекты, ветки, MR, notes, пайплайны, PAT, вебхуки."""

    def __init__(self, admin_token="fake-admin-token", pat_admin_leak=False):
        self.admin_token = admin_token
        self.pat_admin_leak = pat_admin_leak
        self.lock = threading.Lock()
        self.projects = {}
        self.users = {}
        self.pats = {}
        self.branches = {}
        self.files = {}
        self.mrs = {}
        self.notes = {}
        self.pipelines = {}
        self.hooks = {}
        self._next = {"project": 100, "user": 200, "pat": 300, "hook": 400, "mr": 1}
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
                return json.loads(self.rfile.read(length) or b"{}") if length else {}

            def _admin(self):
                return self.headers.get("PRIVATE-TOKEN", "") == fake.admin_token

            def _pat(self):
                token = self.headers.get("PRIVATE-TOKEN", "")
                with fake.lock:
                    return fake.pats.get(token)

            def _authorized(self, write=False):
                if self._admin():
                    return True
                info = self._pat()
                if info is not None and not info["revoked"]:
                    return True
                self._send(401 if info is not None or not write else 403, {"message": "Unauthorized"})
                return False

            def _parts(self):
                parsed = urllib.parse.urlsplit(self.path)
                parts = [urllib.parse.unquote(p) for p in parsed.path.split("/") if p]
                rest = parts[2:] if parts[:2] == ["api", "v4"] else parts
                return rest, parsed.query

            def do_GET(self):  # noqa: N802
                rest, query = self._parts()
                if rest == ["-", "health"]:
                    return self._send(200, {"status": "ok"})
                if not self._authorized():
                    return
                if rest == ["version"]:
                    return self._send(200, {"version": "19.7.0-ce.0"})
                if rest == ["admin", "users"]:
                    if self._admin() or fake.pat_admin_leak:
                        return self._send(200, [])
                    return self._send(403, {"message": "403 Forbidden"})
                if rest == ["users"]:
                    username = urllib.parse.parse_qs(query).get("username", [""])[0]
                    with fake.lock:
                        found = [u for u in fake.users.values() if u["username"] == username]
                    return self._send(200, found)
                if len(rest) == 2 and rest[0] == "projects":
                    with fake.lock:
                        project = fake.projects.get(rest[1])
                    if project is None:
                        return self._send(404, {"message": "404 Project Not Found"})
                    return self._send(200, project)
                if len(rest) == 3 and rest[0] == "projects" and rest[2] == "pipelines":
                    ref = urllib.parse.parse_qs(query).get("ref", [""])[0]
                    with fake.lock:
                        items = [p for p in fake.pipelines.get(int(rest[1]), []) if p["ref"] == ref]
                    return self._send(200, items)
                if len(rest) == 3 and rest[0] == "projects" and rest[2] == "hooks":
                    with fake.lock:
                        items = list(fake.hooks.get(int(rest[1]), []))
                    return self._send(200, items)
                if len(rest) == 4 and rest[0] == "projects" and rest[2] == "merge_requests":
                    with fake.lock:
                        mr = fake.mrs.get((int(rest[1]), int(rest[3])))
                    if mr is None:
                        return self._send(404, {"message": "404 Not found"})
                    return self._send(200, mr)
                return self._send(404, {"message": "404 Not found"})

            def do_POST(self):  # noqa: N802
                rest, _ = self._parts()
                payload = self._body()
                if rest == ["projects"]:
                    if not self._admin():
                        return self._send(403, {"message": "403 Forbidden"})
                    with fake.lock:
                        pid = fake._next["project"]
                        fake._next["project"] += 1
                        path = payload.get("path") or f"project-{pid}"
                        project = {"id": pid, "path_with_namespace": f"root/{path}",
                                   "default_branch": "main", "web_url": f"http://stand/root/{path}"}
                        fake.projects[str(pid)] = project
                        fake.projects[project["path_with_namespace"]] = project
                        fake.branches[pid] = {"main"}
                        fake.hooks[pid] = []
                        fake.pipelines[pid] = []
                    return self._send(201, project)
                if not self._authorized(write=True):
                    return
                if len(rest) == 4 and rest[0] == "projects" and rest[2] == "repository" \
                        and rest[3] == "branches":
                    pid = int(rest[1])
                    with fake.lock:
                        fake.branches.setdefault(pid, set()).add(payload["branch"])
                    return self._send(201, {"name": payload["branch"]})
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "repository" \
                        and rest[3] == "files":
                    pid = int(rest[1])
                    fname = rest[4]
                    with fake.lock:
                        fake.files[(pid, payload["branch"], fname)] = payload.get("content", "")
                        if fname.endswith(".gitlab-ci.yml"):
                            fake.pipelines.setdefault(pid, []).append(
                                {"id": len(fake.pipelines.get(pid, [])) + 1,
                                 "ref": payload["branch"], "status": "success"})
                    return self._send(201, {"file_path": fname, "branch": payload["branch"]})
                if len(rest) == 3 and rest[0] == "projects" and rest[2] == "merge_requests":
                    pid = int(rest[1])
                    with fake.lock:
                        iid = fake._next["mr"]
                        fake._next["mr"] += 1
                        mr = {"iid": iid, "state": "opened",
                              "source_branch": payload["source_branch"],
                              "target_branch": payload["target_branch"],
                              "title": payload.get("title", ""), "project_id": pid}
                        fake.mrs[(pid, iid)] = mr
                        fake.notes[(pid, iid)] = []
                    return self._send(201, mr)
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "merge_requests" \
                        and rest[4] == "notes":
                    pid, iid = int(rest[1]), int(rest[3])
                    with fake.lock:
                        fake.notes.setdefault((pid, iid), []).append(payload.get("body", ""))
                    return self._send(201, {"id": len(fake.notes[(pid, iid)])})
                if len(rest) == 3 and rest[0] == "projects" and rest[2] == "hooks":
                    if not self._admin():
                        return self._send(403, {"message": "403 Forbidden"})
                    pid = int(rest[1])
                    with fake.lock:
                        hid = fake._next["hook"]
                        fake._next["hook"] += 1
                        hook = {"id": hid, **payload}
                        fake.hooks.setdefault(pid, []).append(hook)
                    return self._send(201, hook)
                if len(rest) == 6 and rest[0] == "projects" and rest[2] == "hooks" \
                        and rest[4] == "test":
                    if not self._admin():
                        return self._send(403, {"message": "403 Forbidden"})
                    return self._send(201, {"message": "201 Created"})
                if rest == ["users"]:
                    if not self._admin():
                        return self._send(403, {"message": "403 Forbidden"})
                    with fake.lock:
                        uid = fake._next["user"]
                        fake._next["user"] += 1
                        user = {"id": uid, "username": payload.get("username")}
                        fake.users[str(uid)] = user
                    return self._send(201, user)
                if len(rest) == 3 and rest[0] == "users" and rest[2] == "personal_access_tokens":
                    if not self._admin():
                        return self._send(403, {"message": "403 Forbidden"})
                    with fake.lock:
                        gid = fake._next["pat"]
                        fake._next["pat"] += 1
                        raw = f"glpat-{secrets.token_hex(6)}"
                        scopes = payload.get("granular_scopes") or []
                        project_ids = sorted({p for s in scopes if isinstance(s, dict)
                                              for p in s.get("project_ids", [])})
                        fake.pats[raw] = {"id": gid, "user_id": int(rest[1]),
                                          "project_ids": project_ids, "revoked": False}
                    return self._send(201, {"id": gid, "token": raw})
                return self._send(404, {"message": "404 Not found"})

            def do_PUT(self):  # noqa: N802
                rest, _ = self._parts()
                if not self._authorized(write=True):
                    return
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "merge_requests" \
                        and rest[4] == "merge":
                    pid, iid = int(rest[1]), int(rest[3])
                    with fake.lock:
                        mr = fake.mrs.get((pid, iid))
                        if mr is None:
                            return self._send(404, {"message": "404 Not found"})
                        mr["state"] = "merged"
                    return self._send(200, mr)
                return self._send(404, {"message": "404 Not found"})

            def do_DELETE(self):  # noqa: N802
                rest, _ = self._parts()
                if not self._admin():
                    return self._send(403, {"message": "403 Forbidden"})
                if len(rest) == 2 and rest[0] == "projects":
                    pid = int(rest[1])
                    with fake.lock:
                        for key in [k for k, v in fake.projects.items() if v["id"] == pid]:
                            fake.projects.pop(key, None)
                    return self._send(202, {"message": "202 Accepted"})
                if len(rest) == 2 and rest[0] == "personal_access_tokens":
                    gid = int(rest[1])
                    with fake.lock:
                        for info in fake.pats.values():
                            if info["id"] == gid:
                                info["revoked"] = True
                    return self._send(204)
                return self._send(404, {"message": "404 Not found"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class AcceptanceTest(unittest.TestCase):
    def setUp(self):
        self.stand = FakeStand()
        self.tmp = tempfile.TemporaryDirectory()
        self.roles = os.path.join(self.tmp.name, "roles.json")
        with open(self.roles, "w", encoding="utf-8") as f:
            json.dump({"roles": {"executor": {
                "username": "forge-bot-executor",
                "projects": ["root/placeholder"],
                "actions": ["api", "write_repository", "create_mr", "comment"],
            }}}, f)

    def tearDown(self):
        self.stand.close()
        self.tmp.cleanup()

    def _args(self, extra=()):
        return mvp.build_parser().parse_args([
            "--gitlab-url", self.stand.url, "--gitlab-token", self.stand.admin_token,
            "--roles", self.roles, "--allow-http", "--state-dir",
            os.path.join(self.tmp.name, "state"), "--stamp", "test", *extra,
        ])

    def _by_id(self, result):
        return {c["id"]: c for c in result["checks"]}

    def test_full_acceptance_passes_on_fake_stand(self):
        result = mvp.run_acceptance(self._args())
        checks = self._by_id(result)
        failed = [c for c in result["checks"] if c["status"] == "fail"]
        self.assertEqual(failed, [], failed)
        for check_id in ("stand.version", "cycle.project", "cycle.branch_mr",
                         "cycle.ci", "cycle.merge", "agent.pat", "bus.local",
                         "audit.journal", "quota.refusal"):
            self.assertEqual(checks[check_id]["status"], "pass", checks[check_id])
        self.assertEqual(checks["stand.https"]["status"], "warn")
        self.assertTrue(result["ok"])

    def test_test_project_is_removed_after_run(self):
        mvp.run_acceptance(self._args())
        self.assertEqual(self.stand.projects, {})

    def test_test_project_is_kept_with_keep_flag(self):
        mvp.run_acceptance(self._args(["--keep"]))
        self.assertEqual(len(self.stand.projects), 2)  # id и path_with_namespace

    def test_http_fails_without_allow_http(self):
        args = self._args()
        args.allow_http = False
        result = mvp.run_acceptance(args)
        checks = self._by_id(result)
        self.assertEqual(checks["stand.https"]["status"], "fail")
        self.assertFalse(result["ok"])

    def test_agent_scope_leak_fails(self):
        self.stand.pat_admin_leak = True
        result = mvp.run_acceptance(self._args())
        checks = self._by_id(result)
        self.assertEqual(checks["agent.pat"]["status"], "fail")
        self.assertIn("админский запрос", checks["agent.pat"]["detail"])

    def test_https_scheme_check(self):
        self.assertEqual(mvp.check_scheme("https://stand.example", False)["status"], "pass")
        self.assertEqual(mvp.check_scheme("http://stand.example", False)["status"], "fail")
        self.assertEqual(mvp.check_scheme("http://stand.example", True)["status"], "warn")

    def test_local_checks(self):
        self.assertEqual(mvp.check_quota("t")["status"], "pass")
        self.assertEqual(mvp.check_audit(os.path.join(self.tmp.name, "audit-state"), "t")["status"], "pass")
        self.assertEqual(mvp.check_bus_local("t")["status"], "pass")

    def test_cli_requires_url_and_token(self):
        self.assertEqual(mvp.main([]), 2)

    def test_cli_returns_zero_on_pass(self):
        code = mvp.main(["--gitlab-url", self.stand.url, "--gitlab-token", self.stand.admin_token,
                         "--roles", self.roles, "--allow-http", "--state-dir",
                         os.path.join(self.tmp.name, "cli-state"), "--stamp", "cli"])
        self.assertEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
