#!/usr/bin/env python3
"""Тесты forge policy: правила, апрувы, проверки, очередь слияния, HTTP."""
import json
import os
import tempfile
import threading
import unittest
import unittest.mock
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import merge_queue
import policy
import server

PROJECT = "taibe/forge"
SHA1 = "a" * 40
SHA2 = "b" * 40


class Clock:
    def __init__(self, now=1_800_000_000):
        self.now = now

    def __call__(self):
        return self.now


def base_config(project_rule=None, defaults=None):
    return {
        "defaults": defaults or {"required_approvals": 1, "require_checks": False},
        "agents": ["forge-bot-executor"],
        "projects": {PROJECT: project_rule} if project_rule else {},
    }


def mr_event(iid=12, author="human-dev", sha=SHA1, action="open", state="opened"):
    return {
        "object_kind": "merge_request",
        "project": {"path_with_namespace": PROJECT},
        "object_attributes": {
            "iid": iid,
            "action": action,
            "state": state,
            "target_branch": "board-agents",
            "last_commit": {"id": sha},
            "author_username": author,
        },
    }


def bus_event(iid=12, author="human-dev", sha=SHA1):
    return {"kind": "merge_request", "project": PROJECT, "iid": iid, "action": "open",
            "payload": mr_event(iid, author, sha)}


class PolicyServiceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = os.path.join(self.tmp.name, "state")
        self.clock = Clock()
        self.svc = policy.PolicyService(self.state, policy.load_config(base_config()), clock=self.clock)
        self.mq = merge_queue.MergeQueue(self.svc)

    def tearDown(self):
        self.tmp.cleanup()

    def _audit(self):
        with open(os.path.join(self.state, "audit.jsonl"), encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]

    def test_config_validation_and_project_overlay(self):
        cfg = policy.load_config(base_config(
            {"required_approvals": 2, "required_checks": ["unit"], "require_checks": True}))
        self.assertEqual(cfg.rule_for(PROJECT).required_approvals, 2)
        self.assertEqual(cfg.rule_for(PROJECT).required_checks, ("unit",))
        self.assertEqual(cfg.rule_for("other/repo").required_approvals, 1)
        self.assertTrue(cfg.is_agent("forge-bot-executor"))
        bad = [
            {"defaults": {"bogus": 1}},
            {"defaults": {"required_approvals": -1}},
            {"defaults": {"required_approvals": True}},
            {"defaults": {"require_human": "yes"}},
            {"agents": ["x", "x"]},
            {"agents": [""]},
            {"projects": {"not-a-project": {}}},
            {"extra": 1},
            {"defaults": {"required_checks": "unit"}},
        ]
        for data in bad:
            with self.assertRaises(ValueError):
                policy.load_config(data)

    def test_ingest_normalizes_mr_and_bus_shapes(self):
        mr = self.svc.ingest_event(mr_event())
        self.assertEqual(mr["head_sha"], SHA1)
        self.assertEqual(mr["state"], "opened")
        self.assertFalse(mr["agent_author"])
        mr = self.svc.ingest_event(bus_event(iid=13, author="forge-bot-executor"))
        self.assertTrue(mr["agent_author"])
        self.assertIsNone(self.svc.ingest_event({"kind": "push", "project": PROJECT}))
        with self.assertRaises(policy.PolicyError):
            self.svc.ingest_event({"object_kind": "merge_request", "project": {"path_with_namespace": "bad"},
                                   "object_attributes": {"iid": 1, "author_username": "x"}})

    def test_ingest_survives_non_dict_event_shapes(self):
        with self.assertRaises(policy.PolicyError):
            self.svc.ingest_event({"kind": "merge_request",
                                   "payload": {"object_kind": "merge_request", "project": "taibe/forge",
                                               "object_attributes": {"iid": 12, "author_username": "x"}}})
        mr = self.svc.ingest_event({
            "kind": "merge_request", "project": PROJECT, "iid": 20,
            "payload": {"object_kind": "merge_request", "object_attributes": {
                "iid": 20, "author": {"username": "human-dev"}, "target_branch": "board-agents",
                "last_commit": {"id": SHA1}}},
        })
        self.assertEqual(mr["author"], "human-dev")
        self.assertEqual(mr["head_sha"], SHA1)

    def test_ingest_state_transitions_close_and_merge(self):
        self.svc.ingest_event(mr_event(author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 12, "owner")
        self.assertTrue(self.svc.merge_status(PROJECT, 12)["eligible"])
        merged = self.svc.ingest_event(mr_event(action="merge", state="merged"))
        self.assertEqual(merged["state"], "merged")
        status = self.svc.merge_status(PROJECT, 12)
        self.assertFalse(status["eligible"])
        self.assertIn("merge request is merged", status["reasons"])
        self.svc.ingest_event(mr_event(iid=13, author="forge-bot-executor"))
        closed = self.svc.ingest_event(mr_event(iid=13, action="close", state="closed"))
        self.assertEqual(closed["state"], "closed")
        self.assertIn("merge request is closed", self.svc.merge_status(PROJECT, 13)["reasons"])

    def test_approvals_rules_and_sha_binding(self):
        self.svc.ingest_event(mr_event(author="forge-bot-executor"))
        status = self.svc.merge_status(PROJECT, 12)
        self.assertFalse(status["eligible"])
        self.assertEqual(status["approvals"]["required"], 1)
        with self.assertRaises(policy.PolicyError) as ctx:
            self.svc.record_approval(PROJECT, 12, "forge-bot-executor")
        self.assertEqual(ctx.exception.code, 403)
        ap = self.svc.record_approval(PROJECT, 12, "owner")
        self.assertTrue(ap["recorded"])
        self.assertFalse(self.svc.record_approval(PROJECT, 12, "owner")["recorded"])
        status = self.svc.merge_status(PROJECT, 12)
        self.assertTrue(status["eligible"], status["reasons"])
        self.assertEqual(status["approvals"]["reviewers"], ["owner"])
        self.svc.ingest_event(mr_event(author="forge-bot-executor", sha=SHA2))
        status = self.svc.merge_status(PROJECT, 12)
        self.assertFalse(status["eligible"])
        self.assertEqual(status["approvals"]["count"], 0)
        self.svc.record_approval(PROJECT, 12, "owner")
        self.assertTrue(self.svc.merge_status(PROJECT, 12)["eligible"])
        self.assertEqual(self.svc.revoke_approval(PROJECT, 12, "owner")["removed"], 2)
        self.assertFalse(self.svc.merge_status(PROJECT, 12)["eligible"])

    def test_self_approval_and_allowlist(self):
        self.svc.ingest_event(mr_event(author="human-dev"))
        with self.assertRaises(policy.PolicyError) as ctx:
            self.svc.record_approval(PROJECT, 12, "human-dev")
        self.assertEqual(ctx.exception.code, 403)
        svc = policy.PolicyService(os.path.join(self.tmp.name, "s2"), policy.load_config(base_config(
            {"required_approvals": 1, "require_checks": False, "allowed_approvers": ["owner"]})), clock=self.clock)
        svc.ingest_event(mr_event())
        with self.assertRaises(policy.PolicyError) as ctx:
            svc.record_approval(PROJECT, 12, "someone")
        self.assertEqual(ctx.exception.code, 403)
        self.assertTrue(svc.record_approval(PROJECT, 12, "owner")["recorded"])

    def test_checks_lifecycle_and_required_rules(self):
        self.svc.ingest_event(mr_event(author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 12, "owner")
        run = self.svc.create_check(PROJECT, SHA1, "unit", status="in_progress")
        self.assertEqual(run["status"], "in_progress")
        with self.assertRaises(policy.PolicyError):
            self.svc.create_check(PROJECT, SHA1, "x", status="completed")
        with self.assertRaises(policy.PolicyError):
            self.svc.create_check(PROJECT, SHA1, "x", status="queued", conclusion="success")
        run = self.svc.update_check(run["id"], status="completed", conclusion="success", summary="ok")
        self.assertEqual(run["conclusion"], "success")
        self.assertEqual(len(self.svc.list_checks(project=PROJECT, ref=SHA1)), 1)
        with self.assertRaises(policy.PolicyError):
            self.svc.update_check(run["id"], status="completed", conclusion="nope")
        with self.assertRaises(policy.PolicyError):
            self.svc.update_check("missing", status="completed")
        self.assertTrue(self.svc.merge_status(PROJECT, 12)["eligible"])
        svc = policy.PolicyService(os.path.join(self.tmp.name, "s4"), policy.load_config(base_config(
            {"required_approvals": 1, "require_checks": True})), clock=self.clock)
        svc.ingest_event(mr_event(author="forge-bot-executor"))
        svc.record_approval(PROJECT, 12, "owner")
        self.assertIn("no checks reported", svc.merge_status(PROJECT, 12)["reasons"])
        svc.create_check(PROJECT, SHA1, "unit", status="in_progress")
        self.assertIn("check pending: unit (in_progress)", svc.merge_status(PROJECT, 12)["reasons"])
        svc.create_check(PROJECT, SHA1, "unit", status="completed", conclusion="failure")
        self.assertIn("check failed: unit (failure)", svc.merge_status(PROJECT, 12)["reasons"])
        svc.create_check(PROJECT, SHA1, "unit", status="completed", conclusion="success")
        self.assertTrue(svc.merge_status(PROJECT, 12)["eligible"])
        svc = policy.PolicyService(os.path.join(self.tmp.name, "s3"), policy.load_config(base_config(
            {"required_approvals": 1, "require_checks": True, "required_checks": ["unit", "lint"]})),
            clock=self.clock)
        svc.ingest_event(mr_event(author="forge-bot-executor"))
        svc.record_approval(PROJECT, 12, "owner")
        status = svc.merge_status(PROJECT, 12)
        self.assertIn("required check missing: unit", status["reasons"])
        svc.create_check(PROJECT, SHA1, "unit", status="completed", conclusion="success")
        svc.create_check(PROJECT, SHA1, "lint", status="completed", conclusion="failure")
        status = svc.merge_status(PROJECT, 12)
        self.assertIn("required check failed: lint (failure)", status["reasons"])
        svc.create_check(PROJECT, SHA1, "lint", status="completed", conclusion="neutral")
        self.assertTrue(svc.merge_status(PROJECT, 12)["eligible"])

    def test_queue_enqueue_process_and_guards(self):
        self.svc.ingest_event(mr_event(iid=12, author="forge-bot-executor"))
        with self.assertRaises(policy.PolicyError) as ctx:
            self.mq.enqueue(PROJECT, 12)
        self.assertEqual(ctx.exception.code, 409)
        self.svc.record_approval(PROJECT, 12, "owner")
        first = self.mq.enqueue(PROJECT, 12)
        self.assertEqual((first["state"], first["position"]), ("queued", 1))
        self.assertEqual(self.mq.enqueue(PROJECT, 12)["id"], first["id"])
        self.assertEqual([(e["mr_iid"], e["position"]) for e in self.mq.entries(PROJECT, active_only=True)],
                         [(12, 1)])
        self.svc.ingest_event(mr_event(iid=13, author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 13, "owner")
        second = self.mq.enqueue(PROJECT, 13)
        self.assertEqual(second["position"], 2)
        self.assertEqual(self.svc.merge_status(PROJECT, 13)["queue"]["position"], 2)

        calls = []

        class FakeAdapter:
            def merge(self, project, mr_iid, head_sha, target_branch):
                calls.append((project, mr_iid, head_sha, target_branch))
                return {"state": "merged"}

        done = self.mq.process_all(PROJECT, FakeAdapter())
        self.assertEqual([d["mr_iid"] for d in done], [12, 13])
        self.assertEqual([d["state"] for d in done], ["merged", "merged"])
        self.assertEqual(calls, [(PROJECT, 12, SHA1, "board-agents"), (PROJECT, 13, SHA1, "board-agents")])
        self.assertEqual(self.svc.get_mr(PROJECT, 12)["state"], "merged")
        self.assertIsNone(self.mq.process_next(PROJECT, FakeAdapter()))
        actions = [line["action"] for line in self._audit()]
        self.assertIn("merge.enqueued", actions)
        self.assertIn("merge.merged", actions)

    def test_queue_fails_on_head_change_and_adapter_error(self):
        self.svc.ingest_event(mr_event(iid=12, author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 12, "owner")
        self.mq.enqueue(PROJECT, 12)
        self.svc.ingest_event(mr_event(iid=12, author="forge-bot-executor", sha=SHA2))

        class NeverAdapter:
            def merge(self, *args):
                raise AssertionError("must not merge a stale queue entry")

        entry = self.mq.process_next(PROJECT, NeverAdapter())
        self.assertEqual(entry["state"], "failed")
        self.assertIn("head changed since enqueue", entry["last_error"])

        self.svc.ingest_event(mr_event(iid=13, author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 13, "owner")
        self.mq.enqueue(PROJECT, 13)

        class BrokeAdapter:
            def merge(self, *args):
                raise merge_queue.MergeError("conflict")

        entry = self.mq.process_next(PROJECT, BrokeAdapter())
        self.assertEqual(entry["state"], "failed")
        self.assertEqual(entry["last_error"], "conflict")

        self.svc.ingest_event(mr_event(iid=14, author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 14, "owner")
        queued = self.mq.enqueue(PROJECT, 14)
        cancelled = self.mq.cancel(PROJECT, queued["id"])
        self.assertEqual(cancelled["state"], "cancelled")
        with self.assertRaises(policy.PolicyError) as ctx:
            self.mq.cancel(PROJECT, queued["id"])
        self.assertEqual(ctx.exception.code, 409)

    def test_queue_reports_missing_and_mismatched_entries(self):
        with self.assertRaises(policy.PolicyError) as ctx:
            self.mq.enqueue(PROJECT, 99)
        self.assertEqual(ctx.exception.code, 404)
        with self.assertRaises(policy.PolicyError) as ctx:
            self.mq.get(4242)
        self.assertEqual(ctx.exception.code, 404)
        self.svc.ingest_event(mr_event(iid=12, author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 12, "owner")
        queued = self.mq.enqueue(PROJECT, 12)
        with self.assertRaises(policy.PolicyError) as ctx:
            self.mq.cancel("other/project", queued["id"])
        self.assertEqual(ctx.exception.code, 404)
        self.mq.cancel(PROJECT, queued["id"])
        inactive = self.mq.entries(PROJECT)
        self.assertEqual([(e["mr_iid"], e["state"], e["position"]) for e in inactive],
                         [(12, "cancelled", None)])

    def test_queue_process_fails_on_lost_eligibility_or_tracking(self):
        class NeverAdapter:
            def merge(self, *args):
                raise AssertionError("must not merge an ineligible entry")

        self.svc.ingest_event(mr_event(iid=12, author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 12, "owner")
        self.mq.enqueue(PROJECT, 12)
        self.svc.revoke_approval(PROJECT, 12, "owner")
        entry = self.mq.process_next(PROJECT, NeverAdapter())
        self.assertEqual(entry["state"], "failed")
        self.assertIn("not eligible", entry["last_error"])

        self.svc.ingest_event(mr_event(iid=13, author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 13, "owner")
        self.mq.enqueue(PROJECT, 13)
        with self.svc._write() as conn:
            conn.execute("DELETE FROM mr_state WHERE project = ? AND mr_iid = ?", (PROJECT, 13))
        entry = self.mq.process_next(PROJECT, NeverAdapter())
        self.assertEqual(entry["state"], "failed")
        self.assertEqual(entry["last_error"], "merge request is not tracked")

    def test_queue_process_all_stops_after_first_failure(self):
        for iid in (14, 15):
            self.svc.ingest_event(mr_event(iid=iid, author="forge-bot-executor"))
            self.svc.record_approval(PROJECT, iid, "owner")
            self.mq.enqueue(PROJECT, iid)
        self.svc.revoke_approval(PROJECT, 14, "owner")
        merged = []

        class FakeAdapter:
            def merge(self, project, mr_iid, head_sha, target_branch):
                merged.append(mr_iid)
                return {"state": "merged"}

        done = self.mq.process_all(PROJECT, FakeAdapter())
        self.assertEqual([(d["mr_iid"], d["state"]) for d in done], [(14, "failed")])
        self.assertEqual(merged, [])
        self.assertEqual([e["mr_iid"] for e in self.mq.entries(PROJECT, active_only=True)], [15])

    def test_queue_records_unexpected_adapter_error(self):
        self.svc.ingest_event(mr_event(iid=16, author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 16, "owner")
        self.mq.enqueue(PROJECT, 16)

        class ExplodingAdapter:
            def merge(self, *args):
                raise RuntimeError("boom")

        entry = self.mq.process_next(PROJECT, ExplodingAdapter())
        self.assertEqual(entry["state"], "failed")
        self.assertIn("adapter error", entry["last_error"])

    def test_validation_errors_are_clean_policy_errors(self):
        self.assertFalse(self.svc.merge_status(PROJECT, 99)["tracked"])
        with self.assertRaises(policy.PolicyError):
            self.svc.ingest_event("not-an-object")
        with self.assertRaises(policy.PolicyError):
            self.svc.ingest_event({"object_kind": "merge_request", "project": {"path_with_namespace": PROJECT},
                                   "object_attributes": {"iid": 1, "author_username": "x", "sha": "zzz"}})
        self.svc.ingest_event(mr_event(author="forge-bot-executor"))
        with self.assertRaises(policy.PolicyError):
            self.svc.record_approval(PROJECT, 12, "owner", sha="not-a-sha")
        with self.assertRaises(policy.PolicyError):
            self.svc.create_check(PROJECT, "not-a-sha", "unit")
        with self.assertRaises(policy.PolicyError):
            self.svc.create_check(PROJECT, SHA1, "unit", status="weird")
        with self.assertRaises(policy.PolicyError):
            self.svc.create_check(PROJECT, SHA1, "unit", status="completed", conclusion="weird")
        with self.assertRaises(policy.PolicyError):
            self.svc.list_checks(project=PROJECT, ref="not-a-sha")
        with self.assertRaises(policy.PolicyError):
            self.svc.list_checks(project=PROJECT, mr_iid=True)
        run = self.svc.create_check(PROJECT, SHA1, "unit", status="in_progress", mr_iid=12)
        self.assertEqual([c["id"] for c in self.svc.list_checks(project=PROJECT, mr_iid=12)], [run["id"]])
        with self.assertRaises(policy.PolicyError):
            self.svc.update_check(run["id"], status="weird")
        with self.assertRaises(policy.PolicyError):
            self.svc.update_check(run["id"], status="completed")
        stopped = self.svc.update_check(run["id"], status="queued")
        self.assertEqual((stopped["status"], stopped["conclusion"]), ("queued", None))

    def test_required_check_pending_and_narrowed_approvers(self):
        svc = policy.PolicyService(os.path.join(self.tmp.name, "s5"), policy.load_config(base_config(
            {"required_approvals": 1, "require_checks": True, "required_checks": ["unit"]})),
            clock=self.clock)
        svc.ingest_event(mr_event(author="forge-bot-executor"))
        svc.record_approval(PROJECT, 12, "outsider")
        svc.create_check(PROJECT, SHA1, "unit", status="in_progress")
        status = svc.merge_status(PROJECT, 12)
        self.assertIn("required check pending: unit (in_progress)", status["reasons"])
        svc = policy.PolicyService(os.path.join(self.tmp.name, "s5"), policy.load_config(base_config(
            {"required_approvals": 1, "require_checks": False, "allowed_approvers": ["owner"]})),
            clock=self.clock)
        status = svc.merge_status(PROJECT, 12)
        self.assertEqual(status["approvals"]["count"], 0)
        self.assertIn("0/1 approvals required", status["reasons"])

    def test_merge_status_without_head_sha_requires_it_for_checks(self):
        svc = policy.PolicyService(os.path.join(self.tmp.name, "s6"), policy.load_config(base_config(
            {"required_approvals": 0, "require_checks": True})), clock=self.clock)
        svc.ingest_event(mr_event(sha=""))
        status = svc.merge_status(PROJECT, 12)
        self.assertIn("no head sha", status["reasons"])
        self.assertFalse(status["eligible"])

    def test_audit_records_policy_actions(self):
        self.svc.ingest_event(mr_event(author="forge-bot-executor"))
        self.svc.record_approval(PROJECT, 12, "owner")
        self.svc.create_check(PROJECT, SHA1, "unit", status="completed", conclusion="success")
        actions = [line["action"] for line in self._audit()]
        for expected in ("mr.updated", "approval.recorded", "check.created"):
            self.assertIn(expected, actions)


class FakeGitLab(BaseHTTPRequestHandler):
    calls = []
    status = 200
    raw = None

    def do_PUT(self):  # noqa: N802
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        FakeGitLab.calls.append((self.path, self.headers.get("PRIVATE-TOKEN"), body))
        if FakeGitLab.raw is not None:
            payload = FakeGitLab.raw
        else:
            payload = json.dumps({"state": "merged" if FakeGitLab.status == 200 else "opened"}).encode()
        self.send_response(FakeGitLab.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


class AdapterTest(unittest.TestCase):
    def setUp(self):
        FakeGitLab.calls = []
        FakeGitLab.status = 200
        FakeGitLab.raw = None
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeGitLab)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()

    def test_adapter_merges_and_surfaces_failure(self):
        adapter = merge_queue.GitLabAdapter(f"http://127.0.0.1:{self.port}", "tok")
        out = adapter.merge(PROJECT, 12, SHA1, "board-agents")
        self.assertEqual(out["state"], "merged")
        path, token, body = FakeGitLab.calls[0]
        self.assertEqual(path, "/api/v4/projects/taibe%2Fforge/merge_requests/12/merge")
        self.assertEqual(token, "tok")
        self.assertEqual(body["sha"], SHA1)
        FakeGitLab.status = 405
        with self.assertRaises(merge_queue.MergeError):
            adapter.merge(PROJECT, 12, SHA1, "board-agents")
        with self.assertRaises(ValueError):
            merge_queue.GitLabAdapter("ftp://x", "tok")

    def test_adapter_reports_unreachable_bad_json_and_incomplete_merge(self):
        adapter = merge_queue.GitLabAdapter(f"http://127.0.0.1:{self.port}", "tok")
        FakeGitLab.raw = b"not json"
        with self.assertRaises(merge_queue.MergeError) as ctx:
            adapter.merge(PROJECT, 12, SHA1, "board-agents")
        self.assertIn("bad json", str(ctx.exception))
        FakeGitLab.raw = json.dumps({"state": "opened"}).encode()
        with self.assertRaises(merge_queue.MergeError) as ctx:
            adapter.merge(PROJECT, 12, SHA1, "board-agents")
        self.assertIn("did not complete", str(ctx.exception))
        dead = merge_queue.GitLabAdapter("http://127.0.0.1:1", "tok", timeout=1)
        with self.assertRaises(merge_queue.MergeError) as ctx:
            dead.merge(PROJECT, 12, SHA1, "board-agents")
        self.assertIn("unreachable", str(ctx.exception))


class CliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = os.path.join(self.tmp.name, "state")
        self.config = os.path.join(self.tmp.name, "policy.json")
        with open(self.config, "w", encoding="utf-8") as f:
            json.dump(base_config(), f)

    def tearDown(self):
        self.tmp.cleanup()

    def test_cli_reports_bad_config_without_traceback(self):
        missing = os.path.join(self.tmp.name, "missing.json")
        self.assertEqual(server.main(["--state", self.state, "--config", missing]), 2)
        self.assertEqual(merge_queue.main(["--state", self.state, "--config", missing, "queue", "list"]), 2)

    def test_cli_process_without_gitlab_token_is_clean_error(self):
        with unittest.mock.patch.dict(os.environ, {"FORGE_GITLAB_TOKEN": ""}):
            code = merge_queue.main(["--state", self.state, "--config", self.config,
                                     "queue", "process", "--project", PROJECT,
                                     "--gitlab-url", "http://127.0.0.1:1"])
        self.assertEqual(code, 2)


class HttpTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.svc = policy.PolicyService(os.path.join(self.tmp.name, "state"),
                                        policy.load_config(base_config()), clock=Clock())
        self.admin = "admin-secret"
        self.calls = []

        class FakeAdapter:
            def merge(self, project, mr_iid, head_sha, target_branch):
                self.calls = getattr(self, "calls", [])
                return {"state": "merged"}

        self.adapter = FakeAdapter()
        self.server = server.make_server("127.0.0.1", 0, self.svc, self.admin, self.adapter)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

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

    def test_http_lifecycle(self):
        auth = {"Authorization": f"Bearer {self.admin}"}
        code, body = self._call("POST", "/events", bus_event(author="forge-bot-executor"), auth)
        self.assertEqual(code, 200)
        self.assertEqual(body["mr"]["author"], "forge-bot-executor")
        code, body = self._call("GET", f"/merge-status?project={PROJECT}&mr=12")
        self.assertEqual(code, 200)
        self.assertFalse(body["status"]["eligible"])
        code, body = self._call("POST", "/approvals", {"project": PROJECT, "mr_iid": 12, "reviewer": "owner"}, auth)
        self.assertEqual(code, 201)
        code, body = self._call("POST", "/checks", {"project": PROJECT, "ref": SHA1, "name": "unit",
                                                    "status": "completed", "conclusion": "success"}, auth)
        self.assertEqual(code, 201)
        check_id = body["check"]["id"]
        code, body = self._call("PATCH", f"/checks/{check_id}", {"summary": "green"}, auth)
        self.assertEqual(code, 200)
        code, body = self._call("GET", f"/checks?project={PROJECT}&ref={SHA1}")
        self.assertEqual(len(body["checks"]), 1)
        code, body = self._call("POST", "/queue", {"project": PROJECT, "mr_iid": 12}, auth)
        self.assertEqual(code, 201)
        code, body = self._call("GET", f"/queue?project={PROJECT}")
        self.assertEqual(body["entries"][0]["state"], "queued")
        code, body = self._call("POST", "/queue/process", {"project": PROJECT}, auth)
        self.assertEqual(code, 200)
        self.assertEqual(body["entry"]["state"], "merged")
        code, body = self._call("GET", "/health")
        self.assertEqual(code, 200)
        self.assertTrue(body["ok"] and body["mutations"])

    def test_auth_and_errors(self):
        code, body = self._call("POST", "/events", bus_event())
        self.assertEqual((code, body["error"]), (401, "admin token required"))
        code, body = self._call("POST", "/events", bus_event(), {"Authorization": "Bearer wrong"})
        self.assertEqual(code, 401)
        code, body = self._call("GET", "/merge-status?project=x")
        self.assertEqual(code, 400)
        code, body = self._call("GET", f"/merge-status?project={PROJECT}&mr=abc")
        self.assertEqual(code, 400)
        code, body = self._call("GET", "/nope")
        self.assertEqual(code, 404)
        code, body = self._call("DELETE", "/queue")
        self.assertEqual(code, 405)
        auth = {"Authorization": f"Bearer {self.admin}"}
        code, body = self._call("POST", "/queue/process", {"project": PROJECT})
        self.assertEqual(code, 401)
        ro = server.make_server("127.0.0.1", 0, self.svc, "")
        ro_port = ro.server_address[1]
        threading.Thread(target=ro.serve_forever, daemon=True).start()
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{ro_port}/approvals",
                                         data=json.dumps({"project": PROJECT}).encode(), method="POST",
                                         headers={"Content-Type": "application/json"})
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req, timeout=5)
            self.assertEqual(ctx.exception.code, 401)
        finally:
            ro.shutdown()
            ro.server_close()
        code, body = self._call("POST", "/approvals", {"project": PROJECT, "mr_iid": 99, "reviewer": "owner"}, auth)
        self.assertEqual(code, 404)


class ExampleConfigTest(unittest.TestCase):
    def test_example_config_loads_and_marks_all_role_bots_as_agents(self):
        here = os.path.dirname(os.path.abspath(__file__))
        cfg = policy.load_rules(os.path.join(here, "policy.example.json"))
        with open(os.path.join(here, "..", "identity", "roles.example.json"), encoding="utf-8") as f:
            usernames = {spec["username"] for spec in json.load(f)["roles"].values()}
        self.assertTrue(usernames)
        self.assertEqual(sorted(usernames - set(cfg.agents)), [])


if __name__ == "__main__":
    unittest.main()
