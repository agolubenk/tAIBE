#!/usr/bin/env python3
"""forge identity — боты-роли и сессионные ключи агентских ворот (P1, FORGE-4, срез S1).

Роль (roles.json) задаёт бота, его проекты и действия. Ключ `frg_<id>.<secret>` выдаётся на
сессию, сужается до подмножества прав роли, живёт ограниченное время, ротируется и
отзывается. В базе — только SHA-256 хэш ключа и журнал аудита в той же транзакции;
audit.jsonl — его зеркало (append-only, досинхронизируется при старте и после записи).

Запуск (только loopback; мутации требуют FORGE_IDENTITY_ADMIN_TOKEN):
  FORGE_STATE_DIR=/var/lib/forge FORGE_IDENTITY_ADMIN_TOKEN=... python3 identity.py --roles roles.json --port 8089
Без FORGE_IDENTITY_ADMIN_TOKEN сервер работает только на чтение (/validate, /tokens/{id}, /health).
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import sys
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_COMMON_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from cli import cli_main  # noqa: E402

TOKEN_PREFIX = "frg_"
DEFAULT_TTL = 8 * 3600
MAX_TTL = 24 * 3600
MAX_SESSION = 200
MAX_BODY = 64 * 1024
MIRROR_MAX = 50 * 1024 * 1024
ALLOWED_ROLE_KEYS = {"username", "projects", "actions"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    session TEXT NOT NULL,
    projects TEXT NOT NULL,
    actions TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    rotated_from TEXT,
    rotated_to TEXT,
    idempotency_key TEXT UNIQUE,
    idempotency_request TEXT,
    gitlab_token_id TEXT
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    action TEXT NOT NULL,
    record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_action_seq ON audit(action, seq);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
"""


class IdentityError(Exception):
    def __init__(self, code: int, error: str):
        super().__init__(error)
        self.code = code
        self.error = error


@dataclass(frozen=True)
class Role:
    name: str
    username: str
    projects: tuple[str, ...]
    actions: tuple[str, ...]


