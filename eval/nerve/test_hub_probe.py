# -*- coding: utf-8 -*-
"""IDEA-50: проба initialize хаба MCP в Нерве — раз в 5 мин, 3 сбоя подряд → событие и s-пункт, ожил — сводка.
python3 -I -m unittest discover -s eval/nerve -p 'test_*.py'"""
import copy
import json
import os
import sys
import tempfile
import threading
import unittest
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается

import hub_probe  # noqa: E402
from journal import DIGEST, NERVOUS, read_from  # noqa: E402
from test_nerve import CFG, FakeCtx  # noqa: E402

URL = "http://127.0.0.1:3050/mcp"


class FakeMcp(BaseHTTPRequestHandler):
    calls: list = []
    status = 200
    body: dict | bytes = {"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": "2025-06-18"}}

    def log_message(self, *args):  # noqa: D102 — тишина в выводе теста
        pass

    def _reply(self, data: bytes, extra=None):
        self.send_response(self.status)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data:
            self.wfile.write(data)

    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        type(self).calls.append(("POST", body.decode(), {k.lower(): v for k, v in self.headers.items()}))
        raw = self.body if isinstance(self.body, bytes) else json.dumps(self.body).encode()
        self._reply(raw, {"mcp-session-id": "sess-1"})

    def do_DELETE(self):  # noqa: N802
        type(self).calls.append(("DELETE", "", {k.lower(): v for k, v in self.headers.items()}))
        self._reply(b"")


class InitializeTest(unittest.TestCase):
    def setUp(self):
        FakeMcp.calls, FakeMcp.status = [], 200
        FakeMcp.body = {"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": "2025-06-18"}}
        self.server = HTTPServer(("127.0.0.1", 0), FakeMcp)
        self.addCleanup(self.server.server_close)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/mcp"

    def test_initialize_sends_delete_after_reply(self):
        self.assertEqual(hub_probe.initialize(self.url, timeout=5), (True, ""))
        self.assertEqual([c[0] for c in FakeMcp.calls], ["POST", "DELETE"])
        self.assertEqual(FakeMcp.calls[1][2].get("mcp-session-id"), "sess-1")
        req = json.loads(FakeMcp.calls[0][1])
        self.assertEqual((req["method"], req["params"]["clientInfo"]["name"]), ("initialize", "nerve-hub-probe"))

    def test_http_500_is_failure(self):
        FakeMcp.status = 500
        ok, detail = hub_probe.initialize(self.url, timeout=5)
        self.assertFalse(ok)
        self.assertIn("500", detail)

    def test_jsonrpc_error_is_failure(self):
        FakeMcp.body = {"jsonrpc": "2.0", "id": 1, "error": {"code": -32000, "message": "boom"}}
        ok, detail = hub_probe.initialize(self.url, timeout=5)
        self.assertFalse(ok)
        self.assertIn("boom", detail)

    def test_sse_reply_with_request_id(self):
        FakeMcp.body = ('event: message\ndata: {"jsonrpc": "2.0", "id": 1, "result": {}}\n\n').encode()
        self.assertEqual(hub_probe.initialize(self.url, timeout=5), (True, ""))


class PollTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ctx = FakeCtx(self.tmp.name)
        self.ctx.cfg = copy.deepcopy(CFG)
        self.ctx.cfg["system"]["hub_mcp"] = URL
        self.ctx.cfg["queue"]["owner_items"] = True
        self.ctx.deliver = True

    def run_polls(self, results, minutes=1):
        calls = []
        with mock.patch.object(hub_probe, "initialize", side_effect=lambda _url: (calls.append(1) or results.pop(0))):
            for _ in range(minutes):
                hub_probe.poll(self.ctx)
                self.ctx.now += timedelta(minutes=1)
        return calls

    def test_probe_every_five_minutes(self):
        calls = self.run_polls([(True, "")] * 3, minutes=12)
        self.assertEqual(len(calls), 3, "проба на 0, 5 и 10 минуте, а не на каждом проходе")

    def test_three_failures_give_event_and_one_s_item_then_recovery(self):
        items = []
        with mock.patch("actions.owner_item", side_effect=lambda *a, **k: items.append(a)):
            calls = self.run_polls([(False, "HTTP 500")] * 5, minutes=21)
        self.assertEqual(len(calls), 5)
        recs = read_from(self.ctx.journal.path, 0)[0]
        down = [r for r in recs if r["kind"] == "sys.hub" and r["class"] == NERVOUS]
        self.assertEqual(len(down), 1, "одна тревога на поломку")
        self.assertEqual(sorted(down[0]["to"]), ["coord", "release"])
        self.assertIn("initialize", down[0]["text"])
        self.assertIn("npm run mcp-hub:status", down[0]["text"])
        self.assertEqual(len(items), 1, "s-пункт один на поломку")
        ctx, iid, title = items[0][0], items[0][1], items[0][2]
        self.assertIs(ctx, self.ctx)
        self.assertTrue(iid.startswith("s-mcp-hub-"))
        self.assertIn("initialize", title)

        # Хаб ожил: сводка release и coord, состояние сброшено.
        with mock.patch.object(hub_probe, "initialize", return_value=(True, "")):
            self.ctx.now += timedelta(minutes=4)
            hub_probe.poll(self.ctx)
        recs = read_from(self.ctx.journal.path, 0)[0]
        up = [r for r in recs if r["kind"] == "sys.hub" and r["class"] == DIGEST]
        self.assertEqual(len(up), 1)
        self.assertIn("снова отвечает", up[0]["text"])
        self.assertEqual(self.ctx.state["hub_mcp"], {"at": self.ctx.state["hub_mcp"]["at"], "fails": 0,
                                                     "down_since": "", "alarmed": False})

    def test_two_failures_do_not_alarm(self):
        with mock.patch("actions.owner_item") as owner:
            self.run_polls([(False, "HTTP 500")] * 2, minutes=7)
        owner.assert_not_called()
        self.assertFalse([r for r in read_from(self.ctx.journal.path, 0)[0] if r["class"] == NERVOUS])

    def test_no_item_without_delivery(self):
        self.ctx.deliver = False
        with mock.patch("actions.owner_item") as owner:
            self.run_polls([(False, "HTTP 500")] * 3, minutes=11)
        owner.assert_not_called()


if __name__ == "__main__":
    unittest.main()
