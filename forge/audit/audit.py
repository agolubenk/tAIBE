#!/usr/bin/env python3
"""forge audit — журнал аудита агентских действий (P1, FORGE-4, срез S3).

Журнал живёт в общей sqlite контрольного пункта (`FORGE_STATE_DIR/forge.db`, таблица
`audit`): одна схема с событиями токенов из `forge/identity`. Запись: бот, модель,
сессия, хэш промпта (сырой промпт не хранится), ветка/коммит, задача, источник.
`audit.jsonl` — зеркало с курсором `meta.last_exported_seq`, ротация по размеру.

CLI:
  python3 audit.py --state DIR append '{"action":"mcp.call","bot":"forge-bot-executor","session":"SCO-1"}'
  python3 audit.py --state DIR query --session SCO-1 --limit 50
  python3 audit.py --state DIR export --out audit-export.jsonl
  python3 audit.py --state DIR prune --days 90
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import sqlite3
import sys
import threading
import time
from datetime import datetime, timezone

MAX_FIELD = 255
MAX_SESSION = 200
MAX_PROMPT = 1_000_000
MAX_MIRROR = 50 * 1024 * 1024

FIELD_LIMITS = {
    "actor": MAX_FIELD,
    "bot": MAX_FIELD,
    "model": MAX_FIELD,
    "session": MAX_SESSION,
    "branch": MAX_FIELD,
    "commit": MAX_FIELD,
    "task": MAX_FIELD,
    "project": MAX_FIELD,
    "source": 50,
    "outcome": 50,
}
REQUIRED_ACTION_MAX = 100
ACTION_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    action TEXT NOT NULL,
    record TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_action_seq ON audit(action, seq);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
"""


