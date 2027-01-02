#!/usr/bin/env python3
"""Тесты forge gh-shim: чтение gh-команд поверх фейкового GitLab REST."""
import contextlib
import io
import json
import os
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import gh_shim

MR = {
    "id": 7001, "iid": 7, "title": "feat: demo", "description": "body text",
    "state": "opened", "draft": False, "author": {"username": "alice"},
    "source_branch": "feat/demo", "target_branch": "board-agents",
    "sha": "abc123def456", "labels": ["infra", "bug"],
    "web_url": "http://gitlab/forge/taibe/-/merge_requests/7",
    "created_at": "2026-12-29T10:00:00.123Z", "updated_at": "2026-12-29T11:30:00.000Z",
    "merged_at": None, "closed_at": None,
    "changes_count": "2", "detailed_merge_status": "mergeable", "has_conflicts": False,
}
MERGED_MR = {
    **MR, "iid": 8, "title": "fix: old", "state": "merged",
    "merged_at": "2026-12-28T09:00:00.000Z", "closed_at": None,
    "source_branch": "fix/old", "sha": "def456abc789", "changes_count": "1",
    "merge_commit_sha": "f00dcafe" * 5,
}
SQUASHED_MR = {
    **MR, "iid": 11, "title": "feat: squashed", "state": "merged",
    "merged_at": "2026-12-28T10:00:00.000Z", "source_branch": "feat/squash",
    "squash_commit_sha": "cafebabe" * 5,
}
REBASED_MR = {
    **MR, "iid": 13, "title": "feat: rebased", "state": "merged",
    "merged_at": "2026-12-28T11:00:00.000Z", "source_branch": "feat/rebase",
}
OPEN_SHA_MR = {
    **MR, "iid": 14, "title": "feat: open with stale sha",
    "source_branch": "feat/open-stale", "squash_commit_sha": "deadbeef" * 5,
}
BOTH_SHA_MR = {
    **MR, "iid": 15, "title": "feat: merge and squash sha", "state": "merged",
    "merged_at": "2026-12-28T12:00:00.000Z", "source_branch": "feat/both",
    "merge_commit_sha": "1a2b3c4d" * 5, "squash_commit_sha": "9f8e7d6c" * 5,
}
NO_SHA_MR = {
    **{k: v for k, v in MR.items() if k != "sha"},
    "iid": 10, "title": "feat: no sha field", "source_branch": "feat/no-sha",
    "diff_refs": {"head_sha": MR["sha"], "base_sha": "def456abc789"},
}
NO_COMMENTS_MR = {
    **MR, "iid": 16, "title": "feat: no user notes", "source_branch": "feat/no-notes",
    "user_notes_count": 0,
}
ISSUE = {
    "id": 9001, "iid": 12, "title": "issue title", "description": "issue body",
    "state": "opened", "author": {"username": "bob"}, "labels": ["infra"],
    "web_url": "http://gitlab/forge/taibe/-/issues/12",
    "created_at": "2026-12-27T10:00:00.000Z", "updated_at": "2026-12-28T10:00:00.000Z",
    "closed_at": None,
}


