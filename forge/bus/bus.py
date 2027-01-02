#!/usr/bin/env python3
"""forge bus — вебхук-шина GitLab (P1, FORGE-4, срез S2).

Нормализует вебхуки GitLab (issue, merge_request, pipeline, note/comment, push) в события,
дедуплицирует по delivery-id, раскладывает доставки подписчикам по `subscribers.json`
(вид и проект) и доставляет HTTP-подписчикам: подпись HMAC-SHA256, ретраи с backoff,
DLQ после N попыток. Состояние — в общей sqlite контрольного пункта
(`FORGE_STATE_DIR/forge.db`, таблицы `bus_events`, `bus_deliveries`); событие пишется в
журнал аудита (`event.received`).

CLI:
  python3 bus.py --state DIR --subscribers subscribers.json run [--interval 5] [--once]
  python3 bus.py --state DIR --subscribers subscribers.json stats
  python3 bus.py --state DIR --subscribers subscribers.json retry-dead
  python3 bus.py --state DIR --subscribers subscribers.json events [--limit 50]
  python3 bus.py --state DIR --subscribers subscribers.json publish '<json>'   # или - из stdin
"""
from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import hashlib
import hmac
import http.client
import json
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone

KIND_MAP = {
    "issue": "issue",
    "merge_request": "merge_request",
    "pipeline": "pipeline",
    "note": "comment",
    "comment": "comment",
    "push": "push",
}
NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
MAX_RESPONSE = 4096

SCHEMA = """
CREATE TABLE IF NOT EXISTS bus_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_id TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    action TEXT NOT NULL,
    project TEXT NOT NULL,
    iid INTEGER,
    user TEXT,
    payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bus_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL,
    subscriber TEXT NOT NULL,
    url TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error TEXT,
    delivered_at INTEGER,
    claimed_at INTEGER,
    UNIQUE(event_id, subscriber)
);
CREATE INDEX IF NOT EXISTS bus_deliveries_due ON bus_deliveries(status, next_attempt_at);
"""


