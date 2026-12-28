#!/usr/bin/env python3
"""Tests of deploy.py (SE-60 S60-3, `docs/specs/merge-train.md` Ф3): итог деплоя и пробы прода.
Run: python3 -I eval/nerve/test_deploy.py"""
import os
import sys
import unittest
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import deploy  # noqa: E402
import gh_source  # noqa: E402
import release_doc  # noqa: E402
import sources  # noqa: E402

SHA = "a" * 40
OTHER = "b" * 40
NOW = datetime(2026, 12, 24, 12, 0, 0, tzinfo=timezone.utc)
CFG = {"github": {"repo": "agolubenk/HR_Helper-v2"},
       "deploy": {"workflow": "deploy-contabo.yml", "base_url": "https://app.hrhelper.space",
                  "probes": [{"path": "/api/v1/health/ready", "codes": [200]},
                             {"path": "/", "codes": [200, 302]},
                             {"path": "/login", "codes": [200]}],
                  "timeout_min": 120, "start_wait_min": 10}}


class Ctx:
    def __init__(self, now=NOW):
        self.cfg = CFG
        self.now = now
        self.state = {}
        self.events = []

    def emit(self, key, kind, cls, to, text, src="", **extra):
        self.events.append({"key": key, "kind": kind, "cls": cls, "to": to, "text": text, **extra})


def run_map(mapping):
    def fake(cmd, *a, **kw):
        for prefix, answer in mapping:
            if cmd[:len(prefix)] == prefix:
                return answer(cmd) if callable(answer) else answer
        return 1, "", "unexpected: " + " ".join(cmd)
    return fake


def runs_body(runs):
    return 0, '{"workflow_runs": [' + ",".join(
        '{"id": %d, "path": ".github/workflows/deploy-contabo.yml", "head_sha": "%s", "status": "%s", '
        '"conclusion": %s, "created_at": "%s", "run_started_at": "%s"}' % (
            r["id"], r.get("head_sha", SHA), r.get("status", "completed"),
            '"%s"' % r["conclusion"] if r.get("conclusion") else "null",
            r.get("created_at", "2026-12-24T11:00:00Z"), r.get("started", "2026-12-24T11:01:00Z"))
        for r in runs) + ']}', ""


class ConfigTest(unittest.TestCase):
    def test_config_and_missing_block(self):
        self.assertEqual(deploy.config(CFG)["workflow"], "deploy-contabo.yml")
        self.assertIsNone(deploy.config({}))
        self.assertIsNone(deploy.config({"deploy": {"workflow": "x"}}))
        bad = {**CFG, "deploy": {**CFG["deploy"], "probes": [{"path": "/x", "codes": []}]}}
        self.assertIsNone(deploy.config(bad))


