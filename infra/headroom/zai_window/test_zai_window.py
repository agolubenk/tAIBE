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


class ChildTest(unittest.TestCase):
    def test_timeout_kills_the_whole_group(self):
        """Review 16.12: on timeout curl and security die with python, they do not live on for 25 s."""
        import os, tempfile, time  # noqa: E401
        with tempfile.TemporaryDirectory() as d:
            pidfile = Path(d) / "grandchild.pid"
            with self.assertRaises(subprocess.TimeoutExpired):
                Z.run_child(["/bin/sh", "-c", f"sleep 30 & echo $! > {pidfile}; wait"], timeout=1)
            pid = int(pidfile.read_text())
            for _ in range(50):
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                time.sleep(0.05)
            else:
                self.fail(f"grandchild {pid} is alive")

    def test_spawn_failure_does_not_stop_polling(self):
        clock = [1000.0]

        def boom(fn):
            raise RuntimeError("can't start new thread")
        p = Z.Poller("/x", 300, run=lambda *a, **k: done(json.dumps(Q)), clock=lambda: clock[0], spawn=boom)
        self.assertIn("poll not started", p.get()["error"])
        p._spawn = lambda fn: fn()
        clock[0] = 1400.0
        self.assertEqual(p.get()["level"], "pro")


class InjectTest(unittest.TestCase):
    def test_once_and_only_with_anchor(self):
        page = f"<div>a</div>{Z.ANCHOR}<div>codex</div>"
        once = Z.inject(page)
        self.assertLess(once.index("z.ai Subscription Window"), once.index(Z.ANCHOR))
        self.assertEqual(Z.inject(once), once)
        self.assertEqual(Z.inject("<html>other version</html>"), "<html>other version</html>")

    def test_headroom_tracker_skips_placeholder(self):
        """The design rests on a headroom internal: its Anthropic subscription poll skips bearers that start with
        sk-ant-api (subscription/tracker.py notify_active). After a headroom upgrade this test must stay green, else
        the Z.AI placeholder - and with it nothing secret, but OPS-126 shows the class - would be polled."""
        try:
            from headroom.subscription.tracker import SubscriptionTracker
        except ImportError:
            self.skipTest("headroom is not installed here (CI)")
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            t = SubscriptionTracker(enabled=False, persist_path=Path(d) / "s.json")
            t.notify_active("Bearer sk-ant-api-glm-0123456789abcdef", from_local_operator=True)
            self.assertIsNone(t._current_token)
            t.notify_active("Bearer oauth-like-token", from_local_operator=True)
            self.assertEqual(t._current_token, "oauth-like-token")

    def test_real_dashboard_has_anchor(self):
        try:
            import headroom  # noqa: F401
        except ImportError:
            self.skipTest("headroom is not installed here (CI)")
        page = (Path(headroom.__file__).parent / "dashboard/templates/dashboard.html").read_text()
        self.assertIn(Z.ANCHOR, page)
        self.assertIn("Anthropic Subscription Window", page)


class MiddlewareTest(unittest.TestCase):
    def call(self, mw, path, method="GET", headers=(), body=b""):
        sent = []

        async def send(m):
            sent.append(m)

        async def receive():
            return {"type": "http.request", "body": body}
        scope = {"type": "http", "path": path, "method": method, "headers": list(headers), "query_string": b"beta=true"}
        asyncio.run(mw(scope, receive, send))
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

    def test_glm_placeholder_guard(self):
        """Review 16.12, failure lens: placeholder requests other than POST /v1/messages never reach headroom (it would
        send them to api.anthropic.com); /v1/messages needs the glm-proxy header."""
        seen, app_calls = [], []

        def forward(method, url, headers, body):
            seen.append((method, url, dict(headers), body))
            return 200, [("content-type", "application/json"), ("content-length", "99")], b'{"input_tokens": 7}'

        async def app(scope, receive, send):
            app_calls.append(scope["path"])
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"headroom"})
        mw = Z.ZaiWindowMiddleware(app, poller=None, allowed="", forward=forward)
        ph = [(b"authorization", b"Bearer sk-ant-api-glm-0123456789abcdef"), (b"content-type", b"application/json")]
        glm = ph + [(b"x-headroom-base-url", b"http://127.0.0.1:8792"), (b"x-headroom-mode", b"passthrough")]
        sent = self.call(mw, "/v1/messages/count_tokens", "POST", glm, b'{"messages":[]}')
        self.assertEqual((sent[0]["status"], sent[1]["body"]), (200, b'{"input_tokens": 7}'))
        method, url, hdrs, body = seen[0]
        self.assertEqual((method, url, body), ("POST", "http://127.0.0.1:8792/v1/messages/count_tokens?beta=true",
                                               b'{"messages":[]}'))
        self.assertFalse([k for k in hdrs if k.startswith(b"x-headroom-")])
        self.assertEqual(dict(sent[0]["headers"])[b"content-length"], b"19")
        self.assertEqual(app_calls, [])
        self.call(mw, "/v1/messages", "POST", glm)
        self.assertEqual(app_calls, ["/v1/messages"])  # the GLM turn itself goes through headroom (stats)
        sent = self.call(mw, "/v1/messages", "POST", ph)
        self.assertEqual(sent[0]["status"], 400)
        self.assertEqual(app_calls, ["/v1/messages"])
        self.call(mw, "/v1/messages/count_tokens", "POST", [(b"authorization", b"Bearer oauth-token")])
        self.assertEqual(app_calls, ["/v1/messages", "/v1/messages/count_tokens"])  # Claude traffic untouched

    def test_forward_maps_errors(self):
        status, headers, body = Z.forward_sync("GET", "http://127.0.0.1:1/v1/models", [], b"", timeout=2)
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["error"]["type"], "api_error")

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
