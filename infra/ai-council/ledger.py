#!/usr/bin/env python3
"""AI Council — общий журнал аккаунта `_shared` (Ф1 OPS-23). Только stdlib.

Расход, квоты и резерв вызовов общие на Mac для всех продуктов: у ключей Z.AI / Gemini один
аккаунт, и дневной потолок должен считать вызовы всех продуктов, а не каждого по отдельности.
Файл лежит вне папок продуктов, по умолчанию `~/.local/state/taibe/council/ledger.db`
(`AI_COUNCIL_SHARED_LEDGER` задаёт другой путь). Отключить журнал целиком (откат):
`AI_COUNCIL_LEDGER=0`.

Схема совместима с `cloud_usage` и `council_state` базы продукта (`schema.sql`) плюс колонки:
- `product` — slug продукта-источника (из `product.current()`);
- `reserved` — 1, пока вызов в полёте: строка держит оценку цены, которую поменяет факт после ответа;
  процесс, упавший до ответа, оставляет резерв по оценке (в сторону запаса).
"""
from __future__ import annotations

import contextlib
import os
import sqlite3
import time
from pathlib import Path

DEFAULT_REL = os.path.join(".local", "state", "taibe", "council", "ledger.db")
ENV_PATH = "AI_COUNCIL_SHARED_LEDGER"
ENV_OFF = "AI_COUNCIL_LEDGER"

SCHEMA = """
CREATE TABLE IF NOT EXISTS schema_version (
  version    INTEGER PRIMARY KEY,
  applied_at INTEGER
);
CREATE TABLE IF NOT EXISTS cloud_usage (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT,
  product    TEXT,
  role       TEXT,
  provider   TEXT,
  model      TEXT,
  tokens_in  INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  usd        REAL    NOT NULL DEFAULT 0,
  ms         INTEGER NOT NULL DEFAULT 0,
  ok         INTEGER NOT NULL DEFAULT 0,
  refused    TEXT,
  error      TEXT,
  created_at INTEGER,
  reserved   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS cloud_usage_day ON cloud_usage(created_at DESC);
CREATE INDEX IF NOT EXISTS cloud_usage_run ON cloud_usage(run_id);
CREATE INDEX IF NOT EXISTS cloud_usage_provider ON cloud_usage(provider, created_at DESC);
CREATE TABLE IF NOT EXISTS council_state (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at INTEGER
);
"""

SCHEMA_VERSION = 1


def default_path() -> Path:
    return Path(os.path.expanduser("~")) / DEFAULT_REL


def path_from_env(env=None) -> Path | None:
    """Путь журнала; None — журнал выключен (`AI_COUNCIL_LEDGER=0/off`)."""
    env = os.environ if env is None else env
    if env.get(ENV_OFF, "").strip().lower() in ("0", "off", "false", "no"):
        return None
    raw = env.get(ENV_PATH, "").strip()
    return Path(os.path.expanduser(raw)) if raw else default_path()


class SharedLedger:
    """Тонкая обёртка над sqlite3 с теми же `q/q1/x`, что у `Store`, — код бюджета
    читает журнал так же, как раньше базу продукта."""

    def __init__(self, path: Path | str):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            self.path.parent.chmod(0o700)
        except OSError:
            pass
        self.conn = sqlite3.connect(str(self.path), timeout=15.0, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        try:
            self.path.chmod(0o600)
        except OSError:
            pass
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        self.conn.execute("PRAGMA busy_timeout=15000")
        self.conn.executescript(SCHEMA)
        row = self.conn.execute("SELECT MAX(version) v FROM schema_version").fetchone()
        if row["v"] is None:
            self.conn.execute("INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)",
                              (SCHEMA_VERSION, int(time.time())))

    def q(self, sql: str, params: tuple = ()) -> list[dict]:
        return [dict(r) for r in self.conn.execute(sql, params).fetchall()]

    def q1(self, sql: str, params: tuple = ()) -> dict | None:
        row = self.conn.execute(sql, params).fetchone()
        return dict(row) if row else None

    def x(self, sql: str, params: tuple = ()) -> sqlite3.Cursor:
        return self.conn.execute(sql, params)

    @contextlib.contextmanager
    def immediate(self):
        """Пишущая транзакция: `BEGIN IMMEDIATE` захватывает писателя до конца блока."""
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            yield self.conn
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        else:
            self.conn.execute("COMMIT")

    def close(self) -> None:
        try:
            self.conn.close()
        except sqlite3.Error:
            pass

    def __enter__(self) -> "SharedLedger":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


def open_from_env(env=None) -> SharedLedger | None:
    """Журнал по env; None — выключен (`AI_COUNCIL_LEDGER=0`) или не задан, а папки
    `~/.local/state/taibe/council` ещё нет (CI): там журнал не заводится сам."""
    env = os.environ if env is None else env
    path = path_from_env(env)
    if path is None:
        return None
    if not env.get(ENV_PATH, "").strip() and not path.parent.is_dir():
        return None
    return SharedLedger(path)