def iso(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat(timespec="seconds")


@dataclass(frozen=True)
class Subscriber:
    name: str
    url: str
    kinds: tuple[str, ...]
    project: str
    secret: str = field(default="", repr=False)
    auth: str = field(default="", repr=False)


def load_subscribers(path: str, env=None) -> list[Subscriber]:
    env = os.environ if env is None else env
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    raw = data.get("subscribers") if isinstance(data, dict) else None
    if not isinstance(raw, list) or not raw:
        raise ValueError("subscribers file must hold a non-empty 'subscribers' list")
    subs: list[Subscriber] = []
    seen = set()
    for spec in raw:
        if not isinstance(spec, dict):
            raise ValueError("subscriber must be an object")
        name = spec.get("name")
        url = spec.get("url")
        kinds = spec.get("kinds")
        project = spec.get("project", "*")
        secret_env = spec.get("secret_env")
        if not isinstance(name, str) or not NAME_RE.match(name):
            raise ValueError(f"bad subscriber name: {name!r}")
        if name in seen:
            raise ValueError(f"duplicate subscriber: {name!r}")
        seen.add(name)
        if not isinstance(url, str) or not (url.startswith("http://") or url.startswith("https://")):
            raise ValueError(f"subscriber {name!r}: url must be http(s)")
        if not isinstance(kinds, list) or not kinds or not all(k in KIND_MAP.values() for k in kinds):
            raise ValueError(f"subscriber {name!r}: kinds must be a non-empty subset of {sorted(set(KIND_MAP.values()))}")
        if not isinstance(project, str) or not project.strip():
            raise ValueError(f"subscriber {name!r}: project must be a string or '*'")
        secret = ""
        if secret_env is not None:
            if not isinstance(secret_env, str) or not secret_env:
                raise ValueError(f"subscriber {name!r}: secret_env must be an env var name")
            secret = env.get(secret_env, "")
            if not secret:
                raise ValueError(f"subscriber {name!r}: env {secret_env} is not set")
        auth_env = spec.get("auth_env")
        auth = ""
        if auth_env is not None:
            if not isinstance(auth_env, str) or not auth_env:
                raise ValueError(f"subscriber {name!r}: auth_env must be an env var name")
            auth = env.get(auth_env, "")
            if not auth:
                raise ValueError(f"subscriber {name!r}: env {auth_env} is not set")
        subs.append(Subscriber(name, url, tuple(kinds), project.strip(), secret, auth))
    return subs


def normalize_event(payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ValueError("payload must be an object")
    raw_kind = payload.get("object_kind") or payload.get("event_type") or ""
    if not isinstance(raw_kind, str):
        raise ValueError("unsupported event kind")
    kind = KIND_MAP.get(raw_kind)
    if kind is None:
        raise ValueError(f"unsupported event kind: {raw_kind!r}")
    attrs = payload.get("object_attributes") if isinstance(payload.get("object_attributes"), dict) else {}
    project = (payload.get("project") or {}).get("path_with_namespace") if isinstance(payload.get("project"), dict) else ""
    if not isinstance(project, str) or not project.strip() or len(project) > 255:
        raise ValueError("payload has no valid project.path_with_namespace")
    action = attrs.get("action") or attrs.get("status") or payload.get("action") or ""
    if not isinstance(action, str):
        action = str(action)
    iid = attrs.get("iid")
    if iid is None:
        for key in ("issue", "merge_request"):
            nested = payload.get(key)
            if isinstance(nested, dict) and nested.get("iid") is not None:
                iid = nested.get("iid")
                break
    if isinstance(iid, bool) or not isinstance(iid, int):
        try:
            iid = int(iid) if iid is not None else None
        except (TypeError, ValueError):
            iid = None
    user = payload.get("user_username") or ""
    if not user and isinstance(payload.get("user"), dict):
        user = payload["user"].get("username") or ""
    return {"kind": kind, "action": action[:100], "project": project.strip(),
            "iid": iid, "user": str(user)[:100] if isinstance(user, str) else ""}


def delivery_digest(payload: dict) -> str:
    blob = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()


def _load_audit_module():
    try:
        import audit as audit_mod  # noqa: PLC0415
        return audit_mod
    except ImportError:
        path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "audit")
        if path not in sys.path:
            sys.path.insert(0, path)
        import audit as audit_mod  # noqa: PLC0415
        return audit_mod


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Bus:
    def __init__(self, state_dir: str, subscribers: list[Subscriber], clock=time.time,
                 max_attempts: int = 5, retry_base: int = 30, max_retry_delay: int = 3600,
                 timeout: float = 5, audit: bool = True, workers: int = 4, stale_lease: int = 300):
        if not isinstance(max_attempts, int) or max_attempts < 1:
            raise ValueError("max_attempts must be a positive integer")
        if not isinstance(workers, int) or not 1 <= workers <= 16:
            raise ValueError("workers must be an integer in 1..16")
        self.state_dir = state_dir
        self.subscribers = list(subscribers)
        self.clock = clock
        self.max_attempts = max_attempts
        self.retry_base = retry_base
        self.max_retry_delay = max_retry_delay
        self.timeout = timeout
        self.audit_enabled = audit
        self.workers = workers
        self.stale_lease = stale_lease
        os.makedirs(state_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(state_dir, 0o700)
        except OSError:
            pass
        self.db_path = os.path.join(state_dir, "forge.db")
        self._lock = threading.RLock()
        self._deliver_lock = threading.Lock()
        self._audit = None
        with contextlib.closing(self._open()) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
            cols = {row["name"] for row in conn.execute("PRAGMA table_info(bus_deliveries)")}
            if "claimed_at" not in cols:
                conn.execute("ALTER TABLE bus_deliveries ADD COLUMN claimed_at INTEGER")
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

    @staticmethod
    def _event(row: sqlite3.Row) -> dict:
        return {"id": row["id"], "delivery_id": row["delivery_id"], "at": iso(row["at"]),
                "kind": row["kind"], "action": row["action"], "project": row["project"],
                "iid": row["iid"], "user": row["user"]}

    def _match(self, event: dict) -> list[Subscriber]:
        return [s for s in self.subscribers
                if event["kind"] in s.kinds and (s.project == "*" or s.project == event["project"])]

    def publish(self, payload: dict, delivery_id: str | None = None) -> dict:
        event = normalize_event(payload)
        if delivery_id is None:
            delivery_id = delivery_digest(payload)
        if not isinstance(delivery_id, str) or not delivery_id.strip() or len(delivery_id) > 200:
            raise ValueError("delivery_id must be a non-empty string up to 200 chars")
        now = int(self.clock())
        with self._lock:
            with self._write() as conn:
                existing = conn.execute("SELECT * FROM bus_events WHERE delivery_id = ?",
                                        (delivery_id,)).fetchone()
                if existing is not None:
                    return {"event": self._event(existing), "duplicate": True, "deliveries": 0}
                cur = conn.execute(
                    "INSERT INTO bus_events (delivery_id, at, kind, action, project, iid, user, payload)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (delivery_id, now, event["kind"], event["action"], event["project"], event["iid"],
                     event["user"], json.dumps(payload, ensure_ascii=False)),
                )
                event_id = cur.lastrowid
                subs = self._match(event)
                for sub in subs:
                    conn.execute(
                        "INSERT INTO bus_deliveries (event_id, subscriber, url, status, next_attempt_at)"
                        " VALUES (?, ?, ?, 'pending', ?)",
                        (event_id, sub.name, sub.url, now),
                    )
                row = conn.execute("SELECT * FROM bus_events WHERE id = ?", (event_id,)).fetchone()
            result = {"event": self._event(row), "duplicate": False, "deliveries": len(subs)}
            self._audit_event(result["event"], len(subs))
            return result

    def _audit_event(self, event: dict, deliveries: int) -> None:
        if not self.audit_enabled:
            return
        try:
            if self._audit is None:
                self._audit = _load_audit_module().AuditLog(self.state_dir, clock=self.clock)
            task = f"{event['project']}#{event['iid']}" if event.get("iid") is not None else event["project"]
            self._audit.record("event.received", source="bus", task=task[:255],
                               actor=event.get("user") or None,
                               outcome=f"{event['kind']}:{event['action'] or 'event'}"[:50])
        except Exception as e:  # noqa: BLE001 — аудит не отменяет событие
            print(f"forge bus: audit failed: {e!r}", file=sys.stderr)

    def run_due(self, now: int | None = None, limit: int = 100) -> dict:
        now = int(self.clock()) if now is None else int(now)
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 1000:
            raise ValueError("limit must be an integer in 1..1000")
        result = {"delivered": 0, "retried": 0, "dead": 0}
        with self._deliver_lock:
            with self._lock, self._write() as conn:
                conn.execute(
                    "UPDATE bus_deliveries SET status = 'pending'"
                    " WHERE status = 'inflight' AND claimed_at IS NOT NULL AND claimed_at < ?",
                    (now - self.stale_lease,),
                )
                rows = conn.execute(
                    "SELECT d.id AS did, d.attempts AS attempts, d.subscriber AS subscriber,"
                    " e.id AS eid, e.delivery_id AS delivery_id, e.kind AS kind, e.action AS action,"
                    " e.project AS project, e.iid AS iid, e.user AS user, e.payload AS payload,"
                    " e.at AS event_at FROM bus_deliveries d JOIN bus_events e ON e.id = d.event_id"
                    " WHERE d.status = 'pending' AND d.next_attempt_at <= ? ORDER BY d.id LIMIT ?",
                    (now, limit),
                ).fetchall()
                claimed = []
                for row in rows:
                    updated = conn.execute(
                        "UPDATE bus_deliveries SET status = 'inflight', claimed_at = ?,"
                        " attempts = attempts + 1 WHERE id = ? AND status = 'pending'",
                        (now, row["did"]),
                    ).rowcount
                    if updated == 1:
                        entry = dict(row)
                        entry["claimed_at"] = now
                        claimed.append(entry)
            by_name = {s.name: s for s in self.subscribers}
            if not claimed:
                return result
            with concurrent.futures.ThreadPoolExecutor(max_workers=self.workers) as pool:
                futures = [pool.submit(self._deliver_one, row, by_name) for row in claimed]
                for fut in concurrent.futures.as_completed(futures):
                    outcome = fut.result()
                    result[outcome] += 1
        return result

    def _deliver_one(self, row: dict, by_name: dict) -> str:
        now = int(self.clock())
        attempt = row["attempts"] + 1
        claim = (row["claimed_at"], attempt)
        sub = by_name.get(row["subscriber"])
        if sub is None:
            self._finish(row["did"], claim, "dead", now, "subscriber removed")
            return "dead"
        event = {"id": row["eid"], "delivery_id": row["delivery_id"], "at": iso(row["event_at"]),
                 "kind": row["kind"], "action": row["action"], "project": row["project"],
                 "iid": row["iid"], "user": row["user"]}
        try:
            payload = json.loads(row["payload"])
        except (TypeError, ValueError):
            self._finish(row["did"], claim, "dead", now, "bad stored payload")
            return "dead"
        body = json.dumps({"delivery_id": row["delivery_id"], "event": event, "payload": payload},
                          ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        headers = {"Content-Type": "application/json", "X-Forge-Event": row["delivery_id"],
                   "X-Forge-Kind": row["kind"], "X-Forge-Subscriber": row["subscriber"],
                   "X-Forge-Attempt": str(attempt), "X-Forge-Timestamp": str(now)}
        if sub.secret:
            sig = hmac.new(sub.secret.encode("utf-8"), f"{now}.".encode("utf-8") + body, hashlib.sha256).hexdigest()
            headers["X-Forge-Signature"] = f"sha256={sig}"
        if sub.auth:
            headers["Authorization"] = f"Bearer {sub.auth}"
        ok, error = self._post(sub.url, body, headers)
        if ok:
            self._finish(row["did"], claim, "delivered", now, None)
            return "delivered"
        if attempt >= self.max_attempts:
            self._finish(row["did"], claim, "dead", now, error)
            return "dead"
        delay = min(self.retry_base * (2 ** (attempt - 1)), self.max_retry_delay)
        self._finish(row["did"], claim, "pending", now + delay, error)
        return "retried"

    def _post(self, url: str, body: bytes, headers: dict) -> tuple[bool, str | None]:
        try:
            req = urllib.request.Request(url, data=body, method="POST", headers=headers)
            opener = urllib.request.build_opener(_NoRedirect)
            with opener.open(req, timeout=self.timeout) as resp:
                resp.read(256)
                if 200 <= resp.status < 300:
                    return True, None
                return False, f"http {resp.status}"
        except urllib.error.HTTPError as e:
            return False, f"http {e.code}"
        except Exception as e:  # noqa: BLE001 — любой сбой подписчика = попытка не удалась
            return False, f"{type(e).__name__}: {e}"[:200]

    def _finish(self, delivery_id: int, claim: tuple[int, int], status: str, next_attempt_at: int,
                last_error: str | None) -> None:
        claimed_at, attempts = claim
        with self._lock:
            with self._write() as conn:
                conn.execute(
                    "UPDATE bus_deliveries SET status = ?, next_attempt_at = ?, last_error = ?,"
                    " delivered_at = ? WHERE id = ? AND status = 'inflight'"
                    " AND claimed_at = ? AND attempts = ?",
                    (status, next_attempt_at, last_error,
                     next_attempt_at if status == "delivered" else None, delivery_id, claimed_at, attempts),
                )

    def stats(self) -> dict:
        with self._read() as conn:
            events = conn.execute("SELECT COUNT(*) FROM bus_events").fetchone()[0]
            rows = conn.execute("SELECT status, COUNT(*) AS n FROM bus_deliveries GROUP BY status").fetchall()
        deliveries = {row["status"]: row["n"] for row in rows}
        return {"events": events, "pending": deliveries.get("pending", 0) + deliveries.get("inflight", 0),
                "delivered": deliveries.get("delivered", 0), "dead": deliveries.get("dead", 0)}

    def prune(self, older_than_epoch: int) -> dict:
        if not isinstance(older_than_epoch, int) or isinstance(older_than_epoch, bool):
            raise ValueError("older_than_epoch must be an integer")
        eligible = ("at < ? AND NOT EXISTS (SELECT 1 FROM bus_deliveries d"
                    " WHERE d.event_id = bus_events.id AND d.status NOT IN ('delivered', 'dead'))")
        with self._lock:
            with self._write() as conn:
                deliveries = conn.execute(
                    "DELETE FROM bus_deliveries WHERE event_id IN"
                    " (SELECT id FROM bus_events WHERE " + eligible + ")",
                    (older_than_epoch,)).rowcount
                events = conn.execute("DELETE FROM bus_events WHERE " + eligible,
                                      (older_than_epoch,)).rowcount
        return {"events": events, "deliveries": deliveries}

    def retry_dead(self) -> int:
        now = int(self.clock())
        with self._lock:
            with self._write() as conn:
                return conn.execute(
                    "UPDATE bus_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?,"
                    " last_error = NULL WHERE status = 'dead'", (now,)).rowcount

    def events(self, limit: int = 50) -> list[dict]:
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 1000:
            raise ValueError("limit must be an integer in 1..1000")
        with self._read() as conn:
            rows = conn.execute("SELECT * FROM bus_events ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        return [self._event(row) for row in rows]

    def deliveries(self, event_id: int) -> list[dict]:
        with self._read() as conn:
            rows = conn.execute("SELECT * FROM bus_deliveries WHERE event_id = ? ORDER BY id",
                                (event_id,)).fetchall()
        return [{"id": r["id"], "subscriber": r["subscriber"], "url": r["url"], "status": r["status"],
                 "attempts": r["attempts"], "next_attempt_at": iso(r["next_attempt_at"]),
                 "last_error": r["last_error"]} for r in rows]


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge bus: вебхук-шина GitLab")
    p.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    p.add_argument("--subscribers", default=os.environ.get("FORGE_BUS_SUBSCRIBERS", ""))
    sub = p.add_subparsers(dest="cmd", required=True)

    run = sub.add_parser("run")
    run.add_argument("--interval", type=float, default=5.0)
    run.add_argument("--once", action="store_true")
    sub.add_parser("stats")
    sub.add_parser("retry-dead")
    ev = sub.add_parser("events")
    ev.add_argument("--limit", type=int, default=50)
    pub = sub.add_parser("publish")
    pub.add_argument("payload", help="JSON payload, or - to read from stdin")
    pr = sub.add_parser("prune")
    pr.add_argument("--days", type=int, required=True)

    args = p.parse_args(argv)
    try:
        if not args.subscribers:
            raise ValueError("--subscribers or FORGE_BUS_SUBSCRIBERS is required")
        bus = Bus(args.state, load_subscribers(args.subscribers))
        if args.cmd == "run":
            while True:
                summary = bus.run_due()
                if args.once:
                    print(json.dumps(summary))
                    break
                if summary["delivered"] or summary["retried"] or summary["dead"]:
                    print(json.dumps(summary), flush=True)
                time.sleep(max(0.1, args.interval))
        elif args.cmd == "stats":
            print(json.dumps(bus.stats()))
        elif args.cmd == "retry-dead":
            print(json.dumps({"requeued": bus.retry_dead()}))
        elif args.cmd == "events":
            for event in bus.events(args.limit):
                print(json.dumps(event, ensure_ascii=False))
        elif args.cmd == "publish":
            raw = sys.stdin.read() if args.payload == "-" else args.payload
            payload = json.loads(raw)
            print(json.dumps(bus.publish(payload), ensure_ascii=False))
        elif args.cmd == "prune":
            if args.days < 0:
                raise ValueError("--days must be non-negative")
            print(json.dumps(bus.prune(int(bus.clock()) - args.days * 86400)))
    except (ValueError, TypeError, json.JSONDecodeError, OSError, sqlite3.Error) as e:
        print(f"forge bus: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
