#!/usr/bin/env python3
"""forge model — бюджеты моделей перед llm-gateway (P1, FORGE-4, срез S6).

Агентские сессии ходят к моделям через этот прокси (OpenAI-совместимые пути шлюза):
ключ сессии `frg_` (S1) → разбор тела (модель, промпт → только sha256) → бюджет дня на
роль (запросы и токены, S5-стиль в общей sqlite) → аудит `model.call` (S3, fail-closed)
→ проксирование в llm-gateway с его токеном из окружения. Сырой промпт не хранится.

Запуск (loopback):
  FORGE_STATE_DIR=/var/lib/forge FORGE_ROLES=roles.json FORGE_BUDGET_RULES=budget.json \\
  FORGE_GATEWAY_URL=http://127.0.0.1:8789 FORGE_GATEWAY_TOKEN=... \\
  python3 budget.py --port 8091
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib
import json
import math
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BODY = 8 * 1024 * 1024
MAX_RESPONSE = 16 * 1024 * 1024
ALLOWED_PATHS = ("/v1/chat/completions", "/v1/completions")
REQUESTS_RE = re.compile(r"^[0-9]{1,10}$")
DEFAULT_TOKEN_ESTIMATE = 1000
DAY = 86400
RULE_KEYS = {"requests_per_day", "tokens_per_day"}
INT_KEYS = {"requests_per_day"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS model_usage (
    day TEXT NOT NULL,
    role TEXT NOT NULL,
    session TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, role, session)
);
CREATE INDEX IF NOT EXISTS model_usage_role_day ON model_usage(day, role);
"""


def _import_sibling(subdir: str, name: str):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.path.join(root, subdir)
    if path not in sys.path:
        sys.path.insert(0, path)
    return importlib.import_module(name)


class BudgetExceeded(Exception):
    def __init__(self, scope: str, retry_after: int):
        super().__init__(scope)
        self.scope = scope
        self.retry_after = max(1, int(retry_after))
        self.error = f"model budget exceeded: {scope}"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _day(epoch: int) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(epoch))