class PollTest(unittest.TestCase):
    def setUp(self):
        self.real_run, self.real_http, self.real_sleep = sources.run, deploy.http_code, deploy.SLEEP
        self.now = NOW
        self.http = lambda url: 200
        deploy.http_code = lambda url: self.http(url)
        deploy.SLEEP = lambda s: None
        self.ctx = Ctx()
        self.addCleanup(setattr, sources, "run", self.real_run)
        self.addCleanup(setattr, deploy, "http_code", self.real_http)
        self.addCleanup(setattr, deploy, "SLEEP", self.real_sleep)

    def item(self):
        ctx = self.ctx
        ctx.state["deploy"] = {"items": {"5": {"pr": 5, "sha": SHA, "merged_at": "2026-12-24T11:00:00Z",
                                               "state": "waiting", "run_id": None}}}
        return ctx

    def test_no_run_in_start_wait_is_without_deploy(self):
        sources.run = run_map([(["gh", "api"], runs_body([]))])
        ctx = self.item()
        ctx.now = NOW + timedelta(minutes=11)
        out = deploy.poll(ctx, {})
        item = ctx.state["deploy"]["items"]["5"]
        self.assertEqual((item["state"], item["outcome"], item["text"]), ("done", "ok", "без деплоя"))
        self.assertEqual((out["5"]["text"], ctx.events[0]["to"], ctx.events[0]["cls"]), ("без деплоя", ["coord"], "digest"))

    def test_running_run_times_out_red(self):
        sources.run = run_map([(["gh", "api"], runs_body([{"id": 7, "status": "in_progress"}]))])
        ctx = self.item()
        ctx.now = NOW + timedelta(minutes=122)
        deploy.poll(ctx, {})
        item = ctx.state["deploy"]["items"]["5"]
        self.assertEqual(item["outcome"], "red")
        self.assertIn("деплой не кончился", item["text"])
        self.assertEqual((ctx.events[0]["to"], ctx.events[0]["cls"]), (["release"], "nervous"))

    def test_success_then_three_probes_green(self):
        sources.run = run_map([(["gh", "api"], runs_body([{"id": 7, "conclusion": "success"}]))])
        seen = {"login": 0}

        def http(url):
            if url.endswith("/login"):
                seen["login"] += 1
                return 502 if seen["login"] == 1 else 200
            return 200

        self.http = http
        ctx = self.item()
        deploy.poll(ctx, {})
        item = ctx.state["deploy"]["items"]["5"]
        self.assertEqual((item["state"], item["outcome"], item["text"]), ("done", "ok", "деплой + 3 пробы"))
        self.assertEqual(seen["login"], 2)
        self.assertEqual((ctx.events[0]["to"], ctx.events[0]["cls"]), (["coord"], "digest"))
        deploy.poll(ctx, {})
        self.assertEqual(len(ctx.events), 1)

    def test_three_failed_probes_go_red_once_in_one_pass(self):
        sources.run = run_map([(["gh", "api"], runs_body([{"id": 7, "conclusion": "success"}]))])
        calls = {"n": 0}
        self.http = lambda url: calls.__setitem__("n", calls["n"] + 1) or 502
        ctx = self.item()
        deploy.poll(ctx, {})
        item = ctx.state["deploy"]["items"]["5"]
        self.assertEqual(item["outcome"], "red")
        self.assertIn("/api/v1/health/ready", item["text"])
        self.assertEqual(calls["n"], deploy.PROBE_TRIES * 3)
        self.assertEqual(len(ctx.events), 1)
        self.assertEqual(ctx.events[0]["to"], ["release"])

    def test_cancelled_run_is_green_when_a_descendant_succeeded(self):
        def answer(cmd):
            if "/compare/" in cmd[2]:
                return 0, "ahead\n", ""
            if cmd[2].endswith("head_sha=" + SHA):
                return runs_body([{"id": 8, "conclusion": "cancelled", "status": "completed"}])
            return runs_body([{"id": 9, "head_sha": OTHER, "conclusion": "success", "status": "completed"}])
        sources.run = run_map([(["gh", "api"], answer)])
        ctx = self.item()
        deploy.poll(ctx, {})
        item = ctx.state["deploy"]["items"]["5"]
        self.assertEqual((item["outcome"], item["text"]), ("ok", "выкачен прогоном " + OTHER[:9]))
        self.assertEqual(ctx.events[0]["to"], ["coord"])

    def test_cancelled_waits_for_a_possible_descendant_until_timeout(self):
        def answer(cmd):
            if cmd[2].endswith("head_sha=" + SHA):
                return runs_body([{"id": 8, "conclusion": "cancelled", "status": "completed"}])
            return runs_body([{"id": 9, "head_sha": OTHER, "conclusion": "failure", "status": "completed"}])
        sources.run = run_map([(["gh", "api"], answer)])
        ctx = self.item()
        ctx.now = NOW + timedelta(minutes=11)
        deploy.poll(ctx, {})
        self.assertEqual((ctx.state["deploy"]["items"]["5"]["state"], ctx.events), ("running", []))
        ctx.now = NOW + timedelta(minutes=123)
        deploy.poll(ctx, {})
        item = ctx.state["deploy"]["items"]["5"]
        self.assertEqual((item["outcome"], ctx.events[0]["to"]), ("red", ["release"]))

    def test_manual_run_is_not_deploy_evidence(self):
        body = ('{"workflow_runs": [{"id": 7, "path": ".github/workflows/deploy-contabo.yml", "head_sha": "%s", '
                '"status": "completed", "conclusion": "success", "event": "workflow_dispatch", '
                '"created_at": "2026-12-24T11:00:00Z"}]}' % SHA)
        sources.run = run_map([(["gh", "api"], (0, body, ""))])
        ctx = self.item()
        ctx.now = NOW + timedelta(minutes=11)
        deploy.poll(ctx, {})
        self.assertEqual((ctx.state["deploy"]["items"]["5"]["outcome"], ctx.state["deploy"]["items"]["5"]["text"]),
                         ("ok", "без деплоя"))

    def test_done_item_is_pruned_after_keep(self):
        sources.run = run_map([(["gh", "api"], runs_body([]))])
        ctx = self.item()
        ctx.now = NOW + timedelta(minutes=11)
        deploy.poll(ctx, {})
        ctx.now += timedelta(seconds=deploy.DONE_KEEP_S + 1)
        deploy.poll(ctx, {})
        self.assertEqual(ctx.state["deploy"]["items"], {})