class FakeGitLab:
    def __init__(self, token="fake-token"):
        self.token = token
        self.requests: list[str] = []
        self.writes: list[tuple] = []
        self.mr_notes_pages: dict[int, list[list[dict]]] = {}
        self.mr_notes_status = 0
        self.issue_notes_pages: dict[int, list[list[dict]]] = {}
        self.issue_notes_status = 0
        self.jobs = [
            {"id": 1, "name": "unittest", "status": "success",
             "started_at": "2026-12-29T10:05:10.000Z", "finished_at": "2026-12-29T10:09:00.000Z",
             "web_url": "http://gitlab/forge/taibe/-/jobs/1"},
            {"id": 2, "name": "lint", "status": "failed",
             "started_at": "2026-12-29T10:05:10.000Z", "finished_at": "2026-12-29T10:06:00.000Z",
             "web_url": "http://gitlab/forge/taibe/-/jobs/2"},
        ]
        fake = self

        class Handler(BaseHTTPRequestHandler):
            timeout = 10

            def log_message(self, *args):
                pass

            def _send(self, code, body):
                data = json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):  # noqa: N802
                if self.headers.get("PRIVATE-TOKEN") != fake.token:
                    return self._send(401, {"message": "401 Unauthorized"})
                parsed = urllib.parse.urlsplit(self.path)
                fake.requests.append(parsed.path)
                parts = [urllib.parse.unquote(p) for p in parsed.path.split("/") if p]
                query = urllib.parse.parse_qs(parsed.query)
                if parts[:2] != ["api", "v4"]:
                    return self._send(404, {"message": "404 Not found"})
                rest = parts[2:]
                if rest == ["user"]:
                    return self._send(200, {"username": "bot"})
                if len(rest) == 2 and rest[0] == "projects":
                    if rest[1] in ("forge/taibe", "101"):
                        return self._send(200, {"id": 101, "path_with_namespace": "forge/taibe",
                                                "name": "taibe", "web_url": "http://gitlab/forge/taibe",
                                                "default_branch": "main", "description": "demo"})
                    return self._send(404, {"message": "404 Project Not Found"})
                if len(rest) == 3 and rest[0] == "projects" and rest[2] == "merge_requests":
                    state = (query.get("state") or ["opened"])[0]
                    items = [MR, MERGED_MR] if state in ("all", "merged") else [MR]
                    source = (query.get("source_branch") or [""])[0]
                    if source:
                        items = [m for m in items if m["source_branch"] == source]
                    return self._send(200, items)
                if len(rest) == 4 and rest[0] == "projects" and rest[2] == "merge_requests":
                    iid = int(rest[3])
                    for mr in (MR, MERGED_MR, NO_SHA_MR, SQUASHED_MR, REBASED_MR, OPEN_SHA_MR, BOTH_SHA_MR,
                               NO_COMMENTS_MR):
                        if mr["iid"] == iid:
                            return self._send(200, mr)
                    return self._send(404, {"message": "404 Not found"})
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "merge_requests" \
                        and rest[4] == "changes":
                    return self._send(200, {"changes": [
                        {"old_path": "a.txt", "new_path": "a.txt", "diff": "@@ -1 +1 @@\n-old\n+new\n"},
                        {"old_path": "new.txt", "new_path": "new.txt", "diff": "+hello\n", "new_file": True},
                    ]})
                if len(rest) == 4 and rest[0] == "projects" and rest[2] == "pipelines":
                    if int(rest[3]) == 55:
                        return self._send(200, {"id": 55, "status": "success", "ref": "feat/demo",
                                                "sha": MR["sha"], "source": "push", "name": "pipeline",
                                                "web_url": "http://gitlab/forge/taibe/-/pipelines/55",
                                                "created_at": "2026-12-29T10:05:00.000Z",
                                                "updated_at": "2026-12-29T10:10:00.000Z"})
                    return self._send(404, {"message": "404 Not found"})
                if len(rest) == 3 and rest[0] == "projects" and rest[2] == "pipelines":
                    sha = (query.get("sha") or [""])[0]
                    items = []
                    if sha in ("", MR["sha"], MERGED_MR["sha"]):
                        items.append({"id": 55, "status": "success", "ref": "feat/demo", "sha": sha or MR["sha"],
                                      "source": "push", "name": "pipeline",
                                      "web_url": "http://gitlab/forge/taibe/-/pipelines/55",
                                      "created_at": "2026-12-29T10:05:00.000Z",
                                      "updated_at": "2026-12-29T10:10:00.000Z"})
                    return self._send(200, items)
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "pipelines" and rest[4] == "jobs":
                    return self._send(200, fake.jobs)
                if len(rest) == 3 and rest[0] == "projects" and rest[2] == "issues":
                    return self._send(200, [ISSUE])
                if len(rest) == 4 and rest[0] == "projects" and rest[2] == "issues":
                    if int(rest[3]) == ISSUE["iid"]:
                        return self._send(200, ISSUE)
                    return self._send(404, {"message": "404 Not found"})
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "issues" and rest[4] == "notes":
                    if fake.issue_notes_status:
                        return self._send(fake.issue_notes_status, {"message": "notes unavailable"})
                    if int(rest[3]) in fake.issue_notes_pages:
                        page = int((query.get("page") or ["1"])[0])
                        pages = fake.issue_notes_pages[int(rest[3])]
                        return self._send(200, pages[page - 1] if 1 <= page <= len(pages) else [])
                    return self._send(200, [
                        {"id": 5, "body": "first", "author": {"username": "alice"},
                         "created_at": "2026-12-27T11:00:00.000Z", "updated_at": "2026-12-27T11:00:00.000Z",
                         "web_url": "http://gitlab/forge/taibe/-/issues/12#note_5"},
                        {"id": 6, "body": "added label ~bug", "system": True,
                         "author": {"username": "bob"},
                         "created_at": "2026-12-27T11:05:00.000Z", "updated_at": "2026-12-27T11:05:00.000Z"},
                    ])
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "merge_requests" \
                        and rest[4] == "notes":
                    if fake.mr_notes_status:
                        return self._send(fake.mr_notes_status, {"message": "notes unavailable"})
                    if int(rest[3]) in fake.mr_notes_pages:
                        page = int((query.get("page") or ["1"])[0])
                        pages = fake.mr_notes_pages[int(rest[3])]
                        return self._send(200, pages[page - 1] if 1 <= page <= len(pages) else [])
                    if int(rest[3]) == 7:
                        return self._send(200, [
                            {"id": 70, "body": "looks good", "author": {"username": "alice"},
                             "created_at": "2026-12-29T11:40:00.000Z",
                             "updated_at": "2026-12-29T11:40:00.000Z",
                             "web_url": "http://gitlab/forge/taibe/-/merge_requests/7#note_70"},
                            {"id": 71, "body": "changed the description", "system": True,
                             "author": {"username": "alice"},
                             "created_at": "2026-12-29T11:45:00.000Z",
                             "updated_at": "2026-12-29T11:45:00.000Z"},
                        ])
                    return self._send(200, [])
                return self._send(404, {"message": "404 Not found"})

            def _body(self):
                length = int(self.headers.get("Content-Length", "0") or 0)
                return json.loads(self.rfile.read(length) or b"{}") if length else {}

            def do_POST(self):  # noqa: N802
                if self.headers.get("PRIVATE-TOKEN") != fake.token:
                    return self._send(401, {"message": "401 Unauthorized"})
                parts = [urllib.parse.unquote(p) for p in urllib.parse.urlsplit(self.path).path.split("/") if p]
                rest = parts[2:] if parts[:2] == ["api", "v4"] else parts
                payload = self._body()
                fake.writes.append(("POST", "/".join(rest), payload))
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "merge_requests" \
                        and rest[4] == "notes":
                    return self._send(201, {"id": 70, "body": payload.get("body"),
                                            "web_url": "http://gitlab/forge/taibe/-/merge_requests/7#note_70"})
                if len(rest) == 3 and rest[0] == "projects" and rest[2] == "merge_requests":
                    return self._send(201, {**MR, "iid": 9, "title": payload.get("title", ""),
                                            "source_branch": payload.get("source_branch"),
                                            "target_branch": payload.get("target_branch"),
                                            "description": payload.get("description", ""),
                                            "web_url": "http://gitlab/forge/taibe/-/merge_requests/9"})
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "issues" and rest[4] == "notes":
                    return self._send(201, {"id": 80, "body": payload.get("body"),
                                            "web_url": "http://gitlab/forge/taibe/-/issues/12#note_80"})
                return self._send(404, {"message": "404 Not found"})

            def do_PUT(self):  # noqa: N802
                if self.headers.get("PRIVATE-TOKEN") != fake.token:
                    return self._send(401, {"message": "401 Unauthorized"})
                parts = [urllib.parse.unquote(p) for p in urllib.parse.urlsplit(self.path).path.split("/") if p]
                rest = parts[2:] if parts[:2] == ["api", "v4"] else parts
                payload = self._body()
                fake.writes.append(("PUT", "/".join(rest), payload))
                if len(rest) == 4 and rest[0] == "projects" and rest[2] == "merge_requests":
                    for mr in (MR, MERGED_MR, NO_SHA_MR, SQUASHED_MR, REBASED_MR, OPEN_SHA_MR, BOTH_SHA_MR,
                               NO_COMMENTS_MR):
                        if mr["iid"] == int(rest[3]):
                            updated = {**mr, **{k: v for k, v in payload.items()
                                                if k in ("title", "description")}}
                            if payload.get("state_event") == "close":
                                updated["state"] = "closed"
                            return self._send(200, updated)
                    return self._send(404, {"message": "404 Not found"})
                if len(rest) == 5 and rest[0] == "projects" and rest[2] == "merge_requests" \
                        and rest[4] == "merge":
                    for mr in (MR, MERGED_MR, NO_SHA_MR, SQUASHED_MR, REBASED_MR, OPEN_SHA_MR, BOTH_SHA_MR,
                               NO_COMMENTS_MR):
                        if mr["iid"] == int(rest[3]):
                            head = mr.get("sha") or (mr.get("diff_refs") or {}).get("head_sha")
                            if payload.get("sha") and payload["sha"] != head:
                                return self._send(409, {"message": "SHA does not match HEAD"})
                            return self._send(200, {**mr, "state": "merged",
                                                    "merged_at": "2026-12-29T12:00:00.000Z"})
                    return self._send(404, {"message": "404 Not found"})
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


