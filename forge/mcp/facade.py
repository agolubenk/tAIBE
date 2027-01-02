#!/usr/bin/env python3
"""forge mcp — гейт агентских ворот перед штатным GitLab MCP (P1, FORGE-4, срез S4).

Конвейер на каждый вызов: ключ сессии (`frg_`, S1) → разбор JSON-RPC (метод/инструмент →
действие, проект из аргументов) → scope (проект/действие) → квота (S5) → аудит `mcp.call`
(S3, fail-closed) → проксирование в штатный MCP-сервер GitLab с сервисным токеном из
окружения. Клиентский `Authorization` вверх не уходит; редиректы не выполняются. Свои
инструменты — только то, чего нет в штатном: `GET /me`.

Запуск (loopback):
  FORGE_STATE_DIR=/var/lib/forge FORGE_ROLES=roles.json FORGE_QUOTA_RULES=quotas.json \\
  FORGE_UPSTREAM_URL=http://127.0.0.1:8095/mcp FORGE_UPSTREAM_TOKEN=... \\
  python3 facade.py --port 8090
"""
from __future__ import annotations

import argparse
import importlib
import json
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BODY = 4 * 1024 * 1024
MAX_RESPONSE = 4 * 1024 * 1024
HEADER_FIELDS = {"X-Forge-Model": "model", "X-Forge-Branch": "branch", "X-Forge-Commit": "commit",
                 "X-Forge-Task": "task"}
SIMPLE_METHODS = {"initialize", "notifications/initialized", "ping", "tools/list", "resources/list",
                  "prompts/list"}
DEFAULT_TOOL_ACTIONS = {
    "get_issue": "api",
    "list_issues": "api",
    "get_merge_request": "api",
    "list_merge_requests": "api",
    "get_pipeline": "read_pipeline",
    "list_pipelines": "read_pipeline",
    "create_branch": "write_repository",
    "create_or_update_file": "write_repository",
    "push_files": "write_repository",
    "create_note": "comment",
    "create_merge_request_note": "comment",
    "create_merge_request": "create_mr",
    "update_merge_request": "create_mr",
}
PROJECT_KEYS = ("project", "project_path", "projectPath", "path_with_namespace")
PROJECT_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\Z")
CONTENT_LENGTH_RE = re.compile(r"^[0-9]{1,10}$")


def _import_sibling(subdir: str, name: str):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.path.join(root, subdir)
    if path not in sys.path:
        sys.path.insert(0, path)
    return importlib.import_module(name)


def load_tool_actions(path: str | None) -> dict:
    actions = dict(DEFAULT_TOOL_ACTIONS)
    if not path:
        return actions
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("tool actions file must be a JSON object tool -> action")
    for tool, action in data.items():
        if not isinstance(tool, str) or not tool or not isinstance(action, str) or not action:
            raise ValueError("tool actions must map non-empty strings to non-empty strings")
        actions[tool] = action
    return actions


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class RequestError(Exception):
    def __init__(self, code: int, error: str):
        super().__init__(error)
        self.code = code
        self.error = error