class DocAndMergeTest(unittest.TestCase):
    def test_deploy_row_is_added_and_not_in_order(self):
        known = {"7": {"head": OTHER, "ready": True, "approved": ["a", "b"], "quorum_at": "2026-12-24T10:00:00Z",
                       "mergeable": "MERGEABLE"}}
        doc = release_doc.build(known, {}, "control", lambda p: "ok", 2, "k",
                                {"5": {"text": "деплой + 3 пробы", "outcome": "ok"},
                                 "7": {"text": "деплой идёт", "outcome": ""}})
        rows = {r["pr"]: r for r in doc["rows"]}
        self.assertEqual(doc["order"], [7])
        self.assertEqual(rows[5], {"pr": 5, "deploy": "деплой + 3 пробы"})
        self.assertEqual(rows[7]["deploy"], "деплой идёт")

    def test_show_text_renders_deploy_only_row(self):
        import release_cli
        doc = {"version": 5, "mode": "control", "order": [], "rows": [{"pr": 5, "deploy": "деплой + 3 пробы"}],
               "decisions": {}}
        text = release_cli.show_text(doc, [], "hr-helper", 1, False)
        self.assertIn("#5 · деплой: деплой + 3 пробы", text)

    @unittest.skipUnless(os.path.isdir(os.path.join(HERE, "..", "..", "instances")), "нет instances/ — выгрузка только eval")
    def test_products_render_without_optional_deploy(self):
        import products
        shared, prods = products.load()
        taibe = products.config_for("taibe", shared, prods)
        self.assertNotIn("deploy", taibe)
        rendered = products.render_text()
        self.assertIn('"deploy"', rendered)
        self.assertEqual(products.main(["render", "--check"]), 0)

    def test_merged_pr_records_merge_sha(self):
        real = sources.run
        sources.run = run_map([(["gh", "pr", "view"], (0, '{"mergeCommit": {"oid": "%s"}, '
                                                           '"mergedAt": "2026-12-24T11:00:00Z"}' % SHA, ""))])
        self.addCleanup(setattr, sources, "run", real)
        ctx = Ctx()
        item = deploy.record_merged(ctx, "agolubenk/HR_Helper-v2", 5, {"head": OTHER})
        self.assertEqual((item["sha"], item["pr"], item["merged_at"]), (SHA, 5, "2026-12-24T11:00:00Z"))
        self.assertIs(ctx.state["deploy"]["items"]["5"], item)

    def test_gh_closed_keeps_pr_on_deploy_record_failure(self):
        real_view, real_rec, real_run = gh_source._gh_view, deploy.record_merged, sources.run
        gh_source._gh_view = lambda repo, n: ([], [], "CLOSED", "2026-12-24T11:00:00Z", None)

        def broken(*a, **kw):
            raise RuntimeError("gh down")
        deploy.record_merged = broken
        ctx = Ctx()
        ctx.state["deploy"] = {"items": {}}
        known = {"5": {"head": SHA, "branch": "b"}}
        fails, gone = [], {}
        try:
            merged = gh_source._gh_closed(ctx, "agolubenk/HR_Helper-v2", known, set(), fails, gone)
        finally:
            gh_source._gh_view, deploy.record_merged, sources.run = real_view, real_rec, real_run
        self.assertEqual((merged, list(known), fails), ([], ["5"], ["#5: deploy: gh down"]))


if __name__ == "__main__":
    unittest.main()