def iso(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat(timespec="seconds")


def prompt_digest(prompt: str) -> str:
    return hashlib.sha256(prompt.encode("utf-8")).hexdigest()


def build_record(action, fields: dict, clock) -> tuple[int, str, dict]:
    if not isinstance(action, str) or not ACTION_RE.match(action):
        raise ValueError("action must match [A-Za-z0-9_.-] and be 1..100 chars")
    unknown = set(fields) - set(FIELD_LIMITS) - {"prompt", "prompt_hash"}
    if unknown:
        raise ValueError(f"unknown audit fields: {sorted(unknown)}")
    record: dict = {}
    for key, limit in FIELD_LIMITS.items():
        value = fields.get(key)
        if value is None:
            continue
        if not isinstance(value, str) or not value or len(value) > limit:
            raise ValueError(f"{key} must be a non-empty string up to {limit} chars")
        record[key] = value
    prompt = fields.get("prompt")
    prompt_hash = fields.get("prompt_hash")
    if prompt is not None and prompt_hash is not None:
        raise ValueError("pass either prompt or prompt_hash, not both")
    if prompt is not None:
        if not isinstance(prompt, str) or not prompt or len(prompt) > MAX_PROMPT:
            raise ValueError(f"prompt must be a string up to {MAX_PROMPT} chars")
        prompt_hash = prompt_digest(prompt)
    if prompt_hash is not None:
        if not isinstance(prompt_hash, str) or len(prompt_hash) != 64 \
                or any(c not in "0123456789abcdef" for c in prompt_hash):
            raise ValueError("prompt_hash must be 64 lowercase hex chars")
        record["prompt_hash"] = prompt_hash
    return int(clock()), action, record


class AuditLog:
    """Журнал аудита поверх общей sqlite контрольного пункта."""

    def __init__(self, state_dir: str, clock=time.time, mirror_max_bytes: int = MAX_MIRROR):
        self.state_dir = state_dir
        self.clock = clock
        self.mirror_max_bytes = mirror_max_bytes
        os.makedirs(state_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(state_dir, 0o700)
        except OSError:
            pass
        self.db_path = os.path.join(state_dir, "forge.db")
        self.mirror_path = os.path.join(state_dir, "audit.jsonl")
        self._lock = threading.RLock()
        with contextlib.closing(self._open()) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
        for path in (self.db_path, self.db_path + "-wal", self.db_path + "-shm"):
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
        self._sync_quietly()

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

    def record(self, action: str, **fields) -> dict:
        at, action, record = build_record(action, fields, self.clock)
        with self._lock:
            with self._write() as conn:
                cur = conn.execute("INSERT INTO audit (at, action, record) VALUES (?, ?, ?)",
                                   (at, action, json.dumps(record, ensure_ascii=False)))
                seq = cur.lastrowid
            self._sync_quietly()
        return {"seq": seq, "at": iso(at), "action": action, **record}

    @staticmethod
    def _entry(row: sqlite3.Row) -> dict:
        return {"seq": row["seq"], "at": iso(row["at"]), "action": row["action"],
                **json.loads(row["record"])}

    def query(self, action: str | None = None, session: str | None = None, bot: str | None = None,
              actor: str | None = None, source: str | None = None, since_seq: int = 0,
              limit: int = 100) -> list[dict]:
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 1000:
            raise ValueError("limit must be an integer in 1..1000")
        if not isinstance(since_seq, int) or isinstance(since_seq, bool) or since_seq < 0:
            raise ValueError("since_seq must be a non-negative integer")
        for key, value in (("action", action), ("session", session), ("bot", bot), ("actor", actor),
                           ("source", source)):
            if value is not None and not isinstance(value, str):
                raise ValueError(f"{key} filter must be a string")
        sql = "SELECT seq, at, action, record FROM audit WHERE seq > ?"
        params: list = [since_seq]
        if action is not None:
            sql += " AND action = ?"
            params.append(action)
        sql += " ORDER BY seq"
        wanted = {"session": session, "bot": bot, "actor": actor, "source": source}
        wanted = {key: value for key, value in wanted.items() if value is not None}
        out: list[dict] = []
        with self._read() as conn:
            for row in conn.execute(sql, params):
                entry = self._entry(row)
                if all(entry.get(key) == value for key, value in wanted.items()):
                    out.append(entry)
                    if len(out) >= limit:
                        break
        return out

    def count(self) -> int:
        with self._read() as conn:
            return conn.execute("SELECT COUNT(*) FROM audit").fetchone()[0]

    def prune(self, older_than_epoch: int) -> int:
        if not isinstance(older_than_epoch, int) or isinstance(older_than_epoch, bool):
            raise ValueError("older_than_epoch must be an integer")
        with self._lock:
            with self._write() as conn:
                deleted = conn.execute("DELETE FROM audit WHERE at < ?", (older_than_epoch,)).rowcount
            self._rebuild_mirror()
            return deleted

    def export_jsonl(self, path: str) -> int:
        tmp = path + ".tmp"
        n = 0
        with self._read() as conn:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                for row in conn.execute("SELECT seq, at, action, record FROM audit ORDER BY seq"):
                    f.write(json.dumps(self._entry(row), ensure_ascii=False) + "\n")
                    n += 1
        os.replace(tmp, path)
        return n

    def _repair_mirror_tail(self) -> None:
        try:
            size = os.path.getsize(self.mirror_path)
        except OSError:
            return
        if size == 0:
            return
        with open(self.mirror_path, "r+b") as f:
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

    def _last_seq_in_mirror(self) -> int:
        try:
            size = os.path.getsize(self.mirror_path)
        except OSError:
            return 0
        if size == 0:
            return 0
        data = b""
        with open(self.mirror_path, "rb") as f:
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

    def _sync_mirror(self) -> None:
        with self._lock:
            with self._write() as conn:
                self._repair_mirror_tail()
                base = self._meta_get(conn, "mirror_base_seq")
                meta_seq = self._meta_get(conn, "last_exported_seq")
                try:
                    too_big = os.path.getsize(self.mirror_path) > self.mirror_max_bytes
                except OSError:
                    too_big = False
                if too_big:
                    base = max(base, self._last_seq_in_mirror())
                    os.replace(self.mirror_path, self.mirror_path + ".1")
                    try:
                        os.chmod(self.mirror_path + ".1", 0o600)
                    except OSError:
                        pass
                    self._meta_set(conn, "mirror_base_seq", base)
                    self._meta_set(conn, "last_exported_seq", base)
                    meta_seq = base
                file_seq = self._last_seq_in_mirror()
                if base == 0 and meta_seq == 0 and file_seq > 0:
                    with open(self.mirror_path, "w", encoding="utf-8"):
                        pass
                    file_seq = 0
                last = max(base, file_seq) if file_seq > 0 else base
                rows = conn.execute("SELECT seq, at, action, record FROM audit WHERE seq > ? ORDER BY seq",
                                    (last,)).fetchall()
                if rows:
                    with open(self.mirror_path, "a", encoding="utf-8") as f:
                        for row in rows:
                            f.write(json.dumps(self._entry(row), ensure_ascii=False) + "\n")
                    last = rows[-1]["seq"]
                self._meta_set(conn, "last_exported_seq", last)
            try:
                os.chmod(self.mirror_path, 0o600)
            except OSError:
                pass

    def _rebuild_mirror(self) -> None:
        with self._lock:
            tmp = self.mirror_path + ".tmp"
            with self._read() as conn:
                rows = conn.execute("SELECT seq, at, action, record FROM audit ORDER BY seq").fetchall()
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    for row in rows:
                        f.write(json.dumps(self._entry(row), ensure_ascii=False) + "\n")
                last = rows[-1]["seq"] if rows else 0
            os.replace(tmp, self.mirror_path)
            try:
                os.remove(self.mirror_path + ".1")
            except OSError:
                pass
            with self._write() as conn:
                self._meta_set(conn, "mirror_base_seq", 0)
                self._meta_set(conn, "last_exported_seq", last)

    def _sync_quietly(self) -> None:
        try:
            self._sync_mirror()
        except Exception as e:  # noqa: BLE001 — зеркало best-effort после коммита
            print(f"forge audit: mirror sync failed: {e!r}", file=sys.stderr)


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge audit: журнал аудита агентских действий")
    p.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    sub = p.add_subparsers(dest="cmd", required=True)

    q = sub.add_parser("query")
    q.add_argument("--action")
    q.add_argument("--session")
    q.add_argument("--bot")
    q.add_argument("--actor")
    q.add_argument("--source")
    q.add_argument("--since", type=int, default=0)
    q.add_argument("--limit", type=int, default=100)

    a = sub.add_parser("append")
    a.add_argument("payload", help="JSON object with action and audit fields, or - to read from stdin")

    e = sub.add_parser("export")
    e.add_argument("--out", required=True)

    r = sub.add_parser("prune")
    r.add_argument("--days", type=int, required=True)

    args = p.parse_args(argv)
    try:
        log = AuditLog(args.state)
        if args.cmd == "query":
            for entry in log.query(args.action, args.session, args.bot, args.actor, args.source,
                                   args.since, args.limit):
                print(json.dumps(entry, ensure_ascii=False))
        elif args.cmd == "append":
            raw = sys.stdin.read() if args.payload == "-" else args.payload
            payload = json.loads(raw)
            if not isinstance(payload, dict) or "action" not in payload:
                raise ValueError("append expects a JSON object with an action field")
            action = payload.pop("action")
            print(json.dumps(log.record(action, **payload), ensure_ascii=False))
        elif args.cmd == "export":
            n = log.export_jsonl(args.out)
            print(json.dumps({"exported": n, "out": args.out}))
        elif args.cmd == "prune":
            if args.days < 0:
                raise ValueError("--days must be non-negative")
            cutoff = int(log.clock()) - args.days * 86400
            print(json.dumps({"pruned": log.prune(cutoff)}))
    except (ValueError, TypeError, json.JSONDecodeError, OSError, sqlite3.Error) as e:
        print(f"forge audit: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