def _no_duplicate_keys(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(f"duplicate key in roles file: {key!r}")
        out[key] = value
    return out


def load_roles(path: str) -> dict[str, Role]:
    with open(path, encoding="utf-8") as f:
        data = json.load(f, object_pairs_hook=_no_duplicate_keys)
    raw = data.get("roles") if isinstance(data, dict) else None
    if not isinstance(raw, dict) or not raw:
        raise ValueError("roles file must be an object with a non-empty 'roles' map")
    roles: dict[str, Role] = {}
    for name, spec in raw.items():
        if not isinstance(spec, dict):
            raise ValueError(f"role {name!r} must be an object")
        unknown = set(spec) - ALLOWED_ROLE_KEYS
        if unknown:
            raise ValueError(f"role {name!r}: unknown fields {sorted(unknown)}")
        username = spec.get("username")
        projects = spec.get("projects")
        actions = spec.get("actions")
        if not isinstance(username, str) or not username.strip():
            raise ValueError(f"role {name!r}: username is required")
        if not isinstance(projects, list) or not projects or not all(isinstance(p, str) and "/" in p for p in projects):
            raise ValueError(f"role {name!r}: projects must be a non-empty list of 'group/project'")
        if not isinstance(actions, list) or not actions or not all(isinstance(a, str) and a for a in actions):
            raise ValueError(f"role {name!r}: actions must be a non-empty list of strings")
        roles[str(name)] = Role(str(name), username.strip(), tuple(projects), tuple(actions))
    return roles


def iso(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat(timespec="seconds")


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def new_token() -> tuple[str, str]:
    token_id = secrets.token_hex(8)
    return token_id, f"{TOKEN_PREFIX}{token_id}.{secrets.token_urlsafe(32)}"


def parse_token(token: str) -> str | None:
    if not isinstance(token, str) or not token.startswith(TOKEN_PREFIX):
        return None
    token_id, sep, secret = token[len(TOKEN_PREFIX):].partition(".")
    if not sep or len(token_id) != 16 or len(secret) < 40:
        return None
    if any(c not in "0123456789abcdef" for c in token_id):
        return None
    return token_id


class TokenService:
    """Ядро identity: роли, ключи, аудит. Чистый Python + sqlite, без HTTP."""

    def __init__(self, state_dir: str, roles: dict[str, Role], clock=time.time):
        self.state_dir = state_dir
        self.roles = roles
        self.clock = clock
        os.makedirs(state_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(state_dir, 0o700)
        except OSError:
            pass
        self.db_path = os.path.join(state_dir, "forge.db")
        self.audit_path = os.path.join(state_dir, "audit.jsonl")
        self._lock = threading.RLock()
        self.mirror_max_bytes = MIRROR_MAX
        with contextlib.closing(self._open()) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
            columns = {row["name"] for row in conn.execute("PRAGMA table_info(tokens)")}
            if "gitlab_token_id" not in columns:
                conn.execute("ALTER TABLE tokens ADD COLUMN gitlab_token_id TEXT")
        for path in (self.db_path, self.db_path + "-wal", self.db_path + "-shm"):
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
        self._sync_audit()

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

    @staticmethod
    def _meta(row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "role": row["role"],
            "session": row["session"],
            "projects": json.loads(row["projects"]),
            "actions": json.loads(row["actions"]),
            "issued_at": iso(row["issued_at"]),
            "expires_at": iso(row["expires_at"]),
            "revoked_at": iso(row["revoked_at"]) if row["revoked_at"] else None,
            "rotated_from": row["rotated_from"],
            "rotated_to": row["rotated_to"],
            "gitlab_token_id": row["gitlab_token_id"],
        }

    @staticmethod
    def _scope(role: Role, projects, actions) -> tuple[tuple[str, ...], tuple[str, ...]]:
        if projects is None:
            chosen_projects = role.projects
        else:
            chosen_projects = tuple(projects) if isinstance(projects, list) else ()
            if not chosen_projects or not all(isinstance(p, str) for p in chosen_projects) \
                    or not set(chosen_projects) <= set(role.projects):
                raise IdentityError(400, "invalid projects: must be a non-empty subset of the role projects")
        if actions is None:
            chosen_actions = role.actions
        else:
            chosen_actions = tuple(actions) if isinstance(actions, list) else ()
            if not chosen_actions or not all(isinstance(a, str) for a in chosen_actions) \
                    or not set(chosen_actions) <= set(role.actions):
                raise IdentityError(400, "invalid actions: must be a non-empty subset of the role actions")
        return chosen_projects, chosen_actions

    @staticmethod
    def _ttl(ttl_seconds, default: int = DEFAULT_TTL) -> int:
        if ttl_seconds is None:
            return default
        if isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, int):
            raise IdentityError(400, "ttl_seconds must be an integer")
        if ttl_seconds <= 0 or ttl_seconds > MAX_TTL:
            raise IdentityError(400, f"ttl_seconds must be in 1..{MAX_TTL}")
        return ttl_seconds

    @staticmethod
    def _check_idempotency_key(key) -> str | None:
        if key is None:
            return None
        if not isinstance(key, str) or not key.strip() or len(key) > 200:
            raise IdentityError(400, "idempotency key must be a non-empty string up to 200 chars")
        return key

    def issue(self, role: str, session: str, projects=None, actions=None, ttl_seconds=None,
              idempotency_key=None) -> tuple[str | None, dict]:
        spec = self.roles.get(role) if isinstance(role, str) else None
        if spec is None:
            raise IdentityError(400, "unknown role")
        if not isinstance(session, str) or not session.strip() or len(session) > MAX_SESSION:
            raise IdentityError(400, f"session must be a non-empty string up to {MAX_SESSION} chars")
        chosen_projects, chosen_actions = self._scope(spec, projects, actions)
        ttl = self._ttl(ttl_seconds)
        idem = self._check_idempotency_key(idempotency_key)
        request = json.dumps({"role": role, "session": session, "projects": sorted(chosen_projects),
                              "actions": sorted(chosen_actions), "ttl_seconds": ttl}, sort_keys=True)
        with self._lock:
            with self._write() as conn:
                if idem is not None:
                    row = conn.execute("SELECT * FROM tokens WHERE idempotency_key = ?", (idem,)).fetchone()
                    if row is not None:
                        if row["idempotency_request"] != request:
                            raise IdentityError(409, "idempotency key reused with a different request")
                        return None, self._meta(row)
                token_id, token = new_token()
                now = int(self.clock())
                conn.execute(
                    "INSERT INTO tokens (id, hash, role, session, projects, actions, issued_at, expires_at,"
                    " idempotency_key, idempotency_request) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (token_id, token_hash(token), role, session, json.dumps(list(chosen_projects)),
                     json.dumps(list(chosen_actions)), now, now + ttl, idem, request if idem else None),
                )
                row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
                meta = self._meta(row)
                self._audit(conn, "token.issued", meta)
            self._sync_audit_quietly()
        return token, meta

    def rotate(self, token_id: str, ttl_seconds=None) -> tuple[str, dict]:
        ttl = self._ttl(ttl_seconds) if ttl_seconds is not None else None
        with self._lock:
            with self._write() as conn:
                row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
                if row is None:
                    raise IdentityError(404, "token not found")
                if row["revoked_at"]:
                    raise IdentityError(409, "token revoked")
                now = int(self.clock())
                if row["expires_at"] <= now:
                    raise IdentityError(409, "token expired")
                expires_at = row["expires_at"] if ttl is None else min(row["expires_at"], now + ttl)
                new_id, token = new_token()
                conn.execute(
                    "INSERT INTO tokens (id, hash, role, session, projects, actions, issued_at, expires_at,"
                    " rotated_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (new_id, token_hash(token), row["role"], row["session"], row["projects"], row["actions"],
                     now, expires_at, token_id),
                )
                updated = conn.execute(
                    "UPDATE tokens SET revoked_at = ?, rotated_to = ? WHERE id = ? AND revoked_at IS NULL",
                    (now, new_id, token_id),
                ).rowcount
                if updated != 1:
                    raise IdentityError(409, "token revoked")
                new_row = conn.execute("SELECT * FROM tokens WHERE id = ?", (new_id,)).fetchone()
                meta = self._meta(new_row)
                self._audit(conn, "token.rotated", meta, old_id=token_id)
            self._sync_audit_quietly()
        return token, meta

    def revoke(self, token_id: str) -> dict:
        with self._lock:
            with self._write() as conn:
                row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
                if row is None:
                    raise IdentityError(404, "token not found")
                if row["revoked_at"]:
                    return self._meta(row)
                now = int(self.clock())
                conn.execute("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", (now, token_id))
                row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
                meta = self._meta(row)
                self._audit(conn, "token.revoked", meta)
            self._sync_audit_quietly()
        return meta

    def get(self, token_id: str) -> dict:
        with self._read() as conn:
            row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
        if row is None:
            raise IdentityError(404, "token not found")
        return self._meta(row)

    def set_gitlab_token_id(self, token_id: str, gitlab_token_id: str) -> dict:
        if not isinstance(gitlab_token_id, str) or not gitlab_token_id.strip() or len(gitlab_token_id) > 64:
            raise IdentityError(400, "gitlab_token_id must be a non-empty string up to 64 chars")
        with self._lock:
            with self._write() as conn:
                row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
                if row is None:
                    raise IdentityError(404, "token not found")
                if row["gitlab_token_id"] is not None:
                    raise IdentityError(409, "gitlab token already attached")
                conn.execute("UPDATE tokens SET gitlab_token_id = ? WHERE id = ? AND gitlab_token_id IS NULL",
                             (gitlab_token_id, token_id))
                row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
                return self._meta(row)

    def clear_gitlab_token_id(self, token_id: str, gitlab_token_id: str) -> dict:
        with self._lock:
            with self._write() as conn:
                row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
                if row is None:
                    raise IdentityError(404, "token not found")
                conn.execute("UPDATE tokens SET gitlab_token_id = NULL WHERE id = ? AND gitlab_token_id = ?",
                             (token_id, gitlab_token_id))
                row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
                return self._meta(row)

    def validate(self, token: str, project: str | None = None, action: str | None = None) -> dict:
        token_id = parse_token(token)
        if token_id is None:
            raise IdentityError(401, "invalid token")
        with self._read() as conn:
            row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
        if row is None or not hmac.compare_digest(row["hash"], token_hash(token)):
            raise IdentityError(401, "invalid token")
        if row["revoked_at"]:
            raise IdentityError(401, "token revoked")
        if row["expires_at"] <= int(self.clock()):
            raise IdentityError(401, "token expired")
        meta = self._meta(row)
        if project is not None and project not in meta["projects"]:
            raise IdentityError(403, "project not in token scope")
        if action is not None and action not in meta["actions"]:
            raise IdentityError(403, "action not in token scope")
        return meta

    def count(self) -> int:
        with self._read() as conn:
            return conn.execute("SELECT COUNT(*) FROM tokens").fetchone()[0]

    def audit_count(self) -> int:
        with self._read() as conn:
            return conn.execute("SELECT COUNT(*) FROM audit").fetchone()[0]

    def _audit(self, conn: sqlite3.Connection, action: str, meta: dict, **extra) -> None:
        record = {("token_id" if key == "id" else key): value for key, value in meta.items()}
        record["actor"] = "identity-admin"
        record.update(extra)
        conn.execute("INSERT INTO audit (at, action, record) VALUES (?, ?, ?)",
                     (int(self.clock()), action, json.dumps(record, ensure_ascii=False)))

    def _repair_audit_tail(self) -> None:
        try:
            size = os.path.getsize(self.audit_path)
        except OSError:
            return
        if size == 0:
            return
        with open(self.audit_path, "r+b") as f:
            f.seek(size - 1)
            if f.read(1) == b"\n":
                return
            pos = size
            keep = 0
            while pos > 0:
                step = min(4096, pos)
                pos -= step
                f.seek(pos)
                chunk = f.read(step)
                cut = chunk.rfind(b"\n")
                if cut >= 0:
                    keep = pos + cut + 1
                    break
            f.truncate(keep)

    def _last_seq_in_file(self) -> int:
        try:
            size = os.path.getsize(self.audit_path)
        except OSError:
            return 0
        if size == 0:
            return 0
        data = b""
        with open(self.audit_path, "rb") as f:
            pos = size
            while pos > 0 and data.count(b"\n") < 2 and len(data) < (1 << 20):
                step = min(4096, pos)
                pos -= step
                f.seek(pos)
                data = f.read(step) + data
        for line in reversed(data.decode("utf-8", "replace").split("\n")):
            if line.strip():
                try:
                    return int(json.loads(line).get("seq") or 0)
                except (ValueError, TypeError, AttributeError):
                    return 0
        return 0

    @staticmethod
    def _meta_get(conn: sqlite3.Connection, key: str) -> int:
        row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        try:
            return int(row["value"]) if row else 0
        except (TypeError, ValueError):
            return 0

    @staticmethod
    def _meta_set(conn: sqlite3.Connection, key: str, value: int) -> None:
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", (key, str(value)))

    def _sync_audit(self) -> None:
        with self._lock:
            with self._write() as conn:
                self._repair_audit_tail()
                base = self._meta_get(conn, "mirror_base_seq")
                meta_seq = self._meta_get(conn, "last_exported_seq")
                try:
                    too_big = os.path.getsize(self.audit_path) > self.mirror_max_bytes
                except OSError:
                    too_big = False
                if too_big:
                    base = max(base, self._last_seq_in_file())
                    os.replace(self.audit_path, self.audit_path + ".1")
                    try:
                        os.chmod(self.audit_path + ".1", 0o600)
                    except OSError:
                        pass
                    self._meta_set(conn, "mirror_base_seq", base)
                    self._meta_set(conn, "last_exported_seq", base)
                    meta_seq = base
                file_seq = self._last_seq_in_file()
                if base == 0 and meta_seq == 0 and file_seq > 0:
                    with open(self.audit_path, "w", encoding="utf-8"):
                        pass
                    file_seq = 0
                last = max(base, file_seq) if file_seq > 0 else base
                rows = conn.execute("SELECT seq, at, action, record FROM audit WHERE seq > ? ORDER BY seq",
                                    (last,)).fetchall()
                if rows:
                    with open(self.audit_path, "a", encoding="utf-8") as f:
                        for row in rows:
                            f.write(json.dumps({"seq": row["seq"], "at": iso(row["at"]),
                                                "action": row["action"],
                                                **json.loads(row["record"])}, ensure_ascii=False) + "\n")
                    last = rows[-1]["seq"]
                self._meta_set(conn, "last_exported_seq", last)
            try:
                os.chmod(self.audit_path, 0o600)
            except OSError:
                pass

    def _sync_audit_quietly(self) -> None:
        try:
            self._sync_audit()
        except Exception as e:  # noqa: BLE001 — зеркало best-effort после коммита
            print(f"forge identity: audit mirror sync failed: {e!r}", file=sys.stderr)


