#!/usr/bin/env python3
"""zai_window: quota JSON -> panel dict, background poll (never blocks, keeps the last good values), the panel goes
in before the Codex anchor only once, ASGI middleware (route, dashboard, compressed body, other paths, one tracker
registration). headroom is not needed: its parts are faked. With headroom installed (the Mac) - the anchor is checked
in its real dashboard. Run: python3 -I infra/headroom/zai_window/test_zai_window.py
"""
import asyncio
import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import headroom_zai_window as Z  # noqa: E402

Q = {"level": "pro", "peak": True, "at": 1000.0,
     "h5": {"used": 4200, "total": 12000, "left": 7800, "pct": 35, "reset": 1000.0 + 3600},
     "week": {"used": 60000, "total": 60000, "left": 0, "pct": 100, "reset": None}}


def done(stdout, code=0, stderr=""):
    return subprocess.CompletedProcess([], code, stdout=stdout, stderr=stderr)


class StatsTest(unittest.TestCase):
    def test_to_stats(self):
        s = Z.to_stats(Q, now=1600.0)
        self.assertEqual((s["level"], s["peak"]), ("pro", True))
        self.assertEqual((s["five_hour"]["used"], s["five_hour"]["seconds_to_reset"]), (4200, 3000))
        self.assertIsNone(s["week"]["seconds_to_reset"])  # window not started: Z.AI sends no reset time
        self.assertEqual(s["week"]["pct"], 100.0)


class PollerTest(unittest.TestCase):
    def make(self, results, clock):
        calls = []

        def run(cmd, **kw):
            calls.append(cmd)
            r = results.pop(0)
            if isinstance(r, Exception):
                raise r
            return r
        return Z.Poller("/x/glm_quota.py", 300, run=run, clock=lambda: clock[0], spawn=lambda fn: fn()), calls

    def test_poll_then_cache_then_refresh(self):
        clock = [1000.0]
        p, calls = self.make([done(json.dumps(Q)), done(json.dumps({**Q, "level": "max"}))], clock)
        first = p.get()
        self.assertEqual(calls[0][-3:], ["/x/glm_quota.py", "quota", "--json"])
        self.assertEqual(calls[0][1], "-I")
        self.assertEqual((first["level"], first["error"]), ("pro", None))
        clock[0] = 1100.0
        self.assertEqual(p.get()["level"], "pro")
        self.assertEqual(len(calls), 1)  # within 300 s: no new child
        clock[0] = 1400.0
        self.assertEqual(p.get()["level"], "max")

    def test_failure_keeps_last_values_and_shows_error(self):
        clock = [1000.0]
        p, _ = self.make([done(json.dumps(Q)), done(json.dumps({"error": "quota unknown"}), code=1),
                          subprocess.TimeoutExpired("x", 40)], clock)
        p.get()
        clock[0] = 1400.0
        s = p.get()
        self.assertEqual(s["five_hour"]["used"], 4200)
        self.assertIn("quota unknown", s["error"])
        clock[0] = 1800.0
        self.assertIn("TimeoutExpired", p.get()["error"])

    def test_no_data_yet(self):
        clock = [1000.0]
        p = Z.Poller("/x", 300, run=lambda *a, **k: done("not json"), clock=lambda: clock[0], spawn=lambda fn: None)
        s = p.get()
        self.assertNotIn("five_hour", s)
        self.assertEqual(s["error"], "first poll pending")


class InjectTest(unittest.TestCase):
    def test_once_and_only_with_anchor(self):
        page = f"<div>a</div>{Z.ANCHOR}<div>codex</div>"
        once = Z.inject(page)
        self.assertLess(once.index("z.ai Subscription Window"), once.index(Z.ANCHOR))
        self.assertEqual(Z.inject(once), once)
        self.assertEqual(Z.inject("<html>other version</html>"), "<html>other version</html>")

    def test_real_dashboard_has_anchor(self):
        try:
            import headroom  # noqa: F401
        except ImportError:
            self.skipTest("headroom is not installed here (CI)")
        page = (Path(headroom.__file__).parent / "dashboard/templates/dashboard.html").read_text()
        self.assertIn(Z.ANCHOR, page)
        self.assertIn("Anthropic Subscription Window", page)


class MiddlewareTest(unittest.TestCase):
    def call(self, mw, path, method="GET"):
        sent = []

        async def send(m):
            sent.append(m)

        async def receive():
            return {"type": "http.request"}
        asyncio.run(mw({"type": "http", "path": path, "method": method}, receive, send))
        return sent

    def app_with(self, body, headers):
        async def app(scope, receive, send):
            await send({"type": "http.response.start", "status": 200, "headers": headers})
            half = len(body) // 2
            await send({"type": "http.response.body", "body": body[:half], "more_body": True})
            await send({"type": "http.response.body", "body": body[half:]})
        return app

    def test_dashboard_gets_panel_and_length(self):
        page = f"<p>x</p>{Z.ANCHOR}".encode()
        regs = []
        mw = Z.ZaiWindowMiddleware(self.app_with(page, [(b"content-type", b"text/html; charset=utf-8"),
                                                        (b"content-length", str(len(page)).encode())]),
                                   poller=None, register=lambda: regs.append(1) or True, allowed="")
        sent = self.call(mw, "/dashboard")
        body = sent[1]["body"]
        self.assertIn(b"z.ai Subscription Window", body)
        self.assertEqual(dict(sent[0]["headers"])[b"content-length"], str(len(body)).encode())
        self.call(mw, "/stats")
        self.assertEqual(regs, [1])  # registered once

    def test_compressed_or_other_paths_untouched(self):
        page = f"<p>x</p>{Z.ANCHOR}".encode()
        gz = Z.ZaiWindowMiddleware(self.app_with(page, [(b"content-type", b"text/html"), (b"content-encoding", b"gzip")]),
                                   poller=None, allowed="")
        self.assertEqual(b"".join(m.get("body", b"") for m in self.call(gz, "/dashboard")[1:]), page)
        other = Z.ZaiWindowMiddleware(self.app_with(page, [(b"content-type", b"text/html")]), poller=None, allowed="")
        self.assertEqual(b"".join(m.get("body", b"") for m in self.call(other, "/stats")[1:]), page)

    def test_route(self):
        mw = Z.ZaiWindowMiddleware(None, poller=None, allowed="http://127.0.0.1:8792")
        sent = self.call(mw, Z.ROUTE_PATH)
        self.assertEqual(json.loads(sent[1]["body"]), {"extension": "zai_window", "allowed_base_urls": "http://127.0.0.1:8792"})

    def test_install_refuses_without_script(self):
        import os
        old = os.environ.pop("HEADROOM_ZAI_QUOTA_SCRIPT", None)
        try:
            with self.assertRaises(RuntimeError):
                Z.install(None, None)
        finally:
            if old is not None:
                os.environ["HEADROOM_ZAI_QUOTA_SCRIPT"] = old


if __name__ == "__main__":
    unittest.main()
