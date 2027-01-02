#!/usr/bin/env python3
"""forge gate — приёмник вебхуков GitLab (P1; вход вебхук-шины и журнал событий).

POST /webhook — заголовок X-Gitlab-Token сверяется с FORGE_WEBHOOK_SECRET (без секрета сервер
отказывает: fail-closed), тело JSON кладётся в журнал (JSONL, append-only) и, если задана шина
(FORGE_BUS_SUBSCRIBERS), публикуется в `forge/bus` (дедуп по X-Gitlab-Event-UUID, доставки
подписчикам).
GET /health — {"ok": true, "events": N, "journal": "<путь>", "bus": {...}?}.

Запуск:
  FORGE_WEBHOOK_SECRET=... FORGE_JOURNAL=/var/lib/forge/events.jsonl \\
  FORGE_STATE_DIR=/var/lib/forge FORGE_BUS_SUBSCRIBERS=subscribers.json python3 gate.py --port 8088
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import sqlite3
import sys
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_COMMON_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from cli import cli_main  # noqa: E402

MAX_BODY = 1024 * 1024
KINDS = {"issue", "merge_request", "pipeline", "note", "comment", "push"}
EVENT_KIND_MAP = {"issue": "issue", "merge_request": "merge_request", "pipeline": "pipeline",
                  "note": "comment", "comment": "comment", "push": "push"}


def _as_dict(value) -> dict:
    return value if isinstance(value, dict) else {}


def validate_webhook(payload) -> None:
    if not isinstance(payload, dict):
        raise ValueError("payload must be an object")
    raw_kind = payload.get("object_kind") or payload.get("event_type") or ""
    if not isinstance(raw_kind, str) or raw_kind not in KINDS:
        raise ValueError("unsupported event kind")
    project = _as_dict(payload.get("project")).get("path_with_namespace")
    if not isinstance(project, str) or not project.strip():
        raise ValueError("payload has no project.path_with_namespace")


def event_summary(payload: dict) -> dict:
    """Короткая запись события: что случилось и где."""
    attrs = _as_dict(payload.get("object_attributes"))
    iid = attrs.get("iid")
    if iid is None:
        iid = _as_dict(payload.get("issue")).get("iid") or _as_dict(payload.get("merge_request")).get("iid")
    kind = payload.get("object_kind") or payload.get("event_type") or ""
    return {
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "kind": EVENT_KIND_MAP.get(kind, kind) if isinstance(kind, str) else "",
        "action": attrs.get("action") or attrs.get("status") or payload.get("action") or "",
        "project": _as_dict(payload.get("project")).get("path_with_namespace", ""),
        "iid": iid,
        "user": _as_dict(payload.get("user")).get("username", "") or payload.get("user_username") or "",
    }


class Journal:
    def __init__(self, path: str):
        self.path = path
        self.lock = threading.Lock()
        self._count = self._scan()
        self._touch()

    def _scan(self) -> int:
        try:
            with open(self.path, encoding="utf-8") as f:
                return sum(1 for line in f if line.strip())
        except FileNotFoundError:
            return 0

    def _touch(self) -> None:
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        os.close(fd)
        try:
            os.chmod(self.path, 0o600)
        except OSError:
            pass

    def append(self, record: dict) -> int:
        with self.lock:
            fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a", encoding="utf-8") as f:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")
            self._count += 1
            return self._count

    def count(self) -> int:
        return self._count


def make_handler(journal: Journal, secret: str, bus=None):
    class Handler(BaseHTTPRequestHandler):
        timeout = 10

        def _json(self, code: int, body: dict, close: bool = False) -> None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            if close:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):  # noqa: N802
            if self.path == "/health":
                body = {"ok": True, "events": journal.count(), "journal": journal.path,
                        "webhook_secret": bool(secret)}
                if bus is not None:
                    body["bus"] = bus.stats()
                self._json(200, body)
            else:
                self._json(404, {"ok": False, "error": "not found"}, close=True)

        def do_POST(self):  # noqa: N802
            if self.path != "/webhook":
                self._json(404, {"ok": False, "error": "not found"}, close=True)
                return
            if not secret:
                self._json(503, {"ok": False, "error": "webhook secret is not configured"}, close=True)
                return
            got = self.headers.get("X-Gitlab-Token", "")
            if not hmac.compare_digest(got.encode("utf-8"), secret.encode("utf-8")):
                self._json(401, {"ok": False, "error": "bad token"}, close=True)
                return
            try:
                raw_length = self.headers.get("Content-Length")
                if raw_length is None:
                    self._json(411, {"ok": False, "error": "Content-Length required"}, close=True)
                    return
                length = int(raw_length)
                if length < 0:
                    raise ValueError("negative length")
                if length > MAX_BODY:
                    raise OverflowError
                payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                validate_webhook(payload)
            except OverflowError:
                self._json(413, {"ok": False, "error": "body too large"}, close=True)
                return
            except (ValueError, UnicodeDecodeError):
                self._json(400, {"ok": False, "error": "bad json or unsupported event"}, close=True)
                return
            try:
                bus_info = None
                if bus is not None:
                    published = bus.publish(payload, self.headers.get("X-Gitlab-Event-UUID") or None)
                    bus_info = {"event_id": published["event"]["id"], "duplicate": published["duplicate"],
                                "deliveries": published["deliveries"]}
                record = event_summary(payload)
                total = journal.append(record)
            except ValueError as e:
                self._json(400, {"ok": False, "error": str(e)}, close=True)
                return
            except sqlite3.Error as e:
                print(f"forge gate: database error: {e}", file=sys.stderr)
                self._json(503, {"ok": False, "error": "database busy, retry"}, close=True)
                return
            except Exception as e:  # noqa: BLE001 — клиент получает JSON, не обрыв
                print(f"forge gate: internal error: {e!r}", file=sys.stderr)
                self._json(500, {"ok": False, "error": "internal error"}, close=True)
                return
            body = {"ok": True, "events": total, "event": record}
            if bus_info is not None:
                body["bus"] = bus_info
            self._json(202, body)

        def log_message(self, *args):  # тишина в stderr во время тестов и работы
            pass

    return Handler


class GateHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16


def make_server(host: str, port: int, journal: Journal, secret: str, bus=None) -> ThreadingHTTPServer:
    return GateHTTPServer((host, port), make_handler(journal, secret, bus))


@cli_main("gate")
def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge gate: приёмник вебхуков GitLab")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=int(os.environ.get("FORGE_GATE_PORT", "8088")))
    p.add_argument("--journal", default=os.environ.get("FORGE_JOURNAL", "events.jsonl"))
    args = p.parse_args(argv)
    secret = os.environ.get("FORGE_WEBHOOK_SECRET", "")
    if not secret:
        print("forge gate: FORGE_WEBHOOK_SECRET is required (fail-closed)", file=sys.stderr)
        return 2
    bus = None
    subscribers = os.environ.get("FORGE_BUS_SUBSCRIBERS", "")
    if subscribers:
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bus"))
        import bus as bus_mod  # noqa: PLC0415
        bus = bus_mod.Bus(os.environ.get("FORGE_STATE_DIR", "state"),
                          bus_mod.load_subscribers(subscribers))
    server = make_server(args.host, args.port, Journal(args.journal), secret, bus)
    print(f"forge gate: http://{args.host}:{args.port} (journal {args.journal})", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