def make_handler(service: TokenService, admin_token: str = ""):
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
                raise IdentityError(400, "bad Content-Length")
            if length < 0:
                raise IdentityError(400, "bad Content-Length")
            if length > MAX_BODY:
                raise IdentityError(413, "body too large")
            raw = self.rfile.read(length) if length else b"{}"
            try:
                payload = json.loads(raw.decode("utf-8") or "{}")
            except (UnicodeDecodeError, ValueError):
                raise IdentityError(400, "bad json")
            if not isinstance(payload, dict):
                raise IdentityError(400, "payload must be an object")
            return payload

        def _admin(self) -> None:
            if not admin_token:
                raise IdentityError(401, "mutations need FORGE_IDENTITY_ADMIN_TOKEN")
            got = self.headers.get("Authorization", "")
            prefix = "Bearer "
            if not got.startswith(prefix) or not hmac.compare_digest(
                    got[len(prefix):].encode("utf-8"), admin_token.encode("utf-8")):
                raise IdentityError(401, "admin token required")

        def _parts(self):
            return [p for p in self.path.split("?", 1)[0].split("/") if p]

        def _dispatch(self, fn) -> None:
            try:
                fn()
            except IdentityError as e:
                self._json(e.code, {"ok": False, "error": e.error}, close=e.code == 413)
            except sqlite3.IntegrityError:
                self._json(409, {"ok": False, "error": "conflict"})
            except sqlite3.OperationalError as e:
                print(f"forge identity: database error: {e}", file=sys.stderr)
                self._json(503, {"ok": False, "error": "database busy, retry"})
            except Exception as e:  # noqa: BLE001 — клиент получает JSON, не обрыв
                print(f"forge identity: internal error: {e!r}", file=sys.stderr)
                self._json(500, {"ok": False, "error": "internal error"})

        def _get(self) -> None:
            parts = self._parts()
            if parts == ["health"]:
                self._json(200, {"ok": True, "tokens": service.count(), "audit": service.audit_count()})
            elif len(parts) == 2 and parts[0] == "tokens":
                self._json(200, {"ok": True, "token": service.get(parts[1])})
            else:
                raise IdentityError(404, "not found")

        def _post(self) -> None:
            parts = self._parts()
            routable = (parts == ["validate"] or parts == ["tokens"]
                        or (len(parts) == 3 and parts[0] == "tokens" and parts[2] in ("rotate", "revoke")))
            if not routable:
                raise IdentityError(404, "not found")
            if parts != ["validate"]:
                self._admin()
            payload = self._body()
            if parts == ["validate"]:
                meta = service.validate(payload.get("token", ""), payload.get("project"), payload.get("action"))
                self._json(200, {"ok": True, "token": meta})
            elif parts == ["tokens"]:
                token, meta = service.issue(payload.get("role"), payload.get("session"),
                                            payload.get("projects"), payload.get("actions"),
                                            payload.get("ttl_seconds"),
                                            self.headers.get("Idempotency-Key"))
                self._json(201 if token else 200, {"ok": True, "token": token, "meta": meta})
            elif parts[2] == "rotate":
                token, meta = service.rotate(parts[1], payload.get("ttl_seconds"))
                self._json(201, {"ok": True, "token": token, "meta": meta})
            else:
                self._json(200, {"ok": True, "token": service.revoke(parts[1])})

        def do_GET(self):  # noqa: N802
            self._dispatch(self._get)

        def do_POST(self):  # noqa: N802
            self._dispatch(self._post)

        def _not_allowed(self) -> None:
            self._json(405, {"ok": False, "error": "method not allowed"})

        do_PUT = do_DELETE = do_PATCH = do_OPTIONS = _not_allowed

        def log_message(self, *args):  # тишина в stderr
            pass

    return Handler


class ForgeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16


def make_server(host: str, port: int, service: TokenService, admin_token: str = "") -> ThreadingHTTPServer:
    return ForgeHTTPServer((host, port), make_handler(service, admin_token))


@cli_main("identity")
def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge identity: боты-роли и сессионные ключи")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=int(os.environ.get("FORGE_IDENTITY_PORT", "8089")))
    p.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    p.add_argument("--roles", default=os.environ.get("FORGE_ROLES", "roles.json"))
    args = p.parse_args(argv)
    service = TokenService(args.state, load_roles(args.roles))
    admin_token = os.environ.get("FORGE_IDENTITY_ADMIN_TOKEN", "")
    if not admin_token:
        print("forge identity: FORGE_IDENTITY_ADMIN_TOKEN is unset — read-only mode", file=sys.stderr)
    server = make_server(args.host, args.port, service, admin_token)
    print(f"forge identity: http://{args.host}:{args.port} (state {args.state})", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
