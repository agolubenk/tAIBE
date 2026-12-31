#!/usr/bin/env python3
"""IDEA-50: сторож MCP-хаба :3050 — лимит сессий на клиента и уборка простаивающих сессий.

05.11 скрипт открыл ~700 MCP-сессий к 1mcp за 47 минут и не закрыл ни одной: initialize начал отвечать 500
всем агентам на ~12 ч. 1mcp своего лимита сессий на клиента не знает, а его TTL по умолчанию 24 ч. Сторож
слушает тот порт, куда ходят клиенты, и проксирует запросы к 1mcp на внутренний порт:

  · initialize без mcp-session-id: считает активные сессии по clientInfo.name; сверх лимита — 429, upstream
    не вызывается;
  · DELETE или истёкший простой (idle) — сессия снимается со счёта и закрывается в 1mcp запросом DELETE;
  · 1mcp запускается как дочерний процесс; выход дочернего завершает сторож (жизненный цикл — один pid).

Код: python3 infra/mcp-hub/session_guard.py --port 3050 --upstream-port 3051 -- 1mcp serve ...
Тесты: infra/mcp-hub/test_session_guard.py.
"""
from __future__ import annotations

import argparse
import http.client
import json
import signal
import socketserver
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers",
       "transfer-encoding", "upgrade"}
MAX_BODY = 32 * 1024 * 1024


def log(message: str) -> None:
    print(f"session-guard: {message}", file=sys.stderr, flush=True)


class Guard:
    def __init__(self, max_per_client: int, idle_s: float) -> None:
        self.max_per_client, self.idle_s = max_per_client, idle_s
        self.lock = threading.Lock()
        self.sessions: dict[str, dict] = {}
        self.pending: dict[str, int] = {}

    def admit(self, client: str) -> bool:
        with self.lock:
            active = sum(1 for s in self.sessions.values() if s["client"] == client)
            if active + self.pending.get(client, 0) >= self.max_per_client:
                return False
            self.pending[client] = self.pending.get(client, 0) + 1
            return True

    def release_pending(self, client: str) -> None:
        with self.lock:
            left = self.pending.get(client, 0) - 1
            if left > 0:
                self.pending[client] = left
            else:
                self.pending.pop(client, None)

    def add(self, sid: str, client: str) -> int:
        with self.lock:
            self.sessions[sid] = {"client": client, "last": time.monotonic()}
            return sum(1 for s in self.sessions.values() if s["client"] == client)

    def touch(self, sid: str) -> None:
        with self.lock:
            if sid in self.sessions:
                self.sessions[sid]["last"] = time.monotonic()

    def drop(self, sid: str) -> None:
        with self.lock:
            self.sessions.pop(sid, None)

    def expired(self, now: float) -> list[str]:
        with self.lock:
            return [sid for sid, s in self.sessions.items() if now - s["last"] > self.idle_s]


def close_upstream(host: str, port: int, sid: str) -> None:
    try:
        conn = http.client.HTTPConnection(host, port, timeout=5)
        try:
            conn.request("DELETE", "/mcp", headers={"mcp-session-id": sid})
            conn.getresponse().read()
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 — сессия уже закрыта или хаб перезапущен
        pass


def reap(guard: Guard, host: str, port: int) -> int:
    ids = guard.expired(time.monotonic())
    for sid in ids:
        guard.drop(sid)
        close_upstream(host, port, sid)
    if ids:
        log(f"закрыто простаивающих сессий: {len(ids)}")
    return len(ids)


