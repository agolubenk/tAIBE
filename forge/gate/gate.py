#!/usr/bin/env python3
"""forge gate — приёмник вебхуков GitLab, журнал событий и журнал аудита агентов (P1).

POST /webhook — заголовок X-Gitlab-Token сверяется с FORGE_WEBHOOK_SECRET (если секрет задан), тело JSON
кладётся в журнал событий (JSONL, append-only).
POST /audit   — запись действия агента (bot, session обязательны; model, prompt_hash, branch, task, action —
по желанию) в журнал аудита.
GET /health   — {"ok": true, "events": N, "audits": M, ...}.

Лимит запросов — токен-ведро на вызывающего (Authorization), FORGE_RATE_PER_MIN; 0 — выключен.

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
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

AUDIT_FIELDS = ("bot", "model", "session", "prompt_hash", "branch", "task", "action")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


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
        "at": _now(),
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


def audit_record(payload: dict) -> dict:
    """Запись действия агента; без bot и session не принимается."""
    bot, session = payload.get("bot"), payload.get("session")
    if not isinstance(bot, str) or not bot.strip():
        raise ValueError("bot is required")
    if not isinstance(session, str) or not session.strip():
        raise ValueError("session is required")
    record = {"at": _now()}
    for key in AUDIT_FIELDS:
        value = payload.get(key)
        if value is not None:
            record[key] = str(value)[:200]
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


class RateLimiter:
    """Токен-ведро на вызывающего: per_min запросов в минуту."""

    def __init__(self, per_min: int, clock=time.monotonic):
        self.per_min = per_min
        self.clock = clock
        self.lock = threading.Lock()
        self.buckets: dict[str, tuple[float, float]] = {}

    def allow(self, key: str) -> bool:
        if self.per_min <= 0:
            return True
        now = self.clock()
        with self.lock:
            tokens, last = self.buckets.get(key, (float(self.per_min), now))
            tokens = min(float(self.per_min), tokens + (now - last) * self.per_min / 60.0)
            if tokens < 1.0:
                self.buckets[key] = (tokens, now)
                return False
            self.buckets[key] = (tokens - 1.0, now)
            return True


def make_handler(journal: Journal, secret: str, audit: Journal | None = None, limiter: RateLimiter | None = None):
    class Handler(BaseHTTPRequestHandler):
        def _json(self, code: int, body: dict) -> None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _do_GET(self):  # noqa: N802
            if self.path == "/health":
                self._json(200, {
                    "ok": True,
                    "events": journal.count(),
                    "audits": audit.count() if audit else 0,
                    "journal": journal.path,
                })
            else:
                self._json(404, {"ok": False, "error": "not found"})

        do_GET = _do_GET

        def _authorize(self) -> bool:
            if not secret:
                return True
            got = self.headers.get("X-Gitlab-Token", "")
            if not hmac.compare_digest(got, secret):
                self._json(401, {"ok": False, "error": "bad token"})
                return False
            return True

        def _read_json(self) -> dict | None:
            try:
                length = int(self.headers.get("Content-Length", "0"))
                payload = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                if not isinstance(payload, dict):
                    raise ValueError("payload must be an object")
                return payload
            except ValueError:
                self._json(400, {"ok": False, "error": "bad json"})
                return None

        def do_POST(self):  # noqa: N802
            if self.path not in ("/webhook", "/audit"):
                self._json(404, {"ok": False, "error": "not found"})
                return
            if not self._authorize():
                return
            if limiter is not None:
                caller = self.headers.get("Authorization", "") or self.client_address[0]
                if not limiter.allow(caller):
                    self._json(429, {"ok": False, "error": "rate limit exceeded"})
                    return
            payload = self._read_json()
            if payload is None:
                return
            if self.path == "/webhook":
                record = event_summary(payload)
                total = journal.append(record)
                self._json(202, {"ok": True, "events": total, "event": record})
                return
            if audit is None:
                self._json(503, {"ok": False, "error": "audit journal is not configured"})
                return
            try:
                record = audit_record(payload)
            except ValueError as e:
                self._json(400, {"ok": False, "error": str(e)})
                return
            total = audit.append(record)
            self._json(202, {"ok": True, "audits": total, "record": record})

        def log_message(self, *args):  # тишина в stderr во время тестов и работы
            pass

    return Handler


def make_server(host: str, port: int, journal: Journal, secret: str,
                audit: Journal | None = None, limiter: RateLimiter | None = None) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((host, port), make_handler(journal, secret, audit, limiter))


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge gate: приёмник вебхуков GitLab и журнал аудита")
    p.add_argument("--host", default=os.environ.get("FORGE_GATE_HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("FORGE_GATE_PORT", "8088")))
    p.add_argument("--journal", default=os.environ.get("FORGE_JOURNAL", "events.jsonl"))
    p.add_argument("--audit", default=os.environ.get("FORGE_AUDIT_JOURNAL", ""))
    p.add_argument("--rate-per-min", type=int, default=int(os.environ.get("FORGE_RATE_PER_MIN", "0")))
    args = p.parse_args(argv)
    audit_path = args.audit or os.path.join(os.path.dirname(os.path.abspath(args.journal)), "audit.jsonl")
    limiter = RateLimiter(args.rate_per_min) if args.rate_per_min > 0 else None
    server = make_server(args.host, args.port, Journal(args.journal), os.environ.get("FORGE_WEBHOOK_SECRET", ""),
                         Journal(audit_path), limiter)
    print(f"forge gate: http://{args.host}:{args.port} (journal {args.journal}, audit {audit_path})", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