class FakePolicy:
    def __init__(self, eligible=True, reasons=()):
        payload = {"ok": True, "status": {"eligible": eligible, "reasons": list(reasons)}}
        body = json.dumps(payload).encode("utf-8")
        seen = {}

        class Handler(BaseHTTPRequestHandler):
            timeout = 10

            def log_message(self, *args):
                pass

            def do_GET(self):  # noqa: N802
                seen["path"] = self.path
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.seen = seen
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class ShimTest(unittest.TestCase):
    def setUp(self):
        self.gitlab = FakeGitLab()
        self.env = {
            "FORGE_GITLAB_URL": self.gitlab.url,
            "FORGE_TOKEN": self.gitlab.token,
            "GH_REPO": "forge/taibe",
        }
        self._env = mock.patch.dict(os.environ, self.env, clear=False)
        self._env.start()
        os.environ.pop("FORGE_REPO_MAP", None)
        os.environ.pop("FORGE_TARGET_NAMESPACE", None)
        os.environ.pop("GITLAB_TOKEN", None)
        os.environ.pop("GH_TOKEN", None)

    def tearDown(self):
        self._env.stop()
        self.gitlab.close()

    def run_gh(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = gh_shim.main(argv)
            except SystemExit as e:  # argparse
                code = e.code if isinstance(e.code, int) else 1
        return code, out.getvalue(), err.getvalue()

    def test_pr_list_maps_fields(self):
        code, out, err = self.run_gh(["pr", "list", "--state", "open", "--json",
                                      "number,headRefOid,headRefName,baseRefName,labels,updatedAt,"
                                      "headRepositoryOwner,isCrossRepository"])
        self.assertEqual(code, 0, err)
        items = json.loads(out)
        self.assertEqual(len(items), 1)
        item = items[0]
        self.assertEqual(item["number"], 7)
        self.assertEqual(item["headRefOid"], "abc123def456")
        self.assertEqual(item["headRefName"], "feat/demo")
        self.assertEqual(item["baseRefName"], "board-agents")
        self.assertEqual(item["labels"], [{"name": "infra"}, {"name": "bug"}])
        self.assertEqual(item["updatedAt"], "2026-12-29T11:30:00Z")
        self.assertEqual(item["headRepositoryOwner"], {"login": "forge"})
        self.assertFalse(item["isCrossRepository"])

    def test_pr_list_jq_simple(self):
        code, out, _ = self.run_gh(["pr", "list", "--json", "number", "-q", ".[0].number"])
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "7")

    def test_pr_view_checks_files_mergeable(self):
        code, out, err = self.run_gh(["pr", "view", "7", "--json",
                                      "state,statusCheckRollup,files,mergeable,mergeStateStatus,"
                                      "changedFiles,body"])
        self.assertEqual(code, 0, err)
        data = json.loads(out)
        self.assertEqual(data["state"], "OPEN")
        self.assertEqual(data["body"], "body text")
        self.assertEqual(data["changedFiles"], 2)
        self.assertEqual([f["path"] for f in data["files"]], ["a.txt", "new.txt"])
        self.assertEqual([f["changeType"] for f in data["files"]], ["MODIFIED", "ADDED"])
        rollup = data["statusCheckRollup"]
        self.assertEqual(len(rollup), 2)
        self.assertEqual(rollup[0]["name"], "unittest")
        self.assertEqual(rollup[0]["conclusion"], "SUCCESS")
        self.assertEqual(rollup[0]["startedAt"], "2026-12-29T10:05:10Z")
        self.assertEqual(rollup[1]["conclusion"], "FAILURE")
        self.assertEqual(data["mergeable"], "MERGEABLE")
        self.assertEqual(data["mergeStateStatus"], "CLEAN")

    def test_pr_view_comments_match_gh_shape(self):
        code, out, err = self.run_gh(["pr", "view", "7", "--json",
                                      "headRefOid,baseRefName,isDraft,labels,body,comments"])
        self.assertEqual(code, 0, err)
        data = json.loads(out)
        self.assertEqual(data["headRefOid"], MR["sha"])
        self.assertEqual(data["baseRefName"], "board-agents")
        self.assertFalse(data["isDraft"])
        self.assertEqual(len(data["comments"]), 1)
        comment = data["comments"][0]
        self.assertEqual(comment["author"], {"login": "alice"})
        self.assertEqual(comment["body"], "looks good")
        self.assertFalse(comment["isMinimized"])
        self.assertEqual(comment["createdAt"], "2026-12-29T11:40:00Z")
        code, out, err = self.run_gh(["pr", "list", "--json", "number,comments"])
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)[0]["comments"][0]["body"], "looks good")

    def test_pr_view_comments_paginates_all_notes(self):
        system = [{"id": 1000 + i, "body": "changed the description", "system": True,
                   "author": {"username": "alice"},
                   "created_at": "2026-12-29T11:50:00.000Z", "updated_at": "2026-12-29T11:50:00.000Z"}
                  for i in range(99)]
        first_page = [{"id": 70, "body": "early note", "author": {"username": "alice"},
                       "created_at": "2026-12-29T11:40:00.000Z", "updated_at": "2026-12-29T11:40:00.000Z",
                       "web_url": "http://gitlab/forge/taibe/-/merge_requests/7#note_70"}] + system
        second_page = [{"id": 71, "body": "late note", "author": {"username": "bob"},
                        "created_at": "2026-12-29T11:55:00.000Z", "updated_at": "2026-12-29T11:55:00.000Z",
                        "web_url": "http://gitlab/forge/taibe/-/merge_requests/7#note_71"}]
        self.gitlab.mr_notes_pages[7] = [first_page, second_page]
        code, out, err = self.run_gh(["pr", "view", "7", "--json", "comments"])
        self.assertEqual(code, 0, err)
        data = json.loads(out)
        self.assertEqual([c["body"] for c in data["comments"]], ["early note", "late note"])
        self.assertEqual(data["comments"][1]["author"], {"login": "bob"})

    def test_pr_view_comments_propagates_gitlab_errors(self):
        for status in (429, 500):
            self.gitlab.mr_notes_status = status
            code, out, err = self.run_gh(["pr", "view", "7", "--json", "comments"])
            self.assertNotEqual(code, 0)
            self.assertEqual(out.strip(), "")
            self.assertIn(f"HTTP {status}", err)

    def test_pr_view_comments_skips_request_when_no_user_notes(self):
        self.gitlab.requests.clear()
        code, out, err = self.run_gh(["pr", "view", "16", "--json", "number,comments"])
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["comments"], [])
        self.assertEqual([p for p in self.gitlab.requests if p.endswith("/notes")], [])

    def test_mr_comments_cache_keyed_by_updated_at(self):
        ctx = gh_shim.Context()
        pid = ctx.project_id()
        cache: dict = {}
        mr = {**MR, "user_notes_count": 1}
        self.gitlab.requests.clear()
        first = gh_shim._mr_comments(ctx, pid, 7, mr, cache)
        self.assertEqual(len([p for p in self.gitlab.requests if p.endswith("/notes")]), 1)
        second = gh_shim._mr_comments(ctx, pid, 7, mr, cache)
        self.assertEqual(first, second)
        self.assertEqual(len([p for p in self.gitlab.requests if p.endswith("/notes")]), 1)
        gh_shim._mr_comments(ctx, pid, 7, {**mr, "updated_at": "2026-12-29T12:00:00.000Z"}, cache)
        self.assertEqual(len([p for p in self.gitlab.requests if p.endswith("/notes")]), 2)

    def test_change_type_mapping(self):
        self.assertEqual(gh_shim._change_type({"renamed_file": True}), "RENAMED")
        self.assertEqual(gh_shim._change_type({"deleted_file": True}), "DELETED")
        self.assertEqual(gh_shim._change_type({}), "MODIFIED")

    def test_pr_view_merged_state_timestamps(self):
        code, out, _ = self.run_gh(["pr", "view", "8", "--json", "state,mergedAt,closedAt"])
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertEqual(data["state"], "MERGED")
        self.assertEqual(data["mergedAt"], "2026-12-28T09:00:00Z")
        self.assertIsNone(data["closedAt"])

    def test_pr_view_merge_commit(self):
        code, out, err = self.run_gh(["pr", "view", "8", "--json", "mergeCommit,mergedAt"])
        self.assertEqual(code, 0, err)
        data = json.loads(out)
        self.assertEqual(data["mergeCommit"], {"oid": "f00dcafe" * 5})
        self.assertEqual(data["mergedAt"], "2026-12-28T09:00:00Z")
        code, out, _ = self.run_gh(["pr", "view", "7", "--json", "mergeCommit"])
        self.assertEqual(code, 0)
        self.assertIsNone(json.loads(out)["mergeCommit"])

    def test_pr_view_merge_commit_squash_fallback(self):
        code, out, err = self.run_gh(["pr", "view", "11", "--json", "mergeCommit"])
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["mergeCommit"], {"oid": "cafebabe" * 5})

    def test_pr_view_merge_commit_prefers_merge_sha(self):
        code, out, err = self.run_gh(["pr", "view", "15", "--json", "mergeCommit"])
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["mergeCommit"], {"oid": "1a2b3c4d" * 5})

    def test_pr_view_merge_commit_ignored_before_merge(self):
        code, out, err = self.run_gh(["pr", "view", "14", "--json", "mergeCommit"])
        self.assertEqual(code, 0, err)
        self.assertIsNone(json.loads(out)["mergeCommit"])

    def test_pr_view_merge_commit_rebased_is_explicit_error(self):
        code, out, err = self.run_gh(["pr", "view", "13", "--json", "mergeCommit"])
        self.assertEqual(code, 2)
        self.assertEqual(out.strip(), "")
        self.assertIn("merged without a merge commit", err)

    def test_pr_checks_json_and_exit(self):
        code, out, err = self.run_gh(["pr", "checks", "7", "--json", "name,state,bucket,link"])
        self.assertEqual(code, 1, err)
        items = json.loads(out)
        buckets = {i["name"]: i["bucket"] for i in items}
        self.assertEqual(buckets, {"unittest": "pass", "lint": "fail"})

    def test_pr_checks_skipped_job_bucket(self):
        self.gitlab.jobs = [
            {"id": 3, "name": "optional", "status": "skipped",
             "started_at": "2026-12-29T10:05:10.000Z", "finished_at": "2026-12-29T10:05:11.000Z",
             "web_url": "http://gitlab/forge/taibe/-/jobs/3"},
        ]
        code, out, err = self.run_gh(["pr", "checks", "7", "--json", "name,state,bucket"])
        self.assertEqual(code, 0, err)
        items = json.loads(out)
        self.assertEqual(items, [{"name": "optional", "state": "SKIPPED", "bucket": "skipping"}])
        self.assertEqual(gh_shim._check_bucket("TIMED_OUT"), "fail")
        self.assertEqual(gh_shim._check_bucket(None), "pending")

    def test_invalid_numeric_arguments_are_clean_errors(self):
        for argv in (["issue", "view", "abc"], ["issue", "comment", "0", "--body", "x"],
                     ["run", "view", "nope"], ["pr", "view", "not-a-number"],
                     ["api", "repos/forge/taibe/issues/abc/comments"],
                     ["api", "repos/forge/taibe/pulls?per_page=nope"]):
            code, out, err = self.run_gh(argv)
            self.assertEqual(code, 2, (argv, out, err))
            self.assertNotIn("Traceback", err)
            self.assertIn("invalid ", err)

    def test_pr_checks_json_with_jq(self):
        code, out, err = self.run_gh(["pr", "checks", "7", "--json", "name,bucket",
                                      "-q", ".[0].name"])
        self.assertEqual(code, 1, err)
        self.assertEqual(out.strip(), "unittest")

    def test_mr_without_sha_field_uses_diff_refs_head_sha(self):
        code, out, err = self.run_gh(["pr", "view", "10", "--json", "headRefOid,statusCheckRollup"])
        self.assertEqual(code, 0, err)
        data = json.loads(out)
        self.assertEqual(data["headRefOid"], MR["sha"])
        self.assertEqual([c["name"] for c in data["statusCheckRollup"]], ["unittest", "lint"])
        code, out, err = self.run_gh(["pr", "checks", "10", "--json", "name,bucket"])
        self.assertEqual(code, 1, err)
        self.assertEqual({i["name"]: i["bucket"] for i in json.loads(out)},
                         {"unittest": "pass", "lint": "fail"})

    def test_mr_without_sha_field_merges_with_diff_refs_sha(self):
        code, out, err = self.run_gh(["pr", "merge", "10", "--match-head-commit", MR["sha"], "--squash"])
        self.assertEqual(code, 0, err)
        self.assertEqual(self.gitlab.writes[-1][2]["sha"], MR["sha"])

    def test_pr_diff(self):
        code, out, err = self.run_gh(["pr", "diff", "7"])
        self.assertEqual(code, 0, err)
        self.assertIn("--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@", out)
        self.assertIn("--- /dev/null\n+++ b/new.txt", out)
        self.assertIn("+hello", out)

    def test_issue_list_and_view(self):
        code, out, _ = self.run_gh(["issue", "list", "--json", "number,title,state,labels"])
        self.assertEqual(code, 0)
        items = json.loads(out)
        self.assertEqual(items[0]["number"], 12)
        self.assertEqual(items[0]["state"], "OPEN")
        code, out, _ = self.run_gh(["issue", "view", "12", "--json", "number,comments,author"])
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertEqual(data["number"], 12)
        self.assertEqual(data["author"], {"login": "bob"})
        self.assertEqual([c["body"] for c in data["comments"]], ["first"])

    def test_issue_comments_paginate_and_skip_system_notes(self):
        system = [{"id": 2000 + i, "body": "changed labels", "system": True,
                   "author": {"username": "bob"},
                   "created_at": "2026-12-27T11:30:00.000Z", "updated_at": "2026-12-27T11:30:00.000Z"}
                  for i in range(99)]
        first_page = [{"id": 5, "body": "early note", "author": {"username": "alice"},
                       "created_at": "2026-12-27T11:00:00.000Z", "updated_at": "2026-12-27T11:00:00.000Z",
                       "web_url": "http://gitlab/forge/taibe/-/issues/12#note_5"}] + system
        second_page = [{"id": 6, "body": "late note", "author": {"username": "bob"},
                        "created_at": "2026-12-27T11:40:00.000Z", "updated_at": "2026-12-27T11:40:00.000Z",
                        "web_url": "http://gitlab/forge/taibe/-/issues/12#note_6"}]
        self.gitlab.issue_notes_pages[12] = [first_page, second_page]
        code, out, err = self.run_gh(["issue", "view", "12", "--json", "comments"])
        self.assertEqual(code, 0, err)
        comments = json.loads(out)["comments"]
        self.assertEqual([c["body"] for c in comments], ["early note", "late note"])
        self.assertEqual([c["author"] for c in comments], [{"login": "alice"}, {"login": "bob"}])
        code, out, err = self.run_gh(["api", "repos/forge/taibe/issues/12/comments"])
        self.assertEqual(code, 0, err)
        rest = json.loads(out)
        self.assertEqual([c["body"] for c in rest], ["early note", "late note"])
        self.assertEqual(rest[0]["user"], {"login": "alice"})

    def test_issue_comments_propagate_gitlab_errors(self):
        self.gitlab.issue_notes_status = 500
        code, out, err = self.run_gh(["issue", "view", "12", "--json", "comments"])
        self.assertEqual(code, 1)
        self.assertEqual(out.strip(), "")
        self.assertIn("HTTP 500", err)

    def test_run_list_and_view(self):
        code, out, _ = self.run_gh(["run", "list", "--json", "databaseId,status,conclusion,headSha"])
        self.assertEqual(code, 0)
        items = json.loads(out)
        self.assertEqual(items[0]["databaseId"], 55)
        self.assertEqual(items[0]["status"], "completed")
        self.assertEqual(items[0]["conclusion"], "success")
        code, out, _ = self.run_gh(["run", "view", "55", "--json", "databaseId,jobs"])
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertEqual([j["name"] for j in data["jobs"]], ["unittest", "lint"])

    def test_repo_view_with_jq(self):
        code, out, _ = self.run_gh(["repo", "view", "--json", "nameWithOwner,defaultBranchRef",
                                    "-q", ".nameWithOwner"])
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "forge/taibe")
        code, out, _ = self.run_gh(["repo", "view", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"])
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "main")

    def test_api_comments_and_pulls(self):
        code, out, _ = self.run_gh(["api", "repos/forge/taibe/issues/12/comments?per_page=100"])
        self.assertEqual(code, 0)
        comments = json.loads(out)
        self.assertEqual(comments[0]["body"], "first")
        self.assertEqual(comments[0]["user"], {"login": "alice"})
        code, out, _ = self.run_gh(["api", "repos/forge/taibe/pulls?state=open&per_page=50"])
        self.assertEqual(code, 0)
        pulls = json.loads(out)
        self.assertEqual(pulls[0]["number"], 7)
        self.assertEqual(pulls[0]["head"]["sha"], "abc123def456")
        self.assertEqual(pulls[0]["head"]["ref"], "feat/demo")

    def test_auth_status(self):
        code, out, _ = self.run_gh(["auth", "status"])
        self.assertEqual(code, 0)
        self.assertIn("bot", out)

    def test_unknown_json_field_refused(self):
        code, _, err = self.run_gh(["pr", "view", "7", "--json", "nonsense"])
        self.assertEqual(code, 2)
        self.assertIn("Unknown JSON field", err)

    def test_api_write_refused(self):
        code, _, err = self.run_gh(["api", "-X", "POST", "repos/forge/taibe/issues"])
        self.assertEqual(code, 2)
        self.assertIn("read-only", err)

    def test_pr_merge_rebase_refused(self):
        code, _, err = self.run_gh(["pr", "merge", "7", "--rebase"])
        self.assertEqual(code, 2)
        self.assertIn("--rebase", err)
        self.assertEqual(self.gitlab.writes, [])

    def test_repo_map_and_namespace_fallback(self):
        os.environ["FORGE_REPO_MAP"] = "agolubenk/taibe=forge/taibe"
        os.environ["GH_REPO"] = "agolubenk/tAIBE"
        code, out, err = self.run_gh(["pr", "view", "7", "--json", "number"])
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["number"], 7)

    def test_project_not_found(self):
        os.environ["GH_REPO"] = "missing/repo"
        code, _, err = self.run_gh(["repo", "view", "--json", "nameWithOwner"])
        self.assertEqual(code, 1)
        self.assertIn("not found", err)

    def test_pr_comment(self):
        code, out, err = self.run_gh(["pr", "comment", "7", "--body", "looks good"])
        self.assertEqual(code, 0, err)
        self.assertIn("#note_70", out)
        method, path, payload = self.gitlab.writes[-1]
        self.assertEqual((method, path), ("POST", "projects/101/merge_requests/7/notes"))
        self.assertEqual(payload["body"], "looks good")

    def test_pr_create(self):
        code, out, err = self.run_gh(["pr", "create", "--title", "feat: new", "--body", "desc",
                                      "--head", "feat/new", "--base", "board-agents", "--draft"])
        self.assertEqual(code, 0, err)
        self.assertIn("/merge_requests/9", out)
        method, path, payload = self.gitlab.writes[-1]
        self.assertEqual((method, path), ("POST", "projects/101/merge_requests"))
        self.assertEqual(payload["source_branch"], "feat/new")
        self.assertEqual(payload["target_branch"], "board-agents")
        self.assertEqual(payload["title"], "Draft: feat: new")
        self.assertEqual(payload["description"], "desc")

    def test_pr_edit_and_close(self):
        code, _, err = self.run_gh(["pr", "edit", "7", "--title", "new title"])
        self.assertEqual(code, 0, err)
        self.assertEqual(self.gitlab.writes[-1][2], {"title": "new title"})
        code, out, err = self.run_gh(["pr", "close", "7", "--comment", "closing"])
        self.assertEqual(code, 0, err)
        self.assertIn("Closed pull request #7", out)
        self.assertEqual(self.gitlab.writes[-2][1], "projects/101/merge_requests/7/notes")
        self.assertEqual(self.gitlab.writes[-1][2], {"state_event": "close"})

    def test_issue_comment(self):
        code, out, err = self.run_gh(["issue", "comment", "12", "--body", "note"])
        self.assertEqual(code, 0, err)
        self.assertIn("#note_80", out)
        self.assertEqual(self.gitlab.writes[-1][2], {"body": "note"})

    def test_pr_merge_squash_matches_head(self):
        code, out, err = self.run_gh(["pr", "merge", "7", "--squash",
                                      "--match-head-commit", "abc123def456", "--subject", "feat: demo"])
        self.assertEqual(code, 0, err)
        self.assertIn("Merged pull request #7", out)
        method, path, payload = self.gitlab.writes[-1]
        self.assertEqual((method, path), ("PUT", "projects/101/merge_requests/7/merge"))
        self.assertEqual(payload["sha"], "abc123def456")
        self.assertTrue(payload["squash"])
        self.assertEqual(payload["squash_commit_message"], "feat: demo")
        self.assertNotIn("merge_commit_message", payload)

    def test_pr_merge_squash_keeps_subject_and_body(self):
        code, _, err = self.run_gh(["pr", "merge", "7", "--squash",
                                    "--subject", "feat: demo", "--body", "details here"])
        self.assertEqual(code, 0, err)
        payload = self.gitlab.writes[-1][2]
        self.assertEqual(payload["squash_commit_message"], "feat: demo\n\ndetails here")
        self.assertNotIn("merge_commit_message", payload)

    def test_pr_merge_merge_commit_keeps_subject_and_body(self):
        code, _, err = self.run_gh(["pr", "merge", "7",
                                    "--subject", "feat: demo", "--body", "details here"])
        self.assertEqual(code, 0, err)
        payload = self.gitlab.writes[-1][2]
        self.assertEqual(payload["merge_commit_message"], "feat: demo\n\ndetails here")
        self.assertNotIn("squash_commit_message", payload)

    def test_pr_merge_head_mismatch_refused(self):
        code, _, err = self.run_gh(["pr", "merge", "7", "--match-head-commit", "deadbeefdeadbeef"])
        self.assertEqual(code, 1)
        self.assertIn("expected deadbeefdeadbeef", err)
        self.assertEqual(self.gitlab.writes, [])

    def test_pr_merge_short_sha_prefix_matches(self):
        code, out, err = self.run_gh(["pr", "merge", "7", "--match-head-commit", "abc123d"])
        self.assertEqual(code, 0, err)
        self.assertIn("Merged pull request #7", out)
        self.assertEqual(self.gitlab.writes[-1][2]["sha"], "abc123def456")

    def test_pr_merge_mismatched_or_invalid_head_prefix_refused(self):
        for expected in ("abc1239", "not-a-sha"):
            code, _, err = self.run_gh(["pr", "merge", "7", "--match-head-commit", expected])
            self.assertEqual(code, 1)
            self.assertIn(f"expected {expected}", err)
        self.assertEqual(self.gitlab.writes, [])

    def test_pr_merge_blocked_by_policy(self):
        policy = FakePolicy(eligible=False, reasons=["0/1 approvals required"])
        try:
            os.environ["FORGE_POLICY_URL"] = policy.url
            code, _, err = self.run_gh(["pr", "merge", "7"])
        finally:
            policy.close()
            os.environ.pop("FORGE_POLICY_URL", None)
        self.assertEqual(code, 1)
        self.assertIn("blocked by policy", err)
        self.assertIn("0/1 approvals required", err)
        self.assertEqual(self.gitlab.writes, [])

    def test_pr_merge_allowed_by_policy(self):
        policy = FakePolicy(eligible=True)
        try:
            os.environ["FORGE_POLICY_URL"] = policy.url
            code, _, err = self.run_gh(["pr", "merge", "7"])
        finally:
            policy.close()
            os.environ.pop("FORGE_POLICY_URL", None)
        self.assertEqual(code, 0, err)

    def test_redirects_not_followed_and_token_not_forwarded(self):
        seen = []

        class Target(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):  # noqa: N802
                seen.append(dict(self.headers))
                body = b"{}"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        target = ThreadingHTTPServer(("127.0.0.1", 0), Target)
        target.daemon_threads = True
        threading.Thread(target=target.serve_forever, daemon=True).start()
        redirect_url = f"http://127.0.0.1:{target.server_address[1]}/steal"

        class Redirector(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):  # noqa: N802
                self.send_response(302)
                self.send_header("Location", redirect_url)
                self.send_header("Content-Length", "0")
                self.end_headers()

        redirector = ThreadingHTTPServer(("127.0.0.1", 0), Redirector)
        redirector.daemon_threads = True
        threading.Thread(target=redirector.serve_forever, daemon=True).start()
        old_url = os.environ["FORGE_GITLAB_URL"]
        os.environ["FORGE_GITLAB_URL"] = f"http://127.0.0.1:{redirector.server_address[1]}"
        try:
            code, _, err = self.run_gh(["pr", "view", "7", "--json", "number"])
        finally:
            os.environ["FORGE_GITLAB_URL"] = old_url
            redirector.shutdown()
            redirector.server_close()
            target.shutdown()
            target.server_close()
        self.assertEqual(code, 1)
        self.assertIn("302", err)
        self.assertEqual(seen, [])

    def test_jq_each(self):
        value = [{"name": "a"}, {"name": "b"}]
        self.assertEqual(gh_shim._jq(value, ".[].name"), ["a", "b"])
        self.assertEqual(gh_shim._jq({"body": "x"}, ".body"), "x")
        self.assertIsNone(gh_shim._jq({}, ".missing"))
        self.assertEqual(gh_shim._jq({"a": [{"b": 1}]}, ".a[0].b"), 1)


if __name__ == "__main__":
    unittest.main()
