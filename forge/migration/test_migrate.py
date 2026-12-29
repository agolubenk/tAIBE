#!/usr/bin/env python3
"""Тесты forge migration: инвентарь GitHub, импорт GitLab, зеркало чтения, сверка, ворота отключения."""
import contextlib
import io
import json
import os
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import migrate

REPOS = [
    {"id": 11, "full_name": "acme/alpha", "default_branch": "main", "archived": False,
     "private": True, "has_issues": True, "open_issues_count": 2,
     "html_url": "https://github.com/acme/alpha"},
    {"id": 22, "full_name": "acme/beta", "default_branch": "dev", "archived": False,
     "private": True, "has_issues": True, "open_issues_count": 0,
     "html_url": "https://github.com/acme/beta"},
]
GITHUB_ISSUES = {
    "acme/alpha": [{"number": 1}, {"number": 2}, {"number": 3}, {"number": 4, "pull_request": {}}],
    "acme/beta": [{"number": 1}],
}


def start_server(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def _page(items, query):
    per_page = int(query.get("per_page", ["100"])[0])
    page = int(query.get("page", ["1"])[0])
    return items[(page - 1) * per_page: page * per_page]


class FakeGitHub:
    token = "gh-test"

    def __init__(self):
        self.repos = [dict(r) for r in REPOS]
        self.issues = {k: [dict(i) for i in v] for k, v in GITHUB_ISSUES.items()}
        self.orgs = {"acme", "acme-empty"}
        self.users = {"solo"}
        self.requests = []

    def repos_for(self, path):
        parts = path.strip("/").split("/")
        if len(parts) == 3 and parts[2] == "repos":
            if parts[0] == "orgs" and parts[1] in self.orgs:
                return [r for r in self.repos if r["full_name"].startswith(parts[1] + "/")]
            if parts[0] == "users" and parts[1] in self.users:
                return [r for r in self.repos if r["full_name"].startswith(parts[1] + "/")]
        return None

    def repo(self, full_name):
        for r in self.repos:
            if r["full_name"] == full_name:
                return r
        return None


class GitHubHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, code, payload=None):
        body = json.dumps(payload).encode() if payload is not None else b""
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _handle(self, method):
        gh = self.server.state
        if self.headers.get("Authorization") != f"Bearer {gh.token}":
            return self._send(401, {"message": "Bad credentials"})
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length).decode("utf-8")) if length else None
        gh.requests.append((method, parsed.path, query, body))
        path = parsed.path
        repos = gh.repos_for(path)
        if method == "GET" and repos is not None:
            return self._send(200, _page(repos, query))
        parts = path.strip("/").split("/")
        if len(parts) >= 3 and parts[0] == "repos":
            full_name = "/".join(parts[1:3])
            if method == "GET" and len(parts) == 3:
                repo = gh.repo(full_name)
                return self._send(200, repo) if repo else self._send(404, {"message": "Not Found"})
            if method == "PATCH" and len(parts) == 3:
                repo = gh.repo(full_name)
                if not repo:
                    return self._send(404, {"message": "Not Found"})
                if isinstance(body, dict) and "archived" in body:
                    repo["archived"] = bool(body["archived"])
                return self._send(200, repo)
            if method == "GET" and len(parts) == 4 and parts[3] == "issues":
                issues = gh.issues.get(full_name)
                if issues is None:
                    return self._send(404, {"message": "Not Found"})
                return self._send(200, _page(issues, query))
        return self._send(404, {"message": "Not Found"})

    def do_GET(self):
        self._handle("GET")

    def do_PATCH(self):
        self._handle("PATCH")


class FakeGitLab:
    token = "gl-test"

    def __init__(self):
        self.next_id = 100
        self.projects = {}
        self.existing = {}
        self.issues = {}
        self.status_plan = {}
        self.fail_duplicate = False
        self.requests = []

    def status_for(self, project_id):
        plan = self.status_plan.get(project_id)
        if not plan:
            return "finished"
        if len(plan) > 1:
            return plan.pop(0)
        return plan[0]


class GitLabHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, code, payload=None):
        body = json.dumps(payload).encode() if payload is not None else b""
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _handle(self, method):
        gl = self.server.state
        if self.headers.get("PRIVATE-TOKEN") != gl.token:
            return self._send(401, {"message": "401 Unauthorized"})
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length).decode("utf-8")) if length else None
        gl.requests.append((method, parsed.path, query, body))
        path = parsed.path
        if method == "POST" and path == "/api/v4/import/github":
            if not isinstance(body, dict):
                return self._send(400, {"message": "bad body"})
            for key in ("personal_access_token", "repo_id", "target_namespace"):
                if not body.get(key):
                    return self._send(400, {"message": {"error": [f"{key} is missing"]}})
            repo_id = body["repo_id"]
            if gl.fail_duplicate:
                return self._send(400, {"message": {"name": ["has already been taken"]}})
            if repo_id in gl.projects:
                return self._send(400, {"message": {"name": ["has already been taken"]}})
            project_id = gl.next_id
            gl.next_id += 1
            gl.projects[repo_id] = project_id
            gl.issues.setdefault(project_id, [])
            return self._send(201, {"id": project_id, "import_status": "scheduled"})
        if path.startswith("/api/v4/projects/"):
            rest = path[len("/api/v4/projects/"):]
            if method == "GET" and rest.endswith("/import"):
                raw_id = rest[:-len("/import")]
                if not raw_id.isdigit():
                    return self._send(404, {"message": "404 Project Not Found"})
                return self._send(200, {"import_status": gl.status_for(int(raw_id))})
            if method == "GET" and rest.endswith("/issues"):
                raw_id = rest[:-len("/issues")]
                if not raw_id.isdigit():
                    return self._send(404, {"message": "404 Project Not Found"})
                return self._send(200, _page(gl.issues.get(int(raw_id), []), query))
            if method == "GET":
                full_path = urllib.parse.unquote(rest)
                project = gl.existing.get(full_path)
                if project is None:
                    return self._send(404, {"message": "404 Project Not Found"})
                return self._send(200, project)
        return self._send(404, {"message": "404 Not Found"})

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")


class MigrationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = os.path.join(self.tmp.name, "state")
        self.gh = FakeGitHub()
        self.gh_server = start_server(GitHubHandler)
        self.gh_server.state = self.gh
        self.gh_url = f"http://127.0.0.1:{self.gh_server.server_address[1]}"
        self.gl = FakeGitLab()
        self.gl_server = start_server(GitLabHandler)
        self.gl_server.state = self.gl
        self.gl_url = f"http://127.0.0.1:{self.gl_server.server_address[1]}"
        self.gh_client = migrate.github_client(self.gh.token, self.gh_url)
        self.gl_client = migrate.gitlab_client(self.gl.token, self.gl_url)
        self.state = migrate.MigrationState(self.state_dir)

    def tearDown(self):
        for server in (self.gh_server, self.gl_server):
            server.shutdown()
            server.server_close()
        self.tmp.cleanup()

    def _import_all(self):
        migrate.plan_repos(self.state, self.gh_client, "acme", "forge")
        return migrate.import_repos(self.state, self.gl_client, self.gh.token, wait=True, poll_interval=0)

    def _set_issue_counts(self):
        alpha_pid = self.gl.projects[11]
        beta_pid = self.gl.projects[22]
        self.gl.issues[alpha_pid] = [{"iid": 1}, {"iid": 2}, {"iid": 3}]
        self.gl.issues[beta_pid] = [{"iid": 1}]

    def test_inventory_paginates_and_falls_back_to_user(self):
        repos = migrate.list_repos(self.gh_client, "acme", per_page=1)
        self.assertEqual([r["full_name"] for r in repos], ["acme/alpha", "acme/beta"])
        self.assertEqual(repos[0]["id"], 11)
        self.assertFalse(repos[0]["archived"])
        self.assertEqual(repos[0]["name"], "alpha")

        repos = migrate.list_repos(self.gh_client, "solo")
        self.assertEqual(repos, [])
        org_paths = [r[1] for r in self.gh.requests]
        self.assertIn("/orgs/solo/repos", org_paths)
        self.assertIn("/users/solo/repos", org_paths)
        with self.assertRaises(migrate.ApiError):
            migrate.list_repos(self.gh_client, "nobody")
        with self.assertRaises(ValueError):
            migrate.github_client("", self.gh_url)
        with self.assertRaises(ValueError):
            migrate.gitlab_client("", self.gl_url)

    def test_import_starts_native_github_import_and_waits(self):
        migrate.plan_repos(self.state, self.gh_client, "acme", "forge")
        for project_id in (100, 101):
            self.gl.status_plan[project_id] = ["scheduled", "started", "finished"]
        result = migrate.import_repos(self.state, self.gl_client, self.gh.token,
                                      wait=True, poll_interval=0)
        self.assertEqual(len(result["started"]), 2)
        rows = self.state.rows()
        self.assertEqual([r["import_status"] for r in rows], ["finished", "finished"])
        self.assertTrue(all(r["gitlab_project_id"] for r in rows))

        posts = [r for r in self.gl.requests if r[0] == "POST" and r[1] == "/api/v4/import/github"]
        self.assertEqual(len(posts), 2)
        payload = posts[0][3]
        self.assertEqual(payload["personal_access_token"], self.gh.token)
        self.assertEqual(payload["target_namespace"], "forge")
        self.assertIn(payload["repo_id"], (11, 22))
        self.assertTrue(payload["optional_stages"]["single_endpoint_notes_import"])
        self.assertTrue(payload["optional_stages"]["attachments_import"])

        before = len(self.gl.requests)
        migrate.import_repos(self.state, self.gl_client, self.gh.token)
        posts = [r for r in self.gl.requests[before:]
                 if r[0] == "POST" and r[1] == "/api/v4/import/github"]
        self.assertEqual(posts, [])

    def test_import_adopts_existing_project(self):
        self.state.plan([migrate._normalize_repo(REPOS[0])], "forge")
        self.gl.fail_duplicate = True
        self.gl.existing["forge/alpha"] = {"id": 555, "import_status": "finished"}
        self.gl.status_plan[555] = ["finished"]
        result = migrate.import_repos(self.state, self.gl_client, self.gh.token)
        self.assertEqual(result["started"][0]["project_id"], 555)
        row = self.state.rows()[0]
        self.assertEqual(row["gitlab_project_id"], 555)
        self.assertEqual(row["import_status"], "finished")
        paths = [r[1] for r in self.gl.requests]
        self.assertIn("/api/v4/projects/forge%2Falpha", paths)

    def test_import_failed_status_is_recorded(self):
        self.state.plan([migrate._normalize_repo(REPOS[0])], "forge")
        self.gl.status_plan[100] = ["failed"]
        migrate.import_repos(self.state, self.gl_client, self.gh.token)
        row = self.state.rows()[0]
        self.assertEqual(row["import_status"], "failed")

    def test_mirror_archives_only_finished_imports(self):
        self.state.plan([migrate._normalize_repo(REPOS[0])], "forge")
        result = migrate.mirror_readonly(self.state, self.gh_client)
        self.assertFalse(result["ok"])
        self.assertIn("not imported", result["repos"][0]["error"])
        self.assertEqual(self.gh.repo("acme/alpha")["archived"], False)

        self.gl.status_plan[100] = ["finished"]
        migrate.import_repos(self.state, self.gl_client, self.gh.token)
        result = migrate.mirror_readonly(self.state, self.gh_client)
        self.assertTrue(result["ok"])
        self.assertEqual(self.gh.repo("acme/alpha")["archived"], True)
        self.assertEqual(self.state.rows()[0]["archived"], 1)

        patches = [r for r in self.gh.requests if r[0] == "PATCH" and r[1] == "/repos/acme/alpha"]
        self.assertEqual(patches[0][3], {"archived": True})

        again = migrate.mirror_readonly(self.state, self.gh_client)
        self.assertTrue(again["ok"])
        self.assertEqual(self.state.rows()[0]["archived"], 1)

    def test_verify_compares_issue_counts(self):
        result = self._import_all()
        self.assertEqual(len(result["started"]), 2)
        alpha_pid = self.gl.projects[11]
        beta_pid = self.gl.projects[22]
        self.gl.issues[alpha_pid] = [{"iid": 1}, {"iid": 2}]
        self.gl.issues[beta_pid] = [{"iid": 1}]

        report = migrate.verify_migration(self.state, self.gh_client, self.gl_client)
        self.assertFalse(report["ok"])
        by_repo = {r["repo"]: r for r in report["repos"]}
        self.assertEqual(by_repo["acme/alpha"]["github_issues"], 3)
        self.assertEqual(by_repo["acme/alpha"]["gitlab_issues"], 2)
        self.assertIn("mismatch", by_repo["acme/alpha"]["error"])
        self.assertIsNone(self.state.row(11)["verified_at"])

        self._set_issue_counts()
        report = migrate.verify_migration(self.state, self.gh_client, self.gl_client)
        self.assertTrue(report["ok"])
        by_repo = {r["repo"]: r for r in report["repos"]}
        self.assertEqual(by_repo["acme/beta"]["github_issues"], 1)
        self.assertIsNotNone(self.state.row(11)["verified_at"])
        self.assertIsNotNone(self.state.row(22)["verified_at"])

    def test_decommission_gate(self):
        fresh = migrate.decommission(self.state)
        self.assertFalse(fresh["ready"])
        self.assertIn("nothing planned", fresh["blockers"][0])

        self._import_all()
        blocked = migrate.decommission(self.state, confirm=True)
        self.assertFalse(blocked["ready"])
        self.assertIsNone(self.state.meta_get("decommissioned_at"))
        self.assertTrue(any("not archived" in b for b in blocked["blockers"]))
        self.assertTrue(any("not verified" in b for b in blocked["blockers"]))

        self._set_issue_counts()
        self.assertTrue(migrate.verify_migration(self.state, self.gh_client, self.gl_client)["ok"])
        self.assertTrue(migrate.mirror_readonly(self.state, self.gh_client)["ok"])

        ready = migrate.decommission(self.state)
        self.assertTrue(ready["ready"])
        self.assertFalse(ready["decommissioned"])
        self.assertIsNone(self.state.meta_get("decommissioned_at"))
        self.assertTrue(any("git remote set-url" in line for line in ready["checklist"]))

        done = migrate.decommission(self.state, confirm=True)
        self.assertTrue(done["ready"])
        self.assertTrue(done["decommissioned"])
        self.assertIsNotNone(done["decommissioned_at"])
        self.assertIsNotNone(self.state.meta_get("decommissioned_at"))
        report = migrate.status_report(self.state)
        self.assertEqual(report["blockers"], [])
        self.assertIsNotNone(report["decommissioned_at"])

    def test_cli_plan_import_verify_without_leaking_tokens(self):
        env = {"GITHUB_TOKEN": self.gh.token, "GITLAB_TOKEN": self.gl.token}
        self.gl.status_plan[100] = ["finished"]
        self.gl.status_plan[101] = ["finished"]
        self.gl.issues[100] = [{"iid": 1}, {"iid": 2}, {"iid": 3}]
        self.gl.issues[101] = [{"iid": 1}]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = migrate.main(["--state", self.state_dir, "--github-api", self.gh_url,
                                 "--gitlab-url", self.gl_url, "plan", "--owner", "acme",
                                 "--target-namespace", "forge"], env=env)
        self.assertEqual(code, 0)
        self.assertIn("acme/alpha", out.getvalue())

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = migrate.main(["--state", self.state_dir, "--github-api", self.gh_url,
                                 "--gitlab-url", self.gl_url, "import", "--wait",
                                 "--poll-interval", "0"], env=env)
        self.assertEqual(code, 0)

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = migrate.main(["--state", self.state_dir, "--github-api", self.gh_url,
                                 "--gitlab-url", self.gl_url, "verify"], env=env)
        self.assertEqual(code, 0)
        self.assertIn('"ok": true', out.getvalue())
        for stream in (out.getvalue(),):
            self.assertNotIn(self.gh.token, stream)
            self.assertNotIn(self.gl.token, stream)

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = migrate.main(["--state", self.state_dir, "decommission"], env={})
        self.assertEqual(code, 2)
        self.assertIn("not archived", out.getvalue())

    def test_cli_missing_token_is_error(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = migrate.main(["--state", self.state_dir, "--github-api", self.gh_url,
                                 "inventory", "--owner", "acme"], env={})
        self.assertEqual(code, 1)
        self.assertIn("GITHUB_TOKEN", out.getvalue())

    def test_status_cli_does_not_need_tokens(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = migrate.main(["--state", self.state_dir, "status"], env={})
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out.getvalue())["repos"], [])


if __name__ == "__main__":
    unittest.main()