class Facade:
    def __init__(self, state_dir: str, roles_path: str, rules_path: str, upstream_url: str,
                 upstream_token: str = "", upstream_auth_header: str = "PRIVATE-TOKEN", clock=time.time,
                 timeout: float = 15, tool_actions_path: str | None = None):
        if not isinstance(upstream_url, str) or not (upstream_url.startswith("http://")
                                                     or upstream_url.startswith("https://")):
            raise ValueError("upstream_url must be http(s)")
        self.identity_mod = _import_sibling("identity", "identity")
        self.quota_mod = _import_sibling("quota", "quota")
        self.audit_mod = _import_sibling("audit", "audit")
        self.roles = self.identity_mod.load_roles(roles_path)
        self.tool_actions = load_tool_actions(tool_actions_path)
        self.tokens = self.identity_mod.TokenService(state_dir, self.roles, clock=clock)
        self.quota = self.quota_mod.QuotaService(state_dir, self.quota_mod.load_rules(rules_path), clock=clock)
        self.audit = self.audit_mod.AuditLog(state_dir, clock=clock)
        self.upstream_url = upstream_url
        self.upstream_token = upstream_token
        self.upstream_auth_header = upstream_auth_header
        self.timeout = timeout

    def bearer(self, headers) -> str:
        got = headers.get("Authorization", "")
        if not isinstance(got, str) or not got.startswith("Bearer "):
            raise self.identity_mod.IdentityError(401, "bearer token required")
        token = got[len("Bearer "):].strip()
        if not token:
            raise self.identity_mod.IdentityError(401, "bearer token required")
        return token

    def scope_of(self, payload: dict) -> tuple[str, str | None, str]:
        """(действие, проект, метка вызова) из JSON-RPC тела."""
        if not isinstance(payload, dict):
            raise RequestError(400, "payload must be a JSON object")
        method = payload.get("method")
        if not isinstance(method, str) or not method:
            raise RequestError(400, "jsonrpc method is required")
        if method in SIMPLE_METHODS:
            return "api", None, method
        if method != "tools/call":
            raise RequestError(403, f"method not allowed: {method}")
        params = payload.get("params")
        if not isinstance(params, dict):
            raise RequestError(400, "params must be an object")
        tool = params.get("name")
        if not isinstance(tool, str) or not tool:
            raise RequestError(400, "tool name is required")
        action = self.tool_actions.get(tool)
        if action is None:
            raise RequestError(403, f"tool not allowed: {tool}")
        arguments = params.get("arguments")
        if not isinstance(arguments, dict):
            raise RequestError(400, "arguments must be an object")
        projects = set()
        for key in PROJECT_KEYS:
            value = arguments.get(key)
            if value is None:
                continue
            if not isinstance(value, str) or not PROJECT_RE.match(value.strip()):
                raise RequestError(403, f"project argument {key} must be group/project")
            projects.add(value.strip())
        if not projects:
            raise RequestError(403, "project argument (group/project) is required")
        if len(projects) != 1:
            raise RequestError(403, "ambiguous project arguments")
        project = projects.pop()
        return action, project, f"tools/call:{tool}"

    def audit_record(self, action_name: str, meta: dict, headers, outcome: str, project: str | None = None) -> None:
        role = self.roles.get(meta.get("role"))
        fields = {"session": meta.get("session") or ""}
        if role is not None:
            fields["bot"] = role.username
        if project:
            fields["project"] = project
        for header, field in HEADER_FIELDS.items():
            value = headers.get(header)
            if isinstance(value, str) and value.strip():
                fields[field] = value.strip()[:255]
        self.audit.record(action_name, source="mcp", outcome=outcome[:50], **fields)

    def forward(self, body: bytes, content_type: str, accept: str) -> tuple[int, str, bytes]:
        req = urllib.request.Request(self.upstream_url, data=body, method="POST")
        req.add_header("Content-Type", content_type)
        req.add_header("Accept", accept)
        if self.upstream_token:
            req.add_header(self.upstream_auth_header, self.upstream_token)
        opener = urllib.request.build_opener(_NoRedirect)
        try:
            with opener.open(req, timeout=self.timeout) as resp:
                data = resp.read(MAX_RESPONSE + 1)
                if len(data) > MAX_RESPONSE:
                    return 502, "application/json", json.dumps(
                        {"ok": False, "error": "upstream response too large"}).encode()
                return resp.status, resp.headers.get("Content-Type", "application/json"), data
        except urllib.error.HTTPError as e:
            try:
                data = e.read(MAX_RESPONSE + 1)
            except Exception:  # noqa: BLE001
                data = b""
            if len(data) > MAX_RESPONSE:
                data = json.dumps({"ok": False, "error": "upstream response too large"}).encode()
                return 502, "application/json", data
            return e.code, e.headers.get("Content-Type", "application/json"), data
        except Exception as e:  # noqa: BLE001 — недоступный upstream = 502
            payload = json.dumps({"ok": False, "error": f"upstream unavailable: {type(e).__name__}"}).encode()
            return 502, "application/json", payload


