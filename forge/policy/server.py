#!/usr/bin/env python3
"""forge policy HTTP — API политики апрувов, проверок и очереди слияния (P2, FORGE-5).

Чтение открыто на loopback; мутации требуют `Authorization: Bearer <FORGE_POLICY_ADMIN_TOKEN>`
(без переменной сервер только читает). Проверки (check runs) и события MR пишет диспетчер/CI
под тем же админ-токеном.

Запуск:
  FORGE_STATE_DIR=/var/lib/forge FORGE_POLICY_RULES=forge/policy/policy.json \\
  FORGE_POLICY_ADMIN_TOKEN=... python3 forge/policy/server.py --port 8092
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import sqlite3
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import merge_queue
import policy

_COMMON_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from cli import cli_main  # noqa: E402

MAX_BODY = 64 * 1024


def make_handler(svc: policy.PolicyService, admin_token: str = "",
                 adapter=None):
    queue = merge_queue.MergeQueue(svc)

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

        def _body(self) -> dict:
            raw_length = self.headers.get("Content-Length", "0")
            try:
                length = int(raw_length)
            except ValueError:
                raise policy.PolicyError(400, "bad Content-Length")
            if length < 0:
                raise policy.PolicyError(400, "bad Content-Length")
            if length > MAX_BODY:
                raise policy.PolicyError(413, "body too large")
            raw = self.rfile.read(length) if length else b"{}"
            try:
                payload = json.loads(raw.decode("utf-8") or "{}")
            except (UnicodeDecodeError, ValueError):
                raise policy.PolicyError(400, "bad json")
            if not isinstance(payload, dict):
                raise policy.PolicyError(400, "payload must be an object")
            return payload

        def _admin(self) -> None:
            if not admin_token:
                raise policy.PolicyError(401, "mutations need FORGE_POLICY_ADMIN_TOKEN")
            got = self.headers.get("Authorization", "")
            prefix = "Bearer "
            if not got.startswith(prefix) or not hmac.compare_digest(
                    got[len(prefix):].encode("utf-8"), admin_token.encode("utf-8")):
                raise policy.PolicyError(401, "admin token required")

        def _parts(self) -> list[str]:
            return [urllib.parse.unquote(p) for p in self.path.split("?", 1)[0].split("/") if p]

        def _query(self) -> dict[str, str]:
            raw = urllib.parse.urlsplit(self.path).query
            return {k: v[-1] for k, v in urllib.parse.parse_qs(raw, keep_blank_values=True).items()}

        def _int(self, query: dict, key: str) -> int:
            try:
                return policy._validate_iid(int(query.get(key, "")), key)
            except (TypeError, ValueError):
                raise policy.PolicyError(400, f"{key} must be a positive integer")

        def _dispatch(self, fn) -> None:
            try:
                fn()
            except policy.PolicyError as e:
                self._json(e.code, {"ok": False, "error": e.error}, close=e.code == 413)
            except sqlite3.IntegrityError:
                self._json(409, {"ok": False, "error": "conflict"})
            except sqlite3.OperationalError as e:
                print(f"forge policy: database error: {e}", file=sys.stderr)
                self._json(503, {"ok": False, "error": "database busy, retry"})
            except Exception as e:  # noqa: BLE001 — клиент получает JSON, не обрыв
                print(f"forge policy: internal error: {e!r}", file=sys.stderr)
                self._json(500, {"ok": False, "error": "internal error"})

        def _get(self) -> None:
            parts = self._parts()
            q = self._query()
            if parts == ["health"]:
                with svc._read() as conn:
                    checks = conn.execute("SELECT COUNT(*) FROM checks").fetchone()[0]
                    active = conn.execute(
                        "SELECT COUNT(*) FROM merge_queue WHERE state IN ('queued', 'testing')").fetchone()[0]
                    mrs = conn.execute("SELECT COUNT(*) FROM mr_state").fetchone()[0]
                self._json(200, {"ok": True, "mrs": mrs, "checks": checks, "queue_active": active,
                                 "mutations": bool(admin_token)})
            elif parts == ["merge-status"]:
                if not q.get("project") or not q.get("mr"):
                    raise policy.PolicyError(400, "project and mr are required")
                self._json(200, {"ok": True, "status": svc.merge_status(q["project"], self._int(q, "mr"))})
            elif parts == ["checks"]:
                mid = self._int(q, "mr") if q.get("mr") else None
                checks = svc.list_checks(project=q.get("project"), ref=q.get("ref"), mr_iid=mid)
                self._json(200, {"ok": True, "checks": checks})
            elif parts == ["queue"]:
                self._json(200, {"ok": True, "entries": queue.entries(q.get("project") or None)})
            else:
                raise policy.PolicyError(404, "not found")

        def _post(self) -> None:
            parts = self._parts()
            routable = (parts == ["events"] or parts == ["approvals"] or parts == ["approvals", "revoke"]
                        or parts == ["checks"] or parts == ["queue"] or parts == ["queue", "process"]
                        or (len(parts) == 3 and parts[0] == "queue" and parts[2] == "cancel"))
            if not routable:
                raise policy.PolicyError(404, "not found")
            self._admin()
            body = self._body()
            if parts == ["events"]:
                event = body
                if isinstance(body.get("event"), dict):
                    event = {**body["event"], "payload": body.get("payload")}
                self._json(200, {"ok": True, "mr": svc.ingest_event(event)})
            elif parts == ["approvals"]:
                self._json(201, {"ok": True, "approval": svc.record_approval(
                    body.get("project"), body.get("mr_iid"), body.get("reviewer"), body.get("sha"))})
            elif parts == ["approvals", "revoke"]:
                self._json(200, {"ok": True, "approval": svc.revoke_approval(
                    body.get("project"), body.get("mr_iid"), body.get("reviewer"))})
            elif parts == ["checks"]:
                run = svc.create_check(
                    body.get("project"), body.get("ref"), body.get("name"),
                    status=body.get("status", "queued"), conclusion=body.get("conclusion"),
                    summary=body.get("summary", ""), details_url=body.get("details_url", ""),
                    mr_iid=body.get("mr_iid"))
                self._json(201, {"ok": True, "check": run})
            elif parts == ["queue"]:
                entry = queue.enqueue(body.get("project"), body.get("mr_iid"), body.get("actor", ""))
                self._json(201, {"ok": True, "entry": entry})
            elif parts == ["queue", "process"]:
                if adapter is None:
                    raise policy.PolicyError(503, "gitlab adapter is not configured")
                entry = queue.process_next(body.get("project"), adapter, body.get("actor", "queue"))
                self._json(200, {"ok": True, "entry": entry})
            else:
                try:
                    queue_id = int(parts[1])
                except ValueError:
                    raise policy.PolicyError(400, "queue id must be an integer")
                self._json(200, {"ok": True, "entry": queue.cancel(
                    body.get("project"), queue_id, body.get("actor", "operator"))})

        def _patch(self) -> None:
            parts = self._parts()
            if len(parts) != 2 or parts[0] != "checks":
                raise policy.PolicyError(404, "not found")
            self._admin()
            body = self._body()
            run = svc.update_check(parts[1], status=body.get("status"), conclusion=body.get("conclusion"),
                                   summary=body.get("summary"), details_url=body.get("details_url"))
            self._json(200, {"ok": True, "check": run})

        def do_GET(self):  # noqa: N802
            self._dispatch(self._get)

        def do_POST(self):  # noqa: N802
            self._dispatch(self._post)

        def do_PATCH(self):  # noqa: N802
            self._dispatch(self._patch)

        def _not_allowed(self) -> None:
            self._json(405, {"ok": False, "error": "method not allowed"})

        do_PUT = do_DELETE = do_OPTIONS = _not_allowed

        def log_message(self, *args):  # тишина в stderr
            pass

    return Handler


class ForgePolicyHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16


def make_server(host: str, port: int, svc: policy.PolicyService, admin_token: str = "",
                adapter=None) -> ThreadingHTTPServer:
    return ForgePolicyHTTPServer((host, port), make_handler(svc, admin_token, adapter))


def build_adapter() -> merge_queue.GitLabAdapter | None:
    url = os.environ.get("FORGE_GITLAB_URL", "")
    token = os.environ.get("FORGE_GITLAB_TOKEN", "")
    if not url or not token:
        return None
    return merge_queue.GitLabAdapter(url, token)


@cli_main("policy")
def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge policy: апрувы, проверки, очередь слияния")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=int(os.environ.get("FORGE_POLICY_PORT", "8092")))
    p.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    p.add_argument("--config", default=os.environ.get("FORGE_POLICY_RULES", "policy.json"))
    args = p.parse_args(argv)
    svc = policy.PolicyService(args.state, policy.load_rules(args.config))
    adapter = build_adapter()
    admin_token = os.environ.get("FORGE_POLICY_ADMIN_TOKEN", "")
    if not admin_token:
        print("forge policy: FORGE_POLICY_ADMIN_TOKEN is unset — read-only mode", file=sys.stderr)
    server = make_server(args.host, args.port, svc, admin_token, adapter)
    print(f"forge policy: http://{args.host}:{args.port} (state {args.state})", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
