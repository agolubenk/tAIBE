# -*- coding: utf-8 -*-
"""Тесты session_guard.py (IDEA-50): лимит сессий на клиента, DELETE, уборка простаивающих сессий.
python3 -I -m unittest discover -s infra/mcp-hub -p 'test_*.py'"""
from __future__ import annotations

import http.client
import importlib.util
import json
import os
import socket
import socketserver
import subprocess
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
GUARD = os.path.join(HERE, "session_guard.py")


class BindWithoutReverseDns(HTTPServer):
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name, self.server_port = host, port


def load_guard_module():
    spec = importlib.util.spec_from_file_location("session_guard", GUARD)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Upstream:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, str]] = []
        self.seq = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status, payload, headers=None):
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):  # noqa: N802
                outer.calls.append(("GET", self.path, ""))
                self._send(200, {"ok": True, "path": self.path})

            def do_POST(self):  # noqa: N802
                body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()
                outer.calls.append(("POST", self.path, body))
                doc = json.loads(body) if body else {}
                if doc.get("method") == "initialize":
                    outer.seq += 1
                    self._send(200, {"jsonrpc": "2.0", "id": doc.get("id"), "result": {"protocolVersion": "x"}},
                               {"mcp-session-id": f"sid-{outer.seq}"})
                else:
                    self._send(200, {"jsonrpc": "2.0", "id": doc.get("id"), "result": {}})

            def do_DELETE(self):  # noqa: N802
                outer.calls.append(("DELETE", self.path, self.headers.get("mcp-session-id", "")))
                self._send(200, {})

        self.server = BindWithoutReverseDns(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


def request(port: int, method: str, path: str, body: dict | None = None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        data = json.dumps(body).encode() if body is not None else None
        hdrs = {"Content-Type": "application/json"} if data else {}
        hdrs.update(headers or {})
        conn.request(method, path, body=data, headers=hdrs)
        resp = conn.getresponse()
        raw = resp.read().decode()
        return resp.status, dict((k.lower(), v) for k, v in resp.getheaders()), raw
    finally:
        conn.close()


def init(client: str, req_id: int = 1):
    return {"jsonrpc": "2.0", "id": req_id, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                       "clientInfo": {"name": client, "version": "1"}}}


class SessionGuardTest(unittest.TestCase):
    max_per_client = 2
    idle = 0.6

    def setUp(self):
        self.up = Upstream()
        self.addCleanup(self.up.stop)
        self.port = free_port()
        self.proc = subprocess.Popen(
            [sys.executable, "-I", GUARD, "--port", str(self.port), "--upstream-port", str(self.up.port),
             "--max-per-client", str(self.max_per_client), "--idle-seconds", str(self.idle),
             "--reap-interval", "0.15"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self._stop)
        deadline = time.time() + 5
        while time.time() < deadline:
            try:
                status, _, _ = request(self.port, "GET", "/health")
                if status == 200:
                    return
            except OSError:
                time.sleep(0.05)
        self._terminate()
        err = self.proc.stderr.read().decode("utf-8", "replace").strip()
        self.fail(f"сторож не поднял порт за 5 с, stderr: {err or '<пусто>'}")

    def _terminate(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()

    def _stop(self):
        self._terminate()
        self.proc.stderr.close()
        self.proc.stdout.close()

    def test_limit_per_client_and_delete_frees_a_slot(self):
        s1, h1, _ = request(self.port, "POST", "/mcp", init("copilot", 1))
        s2, h2, _ = request(self.port, "POST", "/mcp", init("copilot", 2))
        self.assertEqual((s1, s2), (200, 200))
        self.assertEqual((h1.get("mcp-session-id"), h2.get("mcp-session-id")), ("sid-1", "sid-2"))

        s3, _, raw = request(self.port, "POST", "/mcp", init("copilot", 3))
        self.assertEqual(s3, 429, "третья сессия того же клиента сверх лимита")
        self.assertIn("error", json.loads(raw))
        self.assertEqual(sum(1 for m, _, b in self.up.calls if m == "POST" and '"initialize"' in b), 2,
                         "отклонённый initialize не дошёл до хаба")

        s4, _, _ = request(self.port, "POST", "/mcp", init("claude-code", 4))
        self.assertEqual(s4, 200, "другой клиент не упирается в чужой лимит")

        status, _, _ = request(self.port, "DELETE", "/mcp", headers={"mcp-session-id": "sid-1"})
        self.assertEqual(status, 200)
        self.assertIn(("DELETE", "/mcp", "sid-1"), self.up.calls)
        s5, _, _ = request(self.port, "POST", "/mcp", init("copilot", 5))
        self.assertEqual(s5, 200, "DELETE освободил слот клиента")

    def test_idle_session_is_closed_upstream(self):
        status, hdr, _ = request(self.port, "POST", "/mcp", init("copilot", 1))
        self.assertEqual(status, 200)
        sid = hdr["mcp-session-id"]
        deadline = time.time() + 3
        while time.time() < deadline and ("DELETE", "/mcp", sid) not in self.up.calls:
            time.sleep(0.05)
        self.assertIn(("DELETE", "/mcp", sid), self.up.calls, "простаивающая сессия закрыта в хабе")

    def test_proxy_forwards_health(self):
        status, _, raw = request(self.port, "GET", "/health?x=1")
        self.assertEqual((status, json.loads(raw)["ok"]), (200, True))
        self.assertEqual(self.up.calls[-1], ("GET", "/health?x=1", ""))


class SlowReverseDnsTest(unittest.TestCase):
    def test_server_bind_does_not_wait_for_reverse_dns(self):
        guard = load_guard_module()
        asked: list[str] = []
        original = socket.getfqdn

        def slow(host):
            asked.append(host)
            time.sleep(6)
            return original(host)

        server = None
        socket.getfqdn = slow
        try:
            started = time.monotonic()
            server = guard.Server(("127.0.0.1", 0), guard.Guard(2, 1), "127.0.0.1", 1)
            elapsed = time.monotonic() - started
        finally:
            socket.getfqdn = original
            if server is not None:
                server.server_close()
        self.assertEqual(asked, [], "server_bind не должен резолвить обратный DNS")
        self.assertLess(elapsed, 2, f"bind занял {elapsed:.1f} с — ждал обратный DNS")


if __name__ == "__main__":
    unittest.main()
