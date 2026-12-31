"""SQLite state of the tAIBE conveyor: items, attempts, events, meta. Stdlib only.

The state lives in the runtime dir (~/.local/state/taibe/conveyor by default), never in git. One item is one
work unit (a board card or a module audit), one attempt is one Capy thread started for it.
"""
from __future__ import annotations

import json
import os
import sqlite3
from datetime import datetime, timezone

STATUSES = ("queued", "running", "pr_open", "done", "blocked")
OPEN_STATUSES = ("queued", "running", "pr_open")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS items (
    key TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'card',
    title TEXT NOT NULL,
    module TEXT,
    priority INTEGER NOT NULL DEFAULT 50,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    cycle INTEGER NOT NULL DEFAULT 1,
    payload TEXT NOT NULL DEFAULT '{}',
    note TEXT,
    pr_url TEXT,
    pr_state TEXT,
    pr_checked_at TEXT,
    thread_id TEXT,
    machine TEXT,
    machine_id TEXT,
    review_state TEXT,
    review_note TEXT,
    review_rounds INTEGER NOT NULL DEFAULT 0,
    rework_head TEXT,
    rework_rounds INTEGER NOT NULL DEFAULT 0,
    rework_note TEXT,
    spawns INTEGER NOT NULL DEFAULT 0,
    closed_prs INTEGER NOT NULL DEFAULT 0,
    closed_pr_url TEXT,
    infra_retries INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS items_status ON items(status, priority);
CREATE TABLE IF NOT EXISTS attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_key TEXT NOT NULL,
    cycle INTEGER NOT NULL,
    attempt INTEGER NOT NULL,
    machine TEXT,
    thread_id TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    outcome TEXT,
    note TEXT,
    pr_url TEXT
);
CREATE INDEX IF NOT EXISTS attempts_item ON attempts(item_key);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    item_key TEXT,
    data TEXT
);
"""


class Store:
    def __init__(self, path):
        self.path = path
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        self.conn = sqlite3.connect(path, timeout=30)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript(SCHEMA)
        self._migrate()
        self.conn.commit()

    def _migrate(self):
        """Additive columns for state files created by earlier versions (stdlib SQLite ALTER TABLE)."""
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(items)")}
        for name, ddl in (("spawns", "INTEGER NOT NULL DEFAULT 0"),
                          ("infra_retries", "INTEGER NOT NULL DEFAULT 0"), ("rework_head", "TEXT"),
                          ("rework_rounds", "INTEGER NOT NULL DEFAULT 0"), ("rework_note", "TEXT"),
                          ("closed_prs", "INTEGER NOT NULL DEFAULT 0"), ("closed_pr_url", "TEXT")):
            if name not in cols:
                self.conn.execute("ALTER TABLE items ADD COLUMN %s %s" % (name, ddl))

    def close(self):
        self.conn.close()

    # ── meta ────────────────────────────────────────────────────────────────────────────────────────
    def meta(self, key, default=None):
        row = self.conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        if row is None:
            return default
        try:
            return json.loads(row["value"])
        except ValueError:
            return default

    def set_meta(self, key, value):
        self.conn.execute(
            "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, json.dumps(value, ensure_ascii=False)),
        )
        self.conn.commit()

    # ── items ──────────────────────────────────────────────────────────────────────────────────────
    @staticmethod
    def _row(row):
        if row is None:
            return None
        data = dict(row)
        try:
            data["payload"] = json.loads(data.get("payload") or "{}")
        except ValueError:
            data["payload"] = {}
        return data

    def item(self, key):
        row = self.conn.execute("SELECT * FROM items WHERE key = ?", (key,)).fetchone()
        return self._row(row)

    def items(self, status=None, source=None):
        where, args = [], []
        if status is not None:
            statuses = list(status) if isinstance(status, (list, tuple)) else [status]
            where.append("status IN (%s)" % ",".join("?" * len(statuses)))
            args.extend(statuses)
        if source is not None:
            where.append("source = ?")
            args.append(source)
        sql = "SELECT * FROM items"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY priority, cycle, key"
        return [self._row(r) for r in self.conn.execute(sql, tuple(args)).fetchall()]

    def insert_item(self, *, key, source, kind, title, module=None, priority=50, payload=None, cycle=1):
        now = now_iso()
        self.conn.execute(
            "INSERT INTO items(key, source, kind, title, module, priority, status, attempts, cycle, payload,"
            " created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?)",
            (key, source, kind, title, module, priority, cycle,
             json.dumps(payload or {}, ensure_ascii=False), now, now),
        )
        self.conn.commit()

    def update_item(self, key, **fields):
        if not fields:
            return
        fields["updated_at"] = now_iso()
        cols = ", ".join("%s = ?" % k for k in fields)
        self.conn.execute("UPDATE items SET %s WHERE key = ?" % cols, tuple(fields.values()) + (key,))
        self.conn.commit()

    def refresh_item(self, key, *, title=None, priority=None, module=None, payload=None):
        """Refresh the source-side fields of an item without touching its state. Returns True when present."""
        cur = self.item(key)
        if cur is None:
            return False
        fields = {}
        if title is not None and title != cur["title"]:
            fields["title"] = title
        if priority is not None and priority != cur["priority"]:
            fields["priority"] = priority
        if module is not None and module != cur.get("module"):
            fields["module"] = module
        if payload is not None and payload != cur.get("payload"):
            fields["payload"] = json.dumps(payload, ensure_ascii=False)
        if fields:
            self.update_item(key, **fields)
        return True

    def counts(self):
        rows = self.conn.execute("SELECT status, COUNT(*) AS n FROM items GROUP BY status").fetchall()
        return {r["status"]: r["n"] for r in rows}

    # ── attempts and events ────────────────────────────────────────────────────────────────────────
    def start_attempt(self, item_key, cycle, attempt, machine, thread_id):
        cur = self.conn.execute(
            "INSERT INTO attempts(item_key, cycle, attempt, machine, thread_id, started_at) VALUES(?, ?, ?, ?, ?, ?)",
            (item_key, cycle, attempt, machine, thread_id, now_iso()),
        )
        self.conn.commit()
        return cur.lastrowid

    def finish_attempt(self, item_key, cycle, attempt, outcome, note=None, pr_url=None):
        self.conn.execute(
            "UPDATE attempts SET ended_at = ?, outcome = ?, note = ?, pr_url = ?"
            " WHERE item_key = ? AND cycle = ? AND attempt = ? AND outcome IS NULL",
            (now_iso(), outcome, note, pr_url, item_key, cycle, attempt),
        )
        self.conn.commit()

    def attempts(self, cycle=None, item_key=None):
        sql, args = "SELECT * FROM attempts", []
        where = []
        if cycle is not None:
            where.append("cycle = ?")
            args.append(cycle)
        if item_key is not None:
            where.append("item_key = ?")
            args.append(item_key)
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY id"
        return [dict(r) for r in self.conn.execute(sql, tuple(args)).fetchall()]

    def event(self, kind, item_key=None, data=None):
        self.conn.execute(
            "INSERT INTO events(at, kind, item_key, data) VALUES(?, ?, ?, ?)",
            (now_iso(), kind, item_key, json.dumps(data, ensure_ascii=False) if data is not None else None),
        )
        self.conn.commit()

    def events(self, limit=30):
        rows = self.conn.execute("SELECT * FROM events ORDER BY id DESC LIMIT ?", (int(limit),)).fetchall()
        return [dict(r) for r in rows]