def reaper(guard: Guard, host: str, port: int, interval: float) -> None:
    while True:
        time.sleep(interval)
        try:
            reap(guard, host, port)
        except Exception as exc:  # noqa: BLE001 — уборка не должна ронять сторож
            log(f"уборка сессий не вышла: {type(exc).__name__}: {exc}")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "mcp-session-guard"

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003 — тишина в лог хаба
        pass

    def _read_body(self) -> bytes:
        te = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in te:
            chunks: list[bytes] = []
            size = 0
            while True:
                line = self.rfile.readline()
                if not line:
                    break
                size = int(line.split(b";", 1)[0].strip() or b"0", 16)
                if size == 0:
                    while True:
                        trailer = self.rfile.readline()
                        if not trailer or trailer in (b"\r\n", b"\n"):
                            break
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.read(2)
            return b"".join(chunks)
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n <= 0 or n > MAX_BODY:
            return b""
        return self.rfile.read(n)

    def _reply_json(self, status: int, payload: dict, extra: dict | None = None) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response_only(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)
        self.close_connection = True
        self.wfile.flush()

    def _handle(self, method: str) -> None:
        guard: Guard = self.server.guard  # type: ignore[attr-defined]
        host: str = self.server.up_host  # type: ignore[attr-defined]
        port: int = self.server.up_port  # type: ignore[attr-defined]
        body = self._read_body()
        client, req_id, initialize = None, None, False
        if method == "POST" and body:
            try:
                doc = json.loads(body)
            except ValueError:
                doc = None
            if isinstance(doc, dict) and doc.get("method") == "initialize":
                initialize = True
                req_id = doc.get("id")
                params = doc.get("params") if isinstance(doc.get("params"), dict) else {}
                info = params.get("clientInfo") if isinstance(params.get("clientInfo"), dict) else {}
                client = str(info.get("name") or "unknown")[:80]
        sid_in = self.headers.get("mcp-session-id")
        reserved = False
        if initialize and client and not sid_in:
            if not guard.admit(client):
                log(f"лимит сессий клиента {client!r}: {guard.max_per_client} — initialize отклонён")
                self._reply_json(429, {"jsonrpc": "2.0", "id": req_id, "error": {
                    "code": -32001, "message": f"слишком много MCP-сессий клиента {client}: лимит "
                                               f"{guard.max_per_client}; закройте сессии запросом DELETE"}},
                                 {"Retry-After": "60"})
                return
            reserved = True
        headers = {k: v for k, v in self.headers.items()
                   if k.lower() not in HOP and k.lower() != "content-length"}
        if body:
            headers["Content-Length"] = str(len(body))
        conn = http.client.HTTPConnection(host, port, timeout=600)
        try:
            conn.putrequest(method, self.path, skip_host=True, skip_accept_encoding=True)
            for key, value in headers.items():
                conn.putheader(key, value)
            conn.endheaders(body if body else None)
            resp = conn.getresponse()
        except Exception as exc:  # noqa: BLE001 — upstream не поднялся или порт закрыт
            if reserved:
                guard.release_pending(client)
            conn.close()
            log(f"{method} {self.path}: upstream недоступен — {type(exc).__name__}: {exc}")
            self._reply_json(502, {"jsonrpc": "2.0", "id": req_id, "error": {
                "code": -32000, "message": f"хаб MCP недоступен: {type(exc).__name__}"}})
            return
        sid_out = resp.getheader("mcp-session-id")
        if reserved:
            guard.release_pending(client)
            if resp.status < 400 and sid_out:
                count = guard.add(sid_out, client)
                log(f"сессия {sid_out} клиента {client} ({count}/{guard.max_per_client})")
        if method == "DELETE" and sid_in:
            guard.drop(sid_in)
        elif sid_in:
            guard.touch(sid_in)
        try:
            self.send_response_only(resp.status, resp.reason)
            for key, value in resp.getheaders():
                if key.lower() in HOP:
                    continue
                self.send_header(key, value)
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            read = getattr(resp, "read1", resp.read)
            while True:
                chunk = read(8192)
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            conn.close()

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def do_PUT(self) -> None:  # noqa: N802
        self._handle("PUT")

    def do_PATCH(self) -> None:  # noqa: N802
        self._handle("PATCH")

    def do_DELETE(self) -> None:  # noqa: N802
        self._handle("DELETE")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._handle("OPTIONS")

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle("HEAD")


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def server_bind(self) -> None:
        # HTTPServer.server_bind зовёт socket.getfqdn(host): на медленном обратном DNS порт не обслуживается
        # всё время резолва (OPS-165). server_name здесь никому не нужен — берём адрес как есть.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name, self.server_port = host, port

    def __init__(self, addr, guard: Guard, up_host: str, up_port: int) -> None:
        super().__init__(addr, Handler)
        self.guard, self.up_host, self.up_port = guard, up_host, up_port


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=3050)
    ap.add_argument("--upstream-host", default="127.0.0.1")
    ap.add_argument("--upstream-port", type=int, default=3051)
    ap.add_argument("--max-per-client", type=int, default=32)
    ap.add_argument("--idle-seconds", type=float, default=1800)
    ap.add_argument("--reap-interval", type=float, default=60)
    ap.add_argument("cmd", nargs=argparse.REMAINDER, help="команда 1mcp после --")
    args = ap.parse_args(argv)
    cmd = [x for x in args.cmd if x != "--"]
    guard = Guard(args.max_per_client, args.idle_seconds)
    server = Server((args.host, args.port), guard, args.upstream_host, args.upstream_port)
    threading.Thread(target=reaper, args=(guard, args.upstream_host, args.upstream_port, args.reap_interval),
                     daemon=True).start()
    proc = None
    if cmd:
        proc = subprocess.Popen(cmd)

    def stop(signum, frame):  # noqa: ARG001
        if proc and proc.poll() is None:
            proc.terminate()
        sys.exit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    log(f"слушаю {args.host}:{args.port} → {args.upstream_host}:{args.upstream_port}, "
        f"лимит {args.max_per_client} сессий на клиента, простой {int(args.idle_seconds)} с")
    if proc:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        rc = proc.wait()
        server.shutdown()
        return rc
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