def make_handler(facade: Facade):
    identity_error = facade.identity_mod.IdentityError
    quota_error = facade.quota_mod.QuotaExceeded

    class Handler(BaseHTTPRequestHandler):
        timeout = 15

        def _send(self, code: int, body: bytes, content_type: str = "application/json",
                  extra_headers: dict | None = None, close: bool = False) -> None:
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            for key, value in (extra_headers or {}).items():
                self.send_header(key, value)
            if close:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _json(self, code: int, body: dict, extra_headers: dict | None = None, close: bool = False) -> None:
            self._send(code, json.dumps(body, ensure_ascii=False).encode("utf-8"), "application/json",
                       extra_headers, close)

        def _read_body(self, length: int) -> bytes:
            deadline = time.monotonic() + self.timeout
            chunks = []
            remaining = length
            while remaining > 0:
                left = deadline - time.monotonic()
                if left <= 0:
                    raise RequestError(408, "request body timeout")
                self.connection.settimeout(left)
                try:
                    chunk = self.rfile.read(min(65536, remaining))
                except TimeoutError:
                    raise RequestError(408, "request body timeout")
                if not chunk:
                    raise RequestError(400, "truncated body")
                chunks.append(chunk)
                remaining -= len(chunk)
            self.connection.settimeout(self.timeout)
            return b"".join(chunks)

        def _dispatch(self, fn) -> None:
            try:
                fn()
            except identity_error as e:
                self._json(e.code, {"ok": False, "error": e.error}, close=True)
            except RequestError as e:
                self._json(e.code, {"ok": False, "error": e.error}, close=True)
            except quota_error as e:
                self._json(429, {"ok": False, "error": e.error, "scope": e.scope},
                           {"Retry-After": str(e.retry_after)})
            except sqlite3.OperationalError as e:
                print(f"forge mcp: database error: {e}", file=sys.stderr)
                self._json(503, {"ok": False, "error": "database busy, retry"}, close=True)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as e:  # noqa: BLE001 — клиент получает JSON
                print(f"forge mcp: internal error: {e!r}", file=sys.stderr)
                self._json(500, {"ok": False, "error": "internal error"}, close=True)

        def _path(self) -> str:
            return self.path.split("?", 1)[0]

        def do_GET(self):  # noqa: N802
            def run():
                path = self._path()
                if path == "/health":
                    self._json(200, {"ok": True, "upstream_configured": bool(facade.upstream_url)})
                elif path == "/me":
                    meta = facade.tokens.validate(facade.bearer(self.headers))
                    role = facade.roles.get(meta.get("role"))
                    self._json(200, {"ok": True, "token": meta,
                                     "bot": role.username if role is not None else ""})
                else:
                    self._json(404, {"ok": False, "error": "not found"}, close=True)

            self._dispatch(run)

        def do_POST(self):  # noqa: N802
            def run():
                if self._path() != "/mcp":
                    self._json(404, {"ok": False, "error": "not found"}, close=True)
                    return
                token = facade.bearer(self.headers)
                meta = facade.tokens.validate(token)
                if self.headers.get("Transfer-Encoding"):
                    raise RequestError(400, "chunked body is not supported")
                lengths = self.headers.get_all("Content-Length") or []
                if len(lengths) != 1:
                    raise RequestError(411 if not lengths else 400, "exactly one Content-Length is required")
                if not CONTENT_LENGTH_RE.match(lengths[0]):
                    raise RequestError(400, "bad Content-Length")
                length = int(lengths[0])
                if length > MAX_BODY:
                    raise RequestError(413, "body too large")
                raw = self._read_body(length) if length else b""
                try:
                    payload = json.loads(raw.decode("utf-8") or "{}")
                except (UnicodeDecodeError, ValueError):
                    raise RequestError(400, "bad json")
                try:
                    action, project, label = facade.scope_of(payload)
                    header_project = (self.headers.get("X-Forge-Project") or "").strip() or None
                    header_action = (self.headers.get("X-Forge-Action") or "").strip() or None
                    if header_project and project and header_project != project:
                        raise RequestError(403, "project header does not match request")
                    check_project = project or header_project
                    check_action = action
                    if header_action and header_action != action:
                        raise RequestError(403, "action header does not match request")
                    if check_project is not None:
                        facade.tokens.validate(token, project=check_project, action=check_action)
                    else:
                        facade.tokens.validate(token, action=check_action)
                except (identity_error, RequestError) as e:
                    code = e.code
                    facade.audit_record("mcp.denied", meta, self.headers, f"{code}:{label if 'label' in locals() else 'scope'}",
                                        project=project if 'project' in locals() else None)
                    raise
                facade.quota.consume_request(meta["id"], meta["role"])
                try:
                    facade.audit_record("mcp.call", meta, self.headers, label, project=project)
                except Exception as e:  # noqa: BLE001 — аудит fail-closed: без записи не зовём upstream
                    print(f"forge mcp: audit failed: {type(e).__name__}", file=sys.stderr)
                    self._json(503, {"ok": False, "error": "audit unavailable"}, close=True)
                    return
                status, content_type, data = facade.forward(
                    raw, self.headers.get("Content-Type", "application/json"),
                    self.headers.get("Accept", "application/json"))
                self._send(status, data, content_type)

            self._dispatch(run)

        def _not_allowed(self) -> None:
            self._json(405, {"ok": False, "error": "method not allowed"}, close=True)

        do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_HEAD = _not_allowed

        def log_message(self, *args):
            pass

    return Handler


class FacadeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16


def make_server(host: str, port: int, facade: Facade) -> ThreadingHTTPServer:
    return FacadeHTTPServer((host, port), make_handler(facade))


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge mcp: гейт перед штатным GitLab MCP")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=int(os.environ.get("FORGE_MCP_PORT", "8090")))
    p.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    p.add_argument("--roles", default=os.environ.get("FORGE_ROLES", "roles.json"))
    p.add_argument("--rules", default=os.environ.get("FORGE_QUOTA_RULES", "quotas.json"))
    p.add_argument("--tool-actions", default=os.environ.get("FORGE_TOOL_ACTIONS", ""))
    p.add_argument("--upstream", default=os.environ.get("FORGE_UPSTREAM_URL", ""))
    args = p.parse_args(argv)
    if not args.upstream:
        print("forge mcp: FORGE_UPSTREAM_URL is required", file=sys.stderr)
        return 2
    try:
        facade = Facade(args.state, args.roles, args.rules, args.upstream,
                        os.environ.get("FORGE_UPSTREAM_TOKEN", ""),
                        os.environ.get("FORGE_UPSTREAM_AUTH_HEADER", "PRIVATE-TOKEN"),
                        tool_actions_path=args.tool_actions or None)
    except (ValueError, OSError, sqlite3.Error) as e:
        print(f"forge mcp: {e}", file=sys.stderr)
        return 2
    server = make_server(args.host, args.port, facade)
    print(f"forge mcp: http://{args.host}:{args.port} -> {args.upstream}", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