def _no_duplicate_keys(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(f"duplicate key in budget rules: {key!r}")
        out[key] = value
    return out


def _reject_constant(value):
    raise ValueError(f"non-finite number in budget rules: {value}")


def _check_limits(rules, where: str) -> dict:
    if not isinstance(rules, dict):
        raise ValueError(f"{where}: must be an object")
    unknown = set(rules) - RULE_KEYS
    if unknown:
        raise ValueError(f"{where}: unknown keys {sorted(unknown)}")
    out = {}
    for key, value in rules.items():
        if isinstance(value, bool):
            raise ValueError(f"{where}.{key}: must be a number")
        if key in INT_KEYS:
            if not isinstance(value, int) or value < 1:
                raise ValueError(f"{where}.{key}: must be an integer >= 1")
            out[key] = value
        else:
            if not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
                raise ValueError(f"{where}.{key}: must be a non-negative finite number")
            out[key] = value
    return out


def load_rules(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        data = json.load(f, object_pairs_hook=_no_duplicate_keys, parse_constant=_reject_constant)
    if not isinstance(data, dict):
        raise ValueError("budget rules must be an object")
    unknown = set(data) - {"defaults", "roles"}
    if unknown:
        raise ValueError(f"budget rules: unknown sections {sorted(unknown)}")
    defaults = _check_limits(data.get("defaults", {}), "defaults")
    for key in RULE_KEYS:
        if key not in defaults:
            raise ValueError(f"defaults.{key} is required")
    roles = data.get("roles", {})
    if not isinstance(roles, dict):
        raise ValueError("roles must be an object")
    clean_roles = {}
    for name, rules in roles.items():
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"roles: bad role name {name!r}")
        clean_roles[name] = _check_limits(rules, f"roles.{name}")
    return {"defaults": defaults, "roles": clean_roles}


class BudgetService:
    def __init__(self, state_dir: str, rules: dict, clock=time.time):
        self.state_dir = state_dir
        self.rules = rules
        self.clock = clock
        os.makedirs(state_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(state_dir, 0o700)
        except OSError:
            pass
        self.db_path = os.path.join(state_dir, "forge.db")
        self._lock = threading.RLock()
        with contextlib.closing(self._open()) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
        for path in (self.db_path, self.db_path + "-wal", self.db_path + "-shm"):
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass

    def _open(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=5, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    @contextlib.contextmanager
    def _read(self):
        conn = self._open()
        try:
            yield conn
        finally:
            conn.close()

    @contextlib.contextmanager
    def _write(self):
        conn = self._open()
        try:
            conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
            raise
        finally:
            conn.close()

    def limits(self, role: str) -> dict:
        out = dict(self.rules["defaults"])
        out.update(self.rules["roles"].get(role, {}))
        return out

    def reserve(self, role: str, session: str, reserve_tokens: int = 0, now: int | None = None) -> dict:
        if not isinstance(role, str) or not role:
            raise ValueError("role is required")
        if not isinstance(session, str) or not session.strip() or len(session) > 200:
            raise ValueError("session must be a non-empty string up to 200 chars")
        if isinstance(reserve_tokens, bool) or not isinstance(reserve_tokens, int) or reserve_tokens < 0:
            raise ValueError("reserve_tokens must be a non-negative integer")
        now = int(self.clock()) if now is None else int(now)
        day = _day(now)
        limits = self.limits(role)
        with self._lock, self._write() as conn:
            row = conn.execute(
                "SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(tokens), 0) AS tokens"
                " FROM model_usage WHERE day = ? AND role = ?", (day, role)).fetchone()
            used_requests, used_tokens = int(row["requests"]), int(row["tokens"])
            midnight = (now // DAY + 1) * DAY
            if used_requests >= limits["requests_per_day"]:
                raise BudgetExceeded("requests_per_day", midnight - now)
            if used_tokens + reserve_tokens > limits["tokens_per_day"] \
                    or (reserve_tokens == 0 and used_tokens >= limits["tokens_per_day"]):
                raise BudgetExceeded("tokens_per_day", midnight - now)
            conn.execute(
                "INSERT INTO model_usage (day, role, session, requests, tokens) VALUES (?, ?, ?, 1, ?)"
                " ON CONFLICT(day, role, session) DO UPDATE SET requests = requests + 1,"
                " tokens = tokens + excluded.tokens",
                (day, role, session, reserve_tokens))
            remaining = limits["requests_per_day"] - used_requests - 1
        return {"ok": True, "day": day, "requests": used_requests + 1,
                "remaining_requests": remaining, "tokens": used_tokens + reserve_tokens,
                "reserved_tokens": reserve_tokens}

    def add_tokens(self, role: str, session: str, tokens, day: str | None = None, reserved: int = 0,
                   now: int | None = None) -> dict:
        if isinstance(tokens, bool) or not isinstance(tokens, (int, float)) or not math.isfinite(tokens) \
                or tokens < 0 or int(tokens) != tokens:
            raise ValueError("tokens must be a non-negative integer")
        if isinstance(reserved, bool) or not isinstance(reserved, int) or reserved < 0:
            raise ValueError("reserved must be a non-negative integer")
        day = day if isinstance(day, str) and day else _day(int(self.clock()) if now is None else int(now))
        with self._lock, self._write() as conn:
            conn.execute(
                "INSERT INTO model_usage (day, role, session, requests, tokens) VALUES (?, ?, ?, 0, ?)"
                " ON CONFLICT(day, role, session) DO UPDATE SET tokens = MAX(0, tokens + excluded.tokens)",
                (day, role, session, int(tokens) - reserved))
            row = conn.execute(
                "SELECT COALESCE(SUM(tokens), 0) AS tokens FROM model_usage WHERE day = ? AND role = ?",
                (day, role)).fetchone()
        return {"ok": True, "day": day, "tokens": int(row["tokens"]), "limit": self.limits(role)["tokens_per_day"]}

    def release(self, role: str, session: str, day: str, requests: int = 0, tokens: int = 0) -> None:
        if not isinstance(day, str) or not day:
            raise ValueError("day is required")
        with self._lock, self._write() as conn:
            conn.execute(
                "UPDATE model_usage SET requests = MAX(0, requests - ?), tokens = MAX(0, tokens - ?)"
                " WHERE day = ? AND role = ? AND session = ?",
                (int(requests), int(tokens), day, role, session))

    def usage(self, role: str, now: int | None = None) -> dict:
        now = int(self.clock()) if now is None else int(now)
        day = _day(now)
        with self._read() as conn:
            row = conn.execute(
                "SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(tokens), 0) AS tokens"
                " FROM model_usage WHERE day = ? AND role = ?", (day, role)).fetchone()
        limits = self.limits(role)
        return {"ok": True, "day": day, "role": role, "requests": int(row["requests"]),
                "tokens": int(row["tokens"]), "limits": limits}

    def prune(self, keep_days: int = 7, now: int | None = None) -> dict:
        if not isinstance(keep_days, int) or isinstance(keep_days, bool) or not 1 <= keep_days <= 36500:
            raise ValueError("keep_days must be an integer in 1..36500")
        now = int(self.clock()) if now is None else int(now)
        cutoff = _day(now - keep_days * DAY)
        with self._lock, self._write() as conn:
            n = conn.execute("DELETE FROM model_usage WHERE day <= ?", (cutoff,)).rowcount
        return {"deleted": n}


def prompt_digest(payload: dict) -> str:
    material = {}
    if isinstance(payload.get("messages"), list):
        material["messages"] = payload["messages"]
    if isinstance(payload.get("prompt"), str):
        material["prompt"] = payload["prompt"]
    blob = json.dumps(material, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def estimate_tokens(payload: dict, default: int) -> int:
    for key in ("max_tokens", "max_completion_tokens"):
        value = payload.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value > 0:
            return value
    return default


class ModelProxy:
    def __init__(self, state_dir: str, roles_path: str, rules_path: str, gateway_url: str,
                 gateway_token: str = "", gateway_auth_header: str = "Authorization", clock=time.time,
                 timeout: float = 60, token_estimate: int = DEFAULT_TOKEN_ESTIMATE):
        if isinstance(token_estimate, bool) or not isinstance(token_estimate, int) or token_estimate < 0:
            raise ValueError("token_estimate must be a non-negative integer")
        self.token_estimate = token_estimate
        if not isinstance(gateway_url, str) or not (gateway_url.startswith("http://")
                                                     or gateway_url.startswith("https://")):
            raise ValueError("gateway_url must be http(s)")
        self.identity_mod = _import_sibling("identity", "identity")
        self.audit_mod = _import_sibling("audit", "audit")
        self.roles = self.identity_mod.load_roles(roles_path)
        self.tokens = self.identity_mod.TokenService(state_dir, self.roles, clock=clock)
        self.budget = BudgetService(state_dir, load_rules(rules_path), clock=clock)
        self.audit = self.audit_mod.AuditLog(state_dir, clock=clock)
        self.gateway_url = gateway_url.rstrip("/")
        self.gateway_token = gateway_token
        self.gateway_auth_header = gateway_auth_header
        self.timeout = timeout

    def authenticate(self, headers) -> dict:
        got = headers.get("Authorization", "")
        if not isinstance(got, str) or not got.startswith("Bearer "):
            raise self.identity_mod.IdentityError(401, "bearer token required")
        token = got[len("Bearer "):].strip()
        if not token:
            raise self.identity_mod.IdentityError(401, "bearer token required")
        return self.tokens.validate(token)

    def forward(self, path: str, body: bytes, content_type: str) -> tuple[int, str, bytes]:
        req = urllib.request.Request(self.gateway_url + path, data=body, method="POST")
        req.add_header("Content-Type", content_type)
        if self.gateway_token:
            req.add_header(self.gateway_auth_header, f"Bearer {self.gateway_token}")
        opener = urllib.request.build_opener(_NoRedirect)
        try:
            with opener.open(req, timeout=self.timeout) as resp:
                data = resp.read(MAX_RESPONSE + 1)
                if len(data) > MAX_RESPONSE:
                    return 502, "application/json", b'{"ok":false,"error":"gateway response too large"}'
                return resp.status, resp.headers.get("Content-Type", "application/json"), data
        except urllib.error.HTTPError as e:
            try:
                data = e.read(MAX_RESPONSE + 1)
            except Exception:  # noqa: BLE001
                data = b""
            if len(data) > MAX_RESPONSE:
                return 502, "application/json", b'{"ok":false,"error":"gateway response too large"}'
            return e.code, e.headers.get("Content-Type", "application/json"), data
        except Exception as e:  # noqa: BLE001 — недоступный gateway = 502
            payload = json.dumps({"ok": False, "error": f"gateway unavailable: {type(e).__name__}"}).encode()
            return 502, "application/json", payload


def _int_tokens(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) \
            or value < 0 or float(value) != int(value):
        return None
    return int(value)


def extract_tokens(data: bytes, content_type: str) -> int | None:
    ctype = (content_type or "").lower()
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        print("forge model: gateway response is not utf-8", file=sys.stderr)
        return None
    if "json" in ctype:
        try:
            parsed = json.loads(text)
        except ValueError:
            print("forge model: gateway response is not json", file=sys.stderr)
            return None
        if isinstance(parsed, dict) and isinstance(parsed.get("usage"), dict):
            tokens = _int_tokens(parsed["usage"].get("total_tokens"))
            if tokens is None:
                print("forge model: gateway usage has no integer total_tokens", file=sys.stderr)
            return tokens
        return None
    total = None
    for line in text.split("\n"):
        line = line.strip()
        if not line.startswith("data:"):
            continue
        chunk = line[len("data:"):].strip()
        if not chunk or chunk == "[DONE]":
            continue
        try:
            parsed = json.loads(chunk)
        except ValueError:
            continue
        if isinstance(parsed, dict) and isinstance(parsed.get("usage"), dict):
            tokens = _int_tokens(parsed["usage"].get("total_tokens"))
            if tokens is not None:
                total = tokens if total is None else total + tokens
    if total is None:
        print("forge model: streaming usage not found", file=sys.stderr)
    return total


def make_handler(proxy: ModelProxy):
    identity_error = proxy.identity_mod.IdentityError

    class Handler(BaseHTTPRequestHandler):
        timeout = 60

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

        def _dispatch(self, fn) -> None:
            try:
                fn()
            except identity_error as e:
                self._json(e.code, {"ok": False, "error": e.error}, close=True)
            except BudgetExceeded as e:
                self._json(429, {"ok": False, "error": e.error, "scope": e.scope},
                           {"Retry-After": str(e.retry_after)})
            except sqlite3.OperationalError as e:
                print(f"forge model: database error: {type(e).__name__}", file=sys.stderr)
                self._json(503, {"ok": False, "error": "database busy, retry"}, close=True)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as e:  # noqa: BLE001 — клиент получает JSON, в лог только тип
                print(f"forge model: internal error: {type(e).__name__}", file=sys.stderr)
                self._json(500, {"ok": False, "error": "internal error"}, close=True)

        def _path(self) -> str:
            return self.path.split("?", 1)[0]

        def do_GET(self):  # noqa: N802
            def run():
                if self._path() == "/health":
                    self._json(200, {"ok": True, "gateway_configured": bool(proxy.gateway_url)})
                else:
                    self._json(404, {"ok": False, "error": "not found"}, close=True)

            self._dispatch(run)

        def do_POST(self):  # noqa: N802
            def run():
                path = self._path()
                if path not in ALLOWED_PATHS:
                    self._json(404, {"ok": False, "error": "not found"}, close=True)
                    return
                meta = proxy.authenticate(self.headers)
                if self.headers.get("Transfer-Encoding"):
                    self._json(400, {"ok": False, "error": "chunked body is not supported"}, close=True)
                    return
                lengths = self.headers.get_all("Content-Length") or []
                if len(lengths) != 1:
                    self._json(411 if not lengths else 400,
                               {"ok": False, "error": "exactly one Content-Length is required"}, close=True)
                    return
                if not REQUESTS_RE.match(lengths[0]):
                    self._json(400, {"ok": False, "error": "bad Content-Length"}, close=True)
                    return
                length = int(lengths[0])
                if length > MAX_BODY:
                    self._json(413, {"ok": False, "error": "body too large"}, close=True)
                    return
                raw = self.rfile.read(length) if length else b""
                try:
                    payload = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    self._json(400, {"ok": False, "error": "bad json"}, close=True)
                    return
                if not isinstance(payload, dict) or not isinstance(payload.get("model"), str) \
                        or not payload["model"].strip() or not (isinstance(payload.get("messages"), list)
                                                               or isinstance(payload.get("prompt"), str)):
                    self._json(400, {"ok": False, "error": "model and messages/prompt are required"}, close=True)
                    return
                role = meta["role"]
                session = meta["session"]
                digest = prompt_digest(payload)
                estimate = estimate_tokens(payload, proxy.token_estimate)
                reserved = proxy.budget.reserve(role, session, estimate)
                day = reserved["day"]
                bot_role = proxy.roles.get(role)
                try:
                    proxy.audit.record("model.call", source="model",
                                       bot=bot_role.username if bot_role is not None else None,
                                       model=payload["model"].strip()[:255], session=session,
                                       prompt_hash=digest,
                                       outcome=("chat" if path.endswith("/chat/completions") else "completions"))
                except Exception as e:  # noqa: BLE001 — аудит fail-closed: без записи не зовём модель
                    print(f"forge model: audit failed: {type(e).__name__}", file=sys.stderr)
                    proxy.budget.release(role, session, day, requests=1, tokens=estimate)
                    self._json(503, {"ok": False, "error": "audit unavailable"}, close=True)
                    return
                status, content_type, data = proxy.forward(
                    path, raw, self.headers.get("Content-Type", "application/json"))
                if 200 <= status < 300:
                    tokens = extract_tokens(data, content_type)
                    if tokens is None:
                        proxy.budget.release(role, session, day, tokens=estimate)
                    else:
                        proxy.budget.add_tokens(role, session, tokens, day=day, reserved=estimate)
                else:
                    proxy.budget.release(role, session, day, tokens=estimate)
                self._send(status, data, content_type)

            self._dispatch(run)

        def _not_allowed(self) -> None:
            self._json(405, {"ok": False, "error": "method not allowed"}, close=True)

        do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_HEAD = _not_allowed

        def log_message(self, *args):
            pass

    return Handler


class ModelHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16


def make_server(host: str, port: int, proxy: ModelProxy) -> ThreadingHTTPServer:
    return ModelHTTPServer((host, port), make_handler(proxy))


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge model: бюджеты моделей перед llm-gateway")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=int(os.environ.get("FORGE_MODEL_PORT", "8091")))
    p.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    p.add_argument("--roles", default=os.environ.get("FORGE_ROLES", "roles.json"))
    p.add_argument("--rules", default=os.environ.get("FORGE_BUDGET_RULES", "budget.json"))
    p.add_argument("--gateway", default=os.environ.get("FORGE_GATEWAY_URL", ""))
    p.add_argument("--token-estimate", type=int, default=DEFAULT_TOKEN_ESTIMATE)
    p.add_argument("--prune-days", type=int, help="удалить старые сутки model_usage и выйти")
    p.add_argument("--usage-role", help="показать расход роли за сегодня и выйти")
    args = p.parse_args(argv)
    if args.prune_days is not None or args.usage_role is not None:
        try:
            svc = BudgetService(args.state, load_rules(args.rules))
            if args.prune_days is not None:
                print(json.dumps(svc.prune(args.prune_days)))
            if args.usage_role is not None:
                print(json.dumps(svc.usage(args.usage_role), ensure_ascii=False))
        except (ValueError, OSError, sqlite3.Error) as e:
            print(f"forge model: {e}", file=sys.stderr)
            return 2
        return 0
    if not args.gateway:
        print("forge model: FORGE_GATEWAY_URL is required", file=sys.stderr)
        return 2
    try:
        proxy = ModelProxy(args.state, args.roles, args.rules, args.gateway,
                           os.environ.get("FORGE_GATEWAY_TOKEN", ""),
                           os.environ.get("FORGE_GATEWAY_AUTH_HEADER", "Authorization"),
                           token_estimate=args.token_estimate)
    except (ValueError, OSError) as e:
        print(f"forge model: {e}", file=sys.stderr)
        return 2
    server = make_server(args.host, args.port, proxy)
    print(f"forge model: http://{args.host}:{args.port} -> {args.gateway}", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
