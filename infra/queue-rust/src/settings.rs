//! Настройки и лента событий консоли (SQLite `OQ_DB_PATH`): таблицы `settings` и `activity`.
//! Очередь хранит там отметки relay/team/sessions и пишет строку 2FA-события, как Node-консоль.

use crate::store::Store;
use crate::write::WriteError;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::sync::Mutex;
use std::time::Duration;

/// Сериализует чтение-изменение-запись настроек состояния в одном процессе (как цепочка промисов в Node).
pub static STATE_LOCK: Mutex<()> = Mutex::new(());

fn open_ro(store: &Store) -> Option<Connection> {
    Connection::open_with_flags(
        &store.token_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    )
    .ok()
}

fn open_rw(store: &Store) -> Result<Connection, WriteError> {
    let conn = Connection::open(&store.token_db).map_err(|e| WriteError::internal(format!("db: {e}")))?;
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(|e| WriteError::internal(format!("db: {e}")))?;
    Ok(conn)
}

/// Сырое значение настройки (JSON); нет строки или не JSON — None.
pub fn read_raw(store: &Store, key: &str) -> Option<Value> {
    let conn = open_ro(store)?;
    let raw: String = conn
        .query_row("select value from settings where key = ?1 limit 1", [key], |r| r.get(0))
        .ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn write_setting(store: &Store, key: &str, value: &Value) -> Result<(), WriteError> {
    let json = serde_json::to_string(value).map_err(|e| WriteError::internal(format!("json: {e}")))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let conn = open_rw(store)?;
    conn.execute(
        "insert into settings(key, value, updated_at) values (?1, ?2, ?3) on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at",
        rusqlite::params![key, json, now],
    )
    .map(|_| ())
    .map_err(|e| WriteError::internal(format!("db: {e}")))
}

/// Строка ленты событий консоли; best effort, как logActivity в Node.
pub fn log_activity(store: &Store, kind: &str, message: &str, actor: &str, now_ms: i64) {
    let conn = match open_rw(store) {
        Ok(c) => c,
        Err(_) => return,
    };
    let msg: String = message.chars().take(500).collect();
    let who: String = actor.chars().take(120).collect();
    let _ = conn.execute(
        "insert into activity(kind, message, actor, route, created_at) values (?1, ?2, ?3, '', ?4)",
        rusqlite::params![kind, msg, who, now_ms],
    );
}

pub fn slice_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn iso_from_ms(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn parse_iso(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}
