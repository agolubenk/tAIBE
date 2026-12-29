#!/usr/bin/env python3
"""forge quota — квоты агентских ворот (P1, FORGE-4, срез S5).

Счётчики в общей sqlite контрольного пункта (`FORGE_STATE_DIR/forge.db`):
- запросы на ключ: скользящее окно минуты и суток (`quota_hits`), превышение —
  `QuotaExceeded(retry_after=...)`;
- параллельные сессии на бота: активные (не истёкшие и не отозванные) ключи роли
  в таблице `tokens` (S1) — новая сессия сверх лимита отклоняется;
- CI-минуты проекта за сутки (`quota_ci`), лимит на проект или общий.

Правила — JSON (`quotas.example.json`): `defaults` и переопределения по `roles` и
`projects`. Модуль зовётся фасадом (S4) в процессе; CLI — для проверки и учёта.
"""
from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import re
import sqlite3
import sys
import threading
import time
from datetime import datetime, timezone

INT_KEYS = {"requests_per_minute", "requests_per_day", "parallel_sessions"}
RULE_KEYS = INT_KEYS | {"ci_minutes_per_day"}
PROJECT_KEYS = {"ci_minutes_per_day"}
ROLE_KEYS = INT_KEYS
PROJECT_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\Z")
DAY = 86400
MINUTE = 60

SCHEMA = """
CREATE TABLE IF NOT EXISTS quota_hits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS quota_hits_key_at ON quota_hits(key, at);
CREATE TABLE IF NOT EXISTS quota_ci (
    project TEXT NOT NULL,
    day TEXT NOT NULL,
    minutes REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (project, day)
);
CREATE TABLE IF NOT EXISTS quota_sessions (
    role TEXT NOT NULL,
    session TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (role, session)
);
"""


class QuotaExceeded(Exception):
    def __init__(self, scope: str, retry_after: int, message: str = ""):
        super().__init__(message or scope)
        self.scope = scope
        self.retry_after = max(1, int(retry_after))
        self.error = message or f"quota exceeded: {scope}"


def _no_duplicate_keys(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(f"duplicate key in quota rules: {key!r}")
        out[key] = value
    return out


def _reject_constant(value):
    raise ValueError(f"non-finite number in quota rules: {value}")


def _check_limits(rules: dict, where: str, allowed: set[str]) -> dict:
    if not isinstance(rules, dict):
        raise ValueError(f"{where}: must be an object")
    unknown = set(rules) - allowed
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
        raise ValueError("quota rules must be an object")
    unknown = set(data) - {"defaults", "roles", "projects"}
    if unknown:
        raise ValueError(f"quota rules: unknown sections {sorted(unknown)}")
    defaults = _check_limits(data.get("defaults", {}), "defaults", RULE_KEYS)
    for key in RULE_KEYS:
        if key not in defaults:
            raise ValueError(f"defaults.{key} is required")
    roles = data.get("roles", {})
    projects = data.get("projects", {})
    if not isinstance(roles, dict) or not isinstance(projects, dict):
        raise ValueError("roles and projects must be objects")
    clean_roles = {}
    for name, rules in roles.items():
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"roles: bad role name {name!r}")
        clean_roles[name] = _check_limits(rules, f"roles.{name}", ROLE_KEYS)
    clean_projects = {}
    for name, rules in projects.items():
        if not isinstance(name, str) or not PROJECT_RE.match(name):
            raise ValueError(f"projects: bad project name {name!r}")
        clean_projects[name] = _check_limits(rules, f"projects.{name}", PROJECT_KEYS)
    return {"defaults": defaults, "roles": clean_roles, "projects": clean_projects}


