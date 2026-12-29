#!/usr/bin/env python3
"""Тесты forge ux: дашборд, экран ревью, экран проверок, статика, экранирование."""
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

import ux

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "policy"))
import policy  # noqa: E402

PROJECT = "taibe/forge"
SHA1 = "c" * 40
SHA2 = "d" * 40


class Clock:
    def __init__(self, now=1_800_000_000):
        self.now = now

    def __call__(self):
        return self.now


def mr_event(iid=12, author="forge-bot-executor", sha=SHA1):
    return {
        "object_kind": "merge_request",
        "project": {"path_with_namespace": PROJECT},
        "object_attributes": {
            "iid": iid, "action": "open", "state": "opened", "target_branch": "board-agents",
            "last_commit": {"id": sha}, "author_username": author,
        },
    }


class UXTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        state = os.path.join(self.tmp.name, "state")
        cfg = policy.load_config({
            "defaults": {"required_approvals": 1, "require_checks": True, "required_checks": ["unit"]},
            "agents": ["forge-bot-executor"],
        })
        self.svc = policy.PolicyService(state, cfg, clock=Clock())
        self.svc.ingest_event(mr_event())
        self.svc.record_approval(PROJECT, 12, "owner")
        self.svc.create_check(PROJECT, SHA1, "unit", status="completed", conclusion="success", summary="ok",
                              mr_iid=12)
        self.svc.ingest_event(mr_event(iid=13, sha=SHA2))
        self.svc.create_check(PROJECT, SHA2, "unit", status="completed", conclusion="failure",
                              summary="<script>alert(1)</script>", mr_iid=13)
        self.server = ux.make_server("127.0.0.1", 0, self.svc)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _get(self, path):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=5) as r:
                return r.status, r.headers.get("Content-Type", ""), r.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get("Content-Type", ""), e.read().decode("utf-8")

    def test_dashboard_shows_activity_and_counts(self):
        code, ctype, page = self._get("/")
        self.assertEqual(code, 200)
        self.assertIn("text/html", ctype)
        self.assertIn("tAIBE Forge", page)
        self.assertIn("Дашборд агентской активности", page)
        self.assertIn("approval.recorded", page)
        self.assertIn("forge-bot-executor", page)
        self.assertIn("tokens.css", page)
        data = ux.dashboard_data(self.svc)
        self.assertEqual(data["agents"], ["forge-bot-executor"])
        self.assertGreaterEqual(data["total"], 5)
        self.assertLessEqual(len(data["events"]), 20)

    def test_review_screen_eligible_and_blocked(self):
        code, _, page = self._get(f"/review?project={PROJECT}&mr=12")
        self.assertEqual(code, 200)
        self.assertIn("Готов к слиянию", page)
        self.assertIn("Апрувы", page)
        self.assertIn("owner", page)
        self.assertIn("unit", page)
        self.assertIn("бот", page)
        code, _, page = self._get(f"/review?project={PROJECT}&mr=13")
        self.assertEqual(code, 200)
        self.assertIn("Слияние заблокировано", page)
        self.assertIn("0/1 approvals required", page)
        self.assertIn("required check failed: unit (failure)", page)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", page)
        self.assertNotIn("<script>alert(1)</script>", page)

    def test_checks_screen_and_filters(self):
        code, _, page = self._get("/checks")
        self.assertEqual(code, 200)
        self.assertIn("Проверки", page)
        self.assertIn("unit", page)
        code, _, page = self._get(f"/checks?project={PROJECT}&ref={SHA1}")
        self.assertEqual(code, 200)
        self.assertIn("tAIBE Forge", page)
        code, _, page = self._get(f"/checks?project={PROJECT}&mr=12")
        self.assertEqual(code, 200)
        self.assertIn("/review?project=taibe%2Fforge&mr=12", page)
        code, _, page = self._get("/checks?mr=abc")
        self.assertEqual(code, 400)

    def test_review_errors_and_unknown(self):
        code, _, _ = self._get(f"/review?project={PROJECT}&mr=999")
        self.assertEqual(code, 404)
        code, _, _ = self._get("/review?project=bad&mr=12")
        self.assertEqual(code, 400)
        code, _, _ = self._get("/review")
        self.assertEqual(code, 400)
        code, _, page = self._get(f"/review?project={PROJECT}&mr=999")
        self.assertIn("не отслеживается", page)

    def test_static_and_http_framing(self):
        code, ctype, css = self._get("/static/tokens.css")
        self.assertEqual(code, 200)
        self.assertIn("text/css", ctype)
        self.assertIn("--accent", css)
        self.assertIn(".badge", css)
        code, ctype, svg = self._get("/static/forge-mark.svg")
        self.assertEqual(code, 200)
        self.assertIn("image/svg+xml", ctype)
        self.assertIn("<svg", svg)
        code, _, _ = self._get("/static/../policy.py")
        self.assertEqual(code, 404)
        code, _, _ = self._get("/nope")
        self.assertEqual(code, 404)
        code, ctype, body = self._get("/health")
        self.assertEqual(code, 200)
        self.assertIn("application/json", ctype)
        self.assertIn('"ok": true', body)
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/", data=b"{}", method="POST",
                                     headers={"Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 405)

    def test_main_reports_bad_config(self):
        missing = os.path.join(self.tmp.name, "missing.json")
        self.assertEqual(ux.main(["--state", os.path.join(self.tmp.name, "state2"), "--config", missing]), 2)

    def test_render_helpers_escape_and_handle_empty(self):
        data = {"total": 0, "recent_24h": 0, "events": [], "bots": [], "actions": [], "active_tokens": 0,
                "queue_active": 0, "checks_total": 0, "checks_bad": 0, "agents": [], "generated_at": "now"}
        page = ux.render_dashboard(data)
        self.assertIn("Пока пусто", page)
        self.assertIn("Событий нет", page)
        page = ux.render_checks([], PROJECT, "")
        self.assertIn("Проверок нет", page)
        page = ux.render_review({"project": PROJECT, "mr_iid": 1, "tracked": False}, None)
        self.assertIn("не отслеживается", page)


if __name__ == "__main__":
    unittest.main()
