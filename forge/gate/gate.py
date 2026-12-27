#!/usr/bin/env python3
"""forge gate — приёмник вебхуков GitLab и журнал событий (P1, эскиз).

POST /webhook — заголовок X-Gitlab-Token сверяется с FORGE_WEBHOOK_SECRET (если секрет задан), тело JSON
кладётся в журнал (JSONL, append-only).
GET /health — {"ok": true, "events": N, "journal": "<путь>"}.

Запуск:
  FORGE_WEBHOOK_SECRET=... FORGE_JOURNAL=/var/lib/forge/events.jsonl python3 gate.py --port 8088
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import sys
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def event_summary(payload: dict) -> dict:
    """Короткая запись события: что случилось и где."""
    attrs = payload.get("object_attributes") or {}
    kind = payload.get("object_kind") or payload.get("event_type") or ""
    user = (
        (payload.get("user") or {}).get("username")
        or payload.get("user_username")
        or payload.get("user_name")
        or ""
    )
    record = {
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "kind": kind,
        "action": attrs.get("action") or payload.get("action") or "",
        "project": (payload.get("project") or {}).get("path_with_namespace", ""),
        "iid": attrs.get("iid")
        or (payload.get("issue") or {}).get("iid")
        or (payload.get("merge_request") or {}).get("iid"),
        "user": user,
    }
    if kind == "push":
        record["ref"] = payload.get("ref", "")
        record["after"] = (payload.get("after") or "")[:12]
        record["commits"] = len(payload.get("commits") or [])
    return record


class Journal:
    def __init__(self, path: str):
        self.path = path
        self.lock = threading.Lock()

    def append(self, record: dict) -> int:
        with self.lock:
            with open(self.path, "a", encoding="utf-8") as f:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")
            return self.count()

    def count(self) -> int:
        try:
            with open(self.path, encoding="utf-8") as f:
                return sum(1 for line in f if line.strip())
        except FileNotFoundError:
            return 0


def make_handler(journal: Journal, secret: str):
    class Handler(BaseHTTPRequestHandler):
        def _json(self, code: int, body: dict) -> None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):  # noqa: N802
            if self.path == "/health":
                self._json(200, {"ok": True, "events": journal.count(), "journal": journal.path})
            else:
                self._json(404, {"ok": False, "error": "not found"})

        def do_POST(self):  # noqa: N802
            if self.path != "/webhook":
                self._json(404, {"ok": False, "error": "not found"})
                return
            if secret:
                got = self.headers.get("X-Gitlab-Token", "")
                if not hmac.compare_digest(got, secret):
                    self._json(401, {"ok": False, "error": "bad token"})
                    return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                if not isinstance(payload, dict):
                    raise ValueError("payload must be an object")
            except ValueError:
                self._json(400, {"ok": False, "error": "bad json"})
                return
            record = event_summary(payload)
            total = journal.append(record)
            self._json(202, {"ok": True, "events": total, "event": record})

        def log_message(self, *args):  # тишина в stderr во время тестов и работы
            pass

    return Handler


def make_server(host: str, port: int, journal: Journal, secret: str) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((host, port), make_handler(journal, secret))


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge gate: приёмник вебхуков GitLab")
    p.add_argument("--host", default=os.environ.get("FORGE_GATE_HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("FORGE_GATE_PORT", "8088")))
    p.add_argument("--journal", default=os.environ.get("FORGE_JOURNAL", "events.jsonl"))
    args = p.parse_args(argv)
    server = make_server(args.host, args.port, Journal(args.journal), os.environ.get("FORGE_WEBHOOK_SECRET", ""))
    print(f"forge gate: http://{args.host}:{args.port} (journal {args.journal})", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