def _day(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%d")


class QuotaService:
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

    def limits(self, role: str, project: str | None = None) -> dict:
        out = dict(self.rules["defaults"])
        out.update(self.rules["roles"].get(role, {}))
        if project is not None:
            out["ci_minutes_per_day"] = self._ci_limit(project)
        return out

    def _ci_limit(self, project: str) -> float:
        proj_rules = self.rules["projects"].get(project, {})
        return float(proj_rules.get("ci_minutes_per_day", self.rules["defaults"]["ci_minutes_per_day"]))

    def consume_request(self, token_id: str, role: str, now: int | None = None) -> dict:
        if not isinstance(token_id, str) or not token_id.strip() or len(token_id) > 100:
            raise ValueError("token_id must be a non-empty string up to 100 chars")
        if not isinstance(role, str) or not role:
            raise ValueError("role is required")
        now = int(self.clock()) if now is None else int(now)
        limits = self.limits(role)
        per_minute = int(limits["requests_per_minute"])
        per_day = int(limits["requests_per_day"])
        key = f"req:{token_id}"
        with self._lock, self._write() as conn:
            conn.execute("DELETE FROM quota_hits WHERE key = ? AND at <= ?", (key, now - DAY))
            minute_rows = conn.execute("SELECT at FROM quota_hits WHERE key = ? AND at > ? ORDER BY at",
                                       (key, now - MINUTE)).fetchall()
            day_rows = conn.execute("SELECT at FROM quota_hits WHERE key = ? AND at > ? ORDER BY at",
                                    (key, now - DAY)).fetchall()
            if len(day_rows) >= per_day:
                oldest = day_rows[0]["at"] if day_rows else now
                raise QuotaExceeded("requests_per_day", oldest + DAY - now,
                                    "requests_per_day limit exceeded")
            if len(minute_rows) >= per_minute:
                oldest = minute_rows[0]["at"] if minute_rows else now
                raise QuotaExceeded("requests_per_minute", oldest + MINUTE - now,
                                    "requests_per_minute limit exceeded")
            conn.execute("INSERT INTO quota_hits (key, at) VALUES (?, ?)", (key, now))
            used_minute = len(minute_rows) + 1
            used_day = len(day_rows) + 1
        return {"ok": True, "scope": "request", "role": role,
                "remaining_minute": per_minute - used_minute, "remaining_day": per_day - used_day}

    def parallel_sessions(self, role: str, now: int | None = None) -> dict:
        now = int(self.clock()) if now is None else int(now)
        sessions: set[str] = set()
        soonest = None
        with self._read() as conn:
            has_tokens = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tokens'").fetchone()
            if has_tokens:
                rows = conn.execute(
                    "SELECT DISTINCT session, MIN(expires_at) AS expires_at FROM tokens"
                    " WHERE role = ? AND revoked_at IS NULL AND expires_at > ? GROUP BY session",
                    (role, now)).fetchall()
                for row in rows:
                    sessions.add(row["session"])
                    soonest = row["expires_at"] if soonest is None else min(soonest, row["expires_at"])
            has_reservations = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='quota_sessions'").fetchone()
            if has_reservations:
                for row in conn.execute(
                        "SELECT session, expires_at FROM quota_sessions WHERE role = ? AND expires_at > ?",
                        (role, now)):
                    sessions.add(row["session"])
                    soonest = row["expires_at"] if soonest is None else min(soonest, row["expires_at"])
        return {"active": len(sessions), "soonest_expiry": int(soonest) if soonest else None}

    def admit_session(self, role: str, session: str, now: int | None = None) -> dict:
        if not isinstance(role, str) or not role:
            raise ValueError("role is required")
        if not isinstance(session, str) or not session.strip() or len(session) > 200:
            raise ValueError("session must be a non-empty string up to 200 chars")
        now = int(self.clock()) if now is None else int(now)
        limit = int(self.limits(role)["parallel_sessions"])
        reservation_ttl = 120
        with self._lock, self._write() as conn:
            conn.execute("DELETE FROM quota_sessions WHERE expires_at <= ?", (now,))
            has_tokens = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tokens'").fetchone()
            active_sessions: set[str] = set()
            soonest = None
            if has_tokens:
                rows = conn.execute(
                    "SELECT DISTINCT session, MIN(expires_at) AS expires_at FROM tokens"
                    " WHERE role = ? AND revoked_at IS NULL AND expires_at > ? GROUP BY session",
                    (role, now)).fetchall()
                for row in rows:
                    active_sessions.add(row["session"])
                    soonest = row["expires_at"] if soonest is None else min(soonest, row["expires_at"])
            reservations = conn.execute(
                "SELECT session, expires_at FROM quota_sessions WHERE role = ? AND expires_at > ?",
                (role, now)).fetchall()
            for row in reservations:
                active_sessions.add(row["session"])
                soonest = row["expires_at"] if soonest is None else min(soonest, row["expires_at"])
            active = len(active_sessions)
            if session not in active_sessions and active >= limit:
                retry_after = (int(soonest) - now) if soonest else 60
                raise QuotaExceeded("parallel_sessions", retry_after, "parallel_sessions limit exceeded")
            conn.execute("INSERT INTO quota_sessions (role, session, expires_at) VALUES (?, ?, ?)"
                         " ON CONFLICT(role, session) DO UPDATE SET expires_at = excluded.expires_at",
                         (role, session, now + reservation_ttl))
        return {"ok": True, "scope": "parallel_sessions", "role": role, "session": session,
                "active": active if session in active_sessions else active + 1, "limit": limit}

    def ci_status(self, project: str, now: int | None = None) -> dict:
        if not isinstance(project, str) or not PROJECT_RE.match(project):
            raise ValueError("project must be 'group/project'")
        now = int(self.clock()) if now is None else int(now)
        day = _day(now)
        limit = self._ci_limit(project)
        with self._read() as conn:
            row = conn.execute("SELECT minutes FROM quota_ci WHERE project = ? AND day = ?",
                               (project, day)).fetchone()
        used = float(row["minutes"]) if row else 0.0
        return {"ok": True, "project": project, "day": day, "used": used, "limit": limit,
                "remaining": max(0.0, limit - used)}

    def ci_add(self, project: str, minutes, now: int | None = None) -> dict:
        if not isinstance(project, str) or not PROJECT_RE.match(project):
            raise ValueError("project must be 'group/project'")
        if isinstance(minutes, bool) or not isinstance(minutes, (int, float)) \
                or not math.isfinite(minutes) or minutes < 0:
            raise ValueError("minutes must be a non-negative finite number")
        now = int(self.clock()) if now is None else int(now)
        day = _day(now)
        limit = self._ci_limit(project)
        with self._lock, self._write() as conn:
            row = conn.execute("SELECT minutes FROM quota_ci WHERE project = ? AND day = ?",
                               (project, day)).fetchone()
            used = float(row["minutes"]) if row else 0.0
            if used + minutes > limit + 1e-9:
                midnight = (now // DAY + 1) * DAY
                raise QuotaExceeded("ci_minutes_per_day", midnight - now, "ci_minutes_per_day limit exceeded")
            new_used = used + float(minutes)
            conn.execute("INSERT INTO quota_ci (project, day, minutes) VALUES (?, ?, ?)"
                         " ON CONFLICT(project, day) DO UPDATE SET minutes = excluded.minutes",
                         (project, day, new_used))
        return {"ok": True, "project": project, "day": day, "used": new_used, "limit": limit,
                "remaining": max(0.0, limit - new_used)}

    def ci_set(self, project: str, minutes, now: int | None = None) -> dict:
        if not isinstance(project, str) or not PROJECT_RE.match(project):
            raise ValueError("project must be 'group/project'")
        if isinstance(minutes, bool) or not isinstance(minutes, (int, float)) \
                or not math.isfinite(minutes) or minutes < 0:
            raise ValueError("minutes must be a non-negative finite number")
        now = int(self.clock()) if now is None else int(now)
        day = _day(now)
        limit = self._ci_limit(project)
        with self._lock, self._write() as conn:
            conn.execute("INSERT INTO quota_ci (project, day, minutes) VALUES (?, ?, ?)"
                         " ON CONFLICT(project, day) DO UPDATE SET minutes = excluded.minutes",
                         (project, day, float(minutes)))
        return {"ok": True, "project": project, "day": day, "used": float(minutes), "limit": limit,
                "remaining": max(0.0, limit - float(minutes))}

    def prune(self, now: int | None = None, keep_days: int = 7) -> dict:
        if not isinstance(keep_days, int) or isinstance(keep_days, bool) or not 1 <= keep_days <= 36500:
            raise ValueError("keep_days must be an integer in 1..36500")
        now = int(self.clock()) if now is None else int(now)
        cutoff_day = _day(now - keep_days * DAY)
        with self._lock, self._write() as conn:
            hits = conn.execute("DELETE FROM quota_hits WHERE at <= ?", (now - DAY,)).rowcount
            ci = conn.execute("DELETE FROM quota_ci WHERE day <= ?", (cutoff_day,)).rowcount
            sessions = conn.execute("DELETE FROM quota_sessions WHERE expires_at <= ?", (now,)).rowcount
        return {"hits": hits, "ci": ci, "sessions": sessions}


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge quota: квоты агентских ворот")
    p.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    p.add_argument("--rules", default=os.environ.get("FORGE_QUOTA_RULES", "quotas.json"))
    sub = p.add_subparsers(dest="cmd", required=True)

    req = sub.add_parser("check-request")
    req.add_argument("--token-id", required=True)
    req.add_argument("--role", required=True)

    par = sub.add_parser("parallel")
    par.add_argument("--role", required=True)
    par.add_argument("--session")

    ci = sub.add_parser("ci")
    ci.add_argument("--project", required=True)
    ci.add_argument("--add", type=float)

    pr = sub.add_parser("prune")
    pr.add_argument("--keep-days", type=int, default=7)

    args = p.parse_args(argv)
    try:
        svc = QuotaService(args.state, load_rules(args.rules))
        if args.cmd == "check-request":
            print(json.dumps(svc.consume_request(args.token_id, args.role), ensure_ascii=False))
        elif args.cmd == "parallel":
            if args.session is not None:
                print(json.dumps(svc.admit_session(args.role, args.session), ensure_ascii=False))
            else:
                print(json.dumps(svc.parallel_sessions(args.role), ensure_ascii=False))
        elif args.cmd == "ci":
            if args.add is None:
                print(json.dumps(svc.ci_status(args.project), ensure_ascii=False))
            else:
                print(json.dumps(svc.ci_add(args.project, args.add), ensure_ascii=False))
        elif args.cmd == "prune":
            print(json.dumps(svc.prune(keep_days=args.keep_days), ensure_ascii=False))
    except QuotaExceeded as e:
        print(json.dumps({"ok": False, "error": e.error, "scope": e.scope, "retry_after": e.retry_after},
                         ensure_ascii=False))
        return 3
    except (ValueError, TypeError, json.JSONDecodeError, OSError, sqlite3.Error) as e:
        print(f"forge quota: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
