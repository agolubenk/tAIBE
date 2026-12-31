//! Метаданные вложений (`oq_files` / `oq.files`). Сам файл — storage.rs; здесь — строки и правила лимитов.

use crate::store::{Conn, Store, Vis};
use crate::write::WriteError;
use rusqlite::types::Value as SqlValue;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static EPOCH: AtomicU64 = AtomicU64::new(0);
pub fn files_epoch() -> u64 {
    EPOCH.load(Ordering::Relaxed)
}
pub fn bump_epoch() {
    EPOCH.fetch_add(1, Ordering::Relaxed);
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

#[derive(Clone, Debug)]
pub struct FileRow {
    pub id: String,
    pub item_id: String,
    pub name: String,
    pub kind: String,
    pub mime: String,
    pub size: i64,
    pub sha256: String,
    pub created_at: i64,
    pub created_by: String,
    pub deleted_at: Option<i64>,
    pub deleted_reason: Option<String>,
}

pub struct NewFile {
    pub id: String,
    pub item_id: String,
    pub name: String,
    pub kind: String,
    pub mime: String,
    pub size: i64,
    pub sha256: String,
    pub created_by: String,
}

pub fn to_public(r: &FileRow) -> Value {
    serde_json::json!({
        "id": r.id,
        "itemId": r.item_id,
        "name": r.name,
        "kind": r.kind,
        "size": r.size,
        "sha256": r.sha256,
        "createdAt": r.created_at,
        "createdBy": r.created_by,
    })
}

pub enum InsertResult {
    Created(FileRow),
    Duplicate(FileRow),
    Limit,
    Cap,
}

pub struct ItemInfo {
    pub product: String,
    pub inbox: bool,
}

fn row_from_sqlite(r: &rusqlite::Row<'_>) -> rusqlite::Result<FileRow> {
    Ok(FileRow {
        id: r.get(0)?,
        item_id: r.get(1)?,
        name: r.get(2)?,
        kind: r.get(3)?,
        mime: r.get(4)?,
        size: r.get(5)?,
        sha256: r.get(6)?,
        created_at: r.get(7)?,
        created_by: r.get(8)?,
        deleted_at: r.get(9)?,
        deleted_reason: r.get(10)?,
    })
}

fn row_from_pg(r: &postgres::Row) -> FileRow {
    FileRow {
        id: r.get(0),
        item_id: r.get(1),
        name: r.get(2),
        kind: r.get(3),
        mime: r.get(4),
        size: r.get::<_, i32>(5) as i64,
        sha256: r.get(6),
        created_at: r.get(7),
        created_by: r.get(8),
        deleted_at: r.get(9),
        deleted_reason: r.get(10),
    }
}

const COLS: &str = "id, item_id, name, kind, mime, size, sha256, created_at, created_by, deleted_at, deleted_reason";

fn db_err(e: impl std::fmt::Display) -> WriteError {
    WriteError::internal(format!("db: {e}"))
}

fn doc_visible(item: &ItemInfo, vis: &Vis) -> bool {
    vis.can_see(&item.product)
}

/// Пункт items/<id>: его продукт и входящее ли это; нет пункта — None.
pub fn item_info(store: &Store, item_id: &str) -> Result<Option<ItemInfo>, WriteError> {
    let mut conn = store.connect_ro()?;
    match &mut conn {
        Conn::Sqlite { conn, .. } => {
            let row = conn
                .query_row(
                    "select product, data_json from oq_docs where collection = 'items' and id = ?1 limit 1",
                    [item_id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .ok();
            Ok(row.map(|(product, data_json)| {
                let inbox = serde_json::from_str::<Value>(&data_json)
                    .ok()
                    .and_then(|v| v.get("kind").and_then(Value::as_str).map(|k| k == "inbox"))
                    .unwrap_or(false);
                ItemInfo { product, inbox }
            }))
        }
        Conn::Pg { client, .. } => {
            let rows = client
                .query(
                    "select product, data_json from oq.docs where collection = 'items' and id = $1 limit 1",
                    &[&item_id],
                )
                .map_err(db_err)?;
            Ok(rows.first().map(|r| {
                let product: String = r.get(0);
                let data_json: String = r.get(1);
                let inbox = serde_json::from_str::<Value>(&data_json)
                    .ok()
                    .and_then(|v| v.get("kind").and_then(Value::as_str).map(|k| k == "inbox"))
                    .unwrap_or(false);
                ItemInfo { product, inbox }
            }))
        }
    }
}

/// Пункт существует, это входящее и он в видимых продуктах.
pub fn is_inbox_item(store: &Store, vis: &Vis, item_id: &str) -> Result<bool, WriteError> {
    if vis.is_empty() {
        return Ok(false);
    }
    Ok(match item_info(store, item_id)? {
        Some(info) => info.inbox && doc_visible(&info, vis),
        None => false,
    })
}

pub fn get_file(store: &Store, id: &str) -> Result<Option<FileRow>, WriteError> {
    let mut conn = store.connect_ro()?;
    match &mut conn {
        Conn::Sqlite { conn, .. } => {
            let sql = format!("select {COLS} from oq_files where id = ?1 limit 1");
            let row = conn.query_row(&sql, [id], row_from_sqlite).ok();
            Ok(row)
        }
        Conn::Pg { client, .. } => {
            let sql = format!("select {COLS} from oq.files where id = $1 limit 1");
            let rows = client.query(&sql, &[&id]).map_err(db_err)?;
            Ok(rows.first().map(row_from_pg))
        }
    }
}

/// Вставка: лимит на пункт и общий потолок проверяются в той же транзакции, что и вставка.
/// Тот же файл в том же пункте — прежняя строка.
pub fn insert_file(store: &Store, row: NewFile, max_per_item: i64, cap_bytes: i64) -> Result<InsertResult, WriteError> {
    let mut conn = store.connect()?;
    conn.begin()?;
    let res = (|| -> Result<InsertResult, WriteError> {
        let now = now_ms();
        match &mut conn {
            Conn::Sqlite { conn, .. } => {
                let dup = conn
                    .query_row(
                        &format!("select {COLS} from oq_files where item_id = ?1 and sha256 = ?2 and deleted_at is null limit 1"),
                        rusqlite::params![row.item_id, row.sha256],
                        row_from_sqlite,
                    )
                    .ok();
                if let Some(d) = dup {
                    return Ok(InsertResult::Duplicate(d));
                }
                let count: i64 = conn
                    .query_row(
                        "select count(*) from oq_files where item_id = ?1 and deleted_at is null",
                        [&row.item_id],
                        |r| r.get(0),
                    )
                    .map_err(db_err)?;
                if count >= max_per_item {
                    return Ok(InsertResult::Limit);
                }
                let used: i64 = conn
                    .query_row(
                        "select coalesce(sum(size), 0) from oq_files where deleted_at is null",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(db_err)?;
                if used + row.size > cap_bytes {
                    return Ok(InsertResult::Cap);
                }
                conn.execute(
                    "insert into oq_files(id, item_id, name, kind, mime, size, sha256, created_at, created_by) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    rusqlite::params![row.id, row.item_id, row.name, row.kind, row.mime, row.size, row.sha256, now, row.created_by],
                )
                .map_err(db_err)?;
                Ok(InsertResult::Created(FileRow {
                    id: row.id,
                    item_id: row.item_id,
                    name: row.name,
                    kind: row.kind,
                    mime: row.mime,
                    size: row.size,
                    sha256: row.sha256,
                    created_at: now,
                    created_by: row.created_by,
                    deleted_at: None,
                    deleted_reason: None,
                }))
            }
            Conn::Pg { client, .. } => {
                let dup_sql = format!("select {COLS} from oq.files where item_id = $1 and sha256 = $2 and deleted_at is null limit 1");
                let dup = client.query(&dup_sql, &[&row.item_id, &row.sha256]).map_err(db_err)?;
                if let Some(d) = dup.first() {
                    return Ok(InsertResult::Duplicate(row_from_pg(d)));
                }
                let count_row = client
                    .query_one("select count(*) from oq.files where item_id = $1 and deleted_at is null", &[&row.item_id])
                    .map_err(db_err)?;
                let count: i64 = count_row.get(0);
                if count >= max_per_item {
                    return Ok(InsertResult::Limit);
                }
                let used_row = client
                    .query_one("select coalesce(sum(size), 0)::bigint from oq.files where deleted_at is null", &[])
                    .map_err(db_err)?;
                let used: i64 = used_row.get(0);
                if used + row.size > cap_bytes {
                    return Ok(InsertResult::Cap);
                }
                let size32 = row.size as i32;
                client
                    .execute(
                        "insert into oq.files(id, item_id, name, kind, mime, size, sha256, created_at, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
                        &[&row.id, &row.item_id, &row.name, &row.kind, &row.mime, &size32, &row.sha256, &now, &row.created_by],
                    )
                    .map_err(db_err)?;
                Ok(InsertResult::Created(FileRow {
                    id: row.id,
                    item_id: row.item_id,
                    name: row.name,
                    kind: row.kind,
                    mime: row.mime,
                    size: row.size,
                    sha256: row.sha256,
                    created_at: now,
                    created_by: row.created_by,
                    deleted_at: None,
                    deleted_reason: None,
                }))
            }
        }
    })();
    match res {
        Ok(v) => {
            conn.commit()?;
            if matches!(v, InsertResult::Created(_)) {
                bump_epoch();
            }
            Ok(v)
        }
        Err(e) => {
            conn.rollback();
            Err(e)
        }
    }
}

/// Живые файлы пункта (в порядке загрузки) и сколько удалено по сроку.
pub fn list_item_files(store: &Store, item_id: &str) -> Result<(Vec<FileRow>, i64), WriteError> {
    let mut conn = store.connect_ro()?;
    match &mut conn {
        Conn::Sqlite { conn, .. } => {
            let sql = format!("select {COLS} from oq_files where item_id = ?1 and deleted_at is null order by created_at asc, rowid asc limit 50");
            let mut stmt = conn.prepare(&sql).map_err(db_err)?;
            let files: Vec<FileRow> = stmt
                .query_map([item_id], row_from_sqlite)
                .map_err(db_err)?
                .filter_map(Result::ok)
                .collect();
            let expired: i64 = conn
                .query_row(
                    "select count(*) from oq_files where item_id = ?1 and deleted_reason = 'retention'",
                    [item_id],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            Ok((files, expired))
        }
        Conn::Pg { client, .. } => {
            let sql = format!("select {COLS} from oq.files where item_id = $1 and deleted_at is null order by created_at asc, id asc limit 50");
            let rows = client.query(&sql, &[&item_id]).map_err(db_err)?;
            let files: Vec<FileRow> = rows.iter().map(row_from_pg).collect();
            let exp = client
                .query_one(
                    "select count(*) from oq.files where item_id = $1 and deleted_reason = 'retention'",
                    &[&item_id],
                )
                .map_err(db_err)?;
            Ok((files, exp.get(0)))
        }
    }
}

pub const SUMMARY_ITEMS_MAX: usize = 5000;

pub struct FilesSummary {
    pub files: Vec<FileRow>,
    pub counts: Vec<(String, i64)>,
    pub expired: Vec<(String, i64)>,
    pub truncated_files: bool,
    pub truncated_groups: bool,
}

fn vis_cond_sqlite(base: &str, vis: &Vis) -> Result<(String, Vec<SqlValue>), WriteError> {
    match vis {
        Vis::All => Ok((base.to_string(), Vec::new())),
        Vis::Of(list) => {
            if list.is_empty() {
                return Ok((format!("{base} and 0"), Vec::new()));
            }
            let ph = vec!["?"; list.len()].join(",");
            let cond = format!(
                "{base} and exists(select 1 from oq_docs d where d.collection = 'items' and d.id = f.item_id and d.product in ({ph}))"
            );
            let params = list.iter().map(|p| SqlValue::Text(p.clone())).collect();
            Ok((cond, params))
        }
    }
}

/// Вложения всех входящих — для страницы /queue: строки файлов только у новых (до limit), а число живых
/// файлов и надгробий — у всех пунктов.
pub fn list_all_files(store: &Store, vis: &Vis, limit: usize) -> Result<FilesSummary, WriteError> {
    let mut conn = store.connect_ro()?;
    match &mut conn {
        Conn::Sqlite { conn, .. } => {
            let mut files: Vec<FileRow> = Vec::new();
            let mut counts: Vec<(String, i64)> = Vec::new();
            let mut expired: Vec<(String, i64)> = Vec::new();
            let (wlive, live_params) = vis_cond_sqlite("f.deleted_at is null", vis)?;
            let (wdead, dead_params) = vis_cond_sqlite("f.deleted_reason = 'retention'", vis)?;
            if vis.is_empty() {
                return Ok(FilesSummary {
                    files,
                    counts,
                    expired,
                    truncated_files: false,
                    truncated_groups: false,
                });
            }
            {
                let sql = format!(
                    "select {COLS} from oq_files f where {wlive} order by f.created_at desc, f.rowid desc limit {}",
                    limit + 1
                );
                let mut stmt = conn.prepare(&sql).map_err(db_err)?;
                let params = live_params.clone();
                let rows = stmt.query_map(rusqlite::params_from_iter(params), row_from_sqlite);
                if let Ok(iter) = rows {
                    files = iter.filter_map(Result::ok).collect();
                }
            }
            let truncated_files = files.len() > limit;
            files.truncate(limit);
            let q = |cond: &str, params: &[SqlValue]| -> Vec<(String, i64)> {
                let sql = format!(
                    "select f.item_id, count(*) from oq_files f where {cond} group by f.item_id limit {}",
                    SUMMARY_ITEMS_MAX + 1
                );
                let Ok(mut stmt) = conn.prepare(&sql) else { return Vec::new() };
                let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(params.to_vec()), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                }) else {
                    return Vec::new();
                };
                rows.filter_map(Result::ok).collect()
            };
            counts = q(&wlive, &live_params);
            expired = q(&wdead, &dead_params);
            let truncated_groups = counts.len() > SUMMARY_ITEMS_MAX || expired.len() > SUMMARY_ITEMS_MAX;
            counts.truncate(SUMMARY_ITEMS_MAX);
            expired.truncate(SUMMARY_ITEMS_MAX);
            Ok(FilesSummary { files, counts, expired, truncated_files, truncated_groups })
        }
        Conn::Pg { client, .. } => {
            let mut files: Vec<FileRow> = Vec::new();
            let mut counts: Vec<(String, i64)> = Vec::new();
            let mut expired: Vec<(String, i64)> = Vec::new();
            if vis.is_empty() {
                return Ok(FilesSummary { files, counts, expired, truncated_files: false, truncated_groups: false });
            }
            let vis_list: Vec<String> = match vis {
                Vis::All => Vec::new(),
                Vis::Of(list) => list.clone(),
            };
            let vis_sql = match vis {
                Vis::All => String::new(),
                Vis::Of(list) => {
                    let ph = (1..=list.len()).map(|i| format!("${i}")).collect::<Vec<_>>().join(",");
                    format!(
                        " and exists(select 1 from oq.docs d where d.collection = 'items' and d.id = f.item_id and d.product in ({ph}))"
                    )
                }
            };
            let live_where = format!("f.deleted_at is null{vis_sql}");
            let dead_where = format!("f.deleted_reason = 'retention'{vis_sql}");
            {
                let mut params: Vec<Box<dyn postgres::types::ToSql + Sync>> = Vec::new();
                for p in &vis_list {
                    params.push(Box::new(p.clone()));
                }
                let lim_idx = params.len() + 1;
                params.push(Box::new((limit + 1) as i64));
                let pref: Vec<&(dyn postgres::types::ToSql + Sync)> = params.iter().map(|p| p.as_ref()).collect();
                let sql = format!(
                    "select {COLS} from oq.files f where {live_where} order by f.created_at desc, f.id desc limit ${lim_idx}"
                );
                if let Ok(rows) = client.query(&sql, &pref) {
                    files = rows.iter().map(row_from_pg).collect();
                }
            }
            let truncated_files = files.len() > limit;
            files.truncate(limit);
            let mut group = |where_sql: &str| -> Vec<(String, i64)> {
                let mut params: Vec<Box<dyn postgres::types::ToSql + Sync>> = Vec::new();
                for p in &vis_list {
                    params.push(Box::new(p.clone()));
                }
                let lim_idx = params.len() + 1;
                params.push(Box::new((SUMMARY_ITEMS_MAX + 1) as i64));
                let pref: Vec<&(dyn postgres::types::ToSql + Sync)> = params.iter().map(|p| p.as_ref()).collect();
                let sql = format!("select f.item_id, count(*) from oq.files f where {where_sql} group by f.item_id limit ${lim_idx}");
                client
                    .query(&sql, &pref)
                    .map(|rows| rows.iter().map(|r| (r.get::<_, String>(0), r.get::<_, i64>(1))).collect())
                    .unwrap_or_default()
            };
            counts = group(&live_where);
            expired = group(&dead_where);
            let truncated_groups = counts.len() > SUMMARY_ITEMS_MAX || expired.len() > SUMMARY_ITEMS_MAX;
            counts.truncate(SUMMARY_ITEMS_MAX);
            expired.truncate(SUMMARY_ITEMS_MAX);
            Ok(FilesSummary { files, counts, expired, truncated_files, truncated_groups })
        }
    }
}

/// Имя, не повторяющее живые файлы пункта: «отчёт.pdf», «отчёт (2).pdf».
pub fn unique_name_in_item(store: &Store, item_id: &str, name: &str) -> Result<String, WriteError> {
    let mut conn = store.connect_ro()?;
    let taken: Vec<String> = match &mut conn {
        Conn::Sqlite { conn, .. } => {
            let mut stmt = conn
                .prepare("select name from oq_files where item_id = ?1 and deleted_at is null limit 50")
                .map_err(db_err)?;
            let rows = stmt.query_map([item_id], |r| r.get::<_, String>(0)).map_err(db_err)?;
            rows.filter_map(Result::ok).collect()
        }
        Conn::Pg { client, .. } => client
            .query("select name from oq.files where item_id = $1 and deleted_at is null limit 50", &[&item_id])
            .map_err(db_err)?
            .iter()
            .map(|r| r.get::<_, String>(0))
            .collect(),
    };
    if !taken.iter().any(|n| n == name) {
        return Ok(name.to_string());
    }
    let (base, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    for i in 2..100 {
        let next = format!("{base} ({i}){ext}");
        if !taken.iter().any(|n| n == &next) {
            return Ok(next);
        }
    }
    Ok(name.to_string())
}

const WRITE_CHUNK: usize = 500;

pub fn mark_expired(store: &Store, ids: &[String], at_ms: i64) -> Result<(), WriteError> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut conn = store.connect()?;
    conn.begin()?;
    let res = (|| -> Result<(), WriteError> {
        for part in ids.chunks(WRITE_CHUNK) {
            match &mut conn {
                Conn::Sqlite { conn, .. } => {
                    let ph = vec!["?"; part.len()].join(",");
                    let sql = format!("update oq_files set deleted_at = ?, deleted_reason = 'retention' where id in ({ph})");
                    let mut params: Vec<SqlValue> = vec![SqlValue::Integer(at_ms)];
                    params.extend(part.iter().map(|id| SqlValue::Text(id.clone())));
                    conn.execute(&sql, rusqlite::params_from_iter(params)).map_err(db_err)?;
                }
                Conn::Pg { client, .. } => {
                    let ph = (2..=part.len() + 1).map(|i| format!("${i}")).collect::<Vec<_>>().join(",");
                    let sql = format!("update oq.files set deleted_at = $1, deleted_reason = 'retention' where id in ({ph})");
                    let mut params: Vec<Box<dyn postgres::types::ToSql + Sync>> = vec![Box::new(at_ms)];
                    for id in part {
                        params.push(Box::new(id.clone()));
                    }
                    let pref: Vec<&(dyn postgres::types::ToSql + Sync)> = params.iter().map(|p| p.as_ref()).collect();
                    client.execute(&sql, &pref).map_err(db_err)?;
                }
            }
        }
        Ok(())
    })();
    match res {
        Ok(()) => {
            conn.commit()?;
            bump_epoch();
            Ok(())
        }
        Err(e) => {
            conn.rollback();
            Err(e)
        }
    }
}

pub fn delete_file_row(store: &Store, id: &str) -> Result<bool, WriteError> {
    let ids = delete_rows(store, &[id.to_string()])?;
    Ok(!ids.is_empty())
}

pub fn delete_item_file_rows(store: &Store, item_id: &str) -> Result<Vec<String>, WriteError> {
    let mut conn = store.connect()?;
    conn.begin()?;
    let res = (|| -> Result<Vec<String>, WriteError> {
        match &mut conn {
            Conn::Sqlite { conn, .. } => {
                let mut stmt = conn.prepare("select id from oq_files where item_id = ?1").map_err(db_err)?;
                let ids: Vec<String> = stmt
                    .query_map([item_id], |r| r.get::<_, String>(0))
                    .map_err(db_err)?
                    .filter_map(Result::ok)
                    .collect();
                conn.execute("delete from oq_files where item_id = ?1", [item_id]).map_err(db_err)?;
                Ok(ids)
            }
            Conn::Pg { client, .. } => {
                let rows = client.query("delete from oq.files where item_id = $1 returning id", &[&item_id]).map_err(db_err)?;
                Ok(rows.iter().map(|r| r.get::<_, String>(0)).collect())
            }
        }
    })();
    match res {
        Ok(ids) => {
            conn.commit()?;
            if !ids.is_empty() {
                bump_epoch();
            }
            Ok(ids)
        }
        Err(e) => {
            conn.rollback();
            Err(e)
        }
    }
}

pub fn delete_rows(store: &Store, ids: &[String]) -> Result<Vec<String>, WriteError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut conn = store.connect()?;
    conn.begin()?;
    let res = (|| -> Result<Vec<String>, WriteError> {
        let mut deleted = Vec::new();
        for part in ids.chunks(WRITE_CHUNK) {
            match &mut conn {
                Conn::Sqlite { conn, .. } => {
                    for id in part {
                        let n = conn.execute("delete from oq_files where id = ?1", [id]).map_err(db_err)?;
                        if n > 0 {
                            deleted.push(id.clone());
                        }
                    }
                }
                Conn::Pg { client, .. } => {
                    let ph = (1..=part.len()).map(|i| format!("${i}")).collect::<Vec<_>>().join(",");
                    let sql = format!("delete from oq.files where id in ({ph}) returning id");
                    let params: Vec<&(dyn postgres::types::ToSql + Sync)> = part.iter().map(|id| id as &(dyn postgres::types::ToSql + Sync)).collect();
                    let rows = client.query(&sql, &params).map_err(db_err)?;
                    for r in rows {
                        deleted.push(r.get::<_, String>(0));
                    }
                }
            }
        }
        Ok(deleted)
    })();
    match res {
        Ok(ids) => {
            conn.commit()?;
            if !ids.is_empty() {
                bump_epoch();
            }
            Ok(ids)
        }
        Err(e) => {
            conn.rollback();
            Err(e)
        }
    }
}

/// Отпечаток таблицы вложений одним проходом: меняется при любой вставке, удалении и надгробии.
pub fn files_fingerprint(store: &Store) -> Result<(i64, i64, i64, i64), WriteError> {
    let mut conn = store.connect_ro()?;
    match &mut conn {
        Conn::Sqlite { conn, .. } => conn
            .query_row(
                "select count(*), coalesce(sum(size), 0), coalesce(max(created_at), 0), coalesce(max(deleted_at), 0) from oq_files",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(db_err),
        Conn::Pg { client, .. } => {
            let r = client
                .query_one(
                    "select count(*), coalesce(sum(size), 0)::bigint, coalesce(max(created_at), 0), coalesce(max(deleted_at), 0) from oq.files",
                    &[],
                )
                .map_err(db_err)?;
            Ok((r.get(0), r.get(1), r.get(2), r.get(3)))
        }
    }
}

pub fn used_bytes(store: &Store) -> Result<i64, WriteError> {
    let mut conn = store.connect_ro()?;
    match &mut conn {
        Conn::Sqlite { conn, .. } => conn
            .query_row("select coalesce(sum(size), 0) from oq_files where deleted_at is null", [], |r| r.get(0))
            .map_err(db_err),
        Conn::Pg { client, .. } => {
            let r = client
                .query_one("select coalesce(sum(size), 0)::bigint from oq.files where deleted_at is null", &[])
                .map_err(db_err)?;
            Ok(r.get(0))
        }
    }
}

/// Для уборки: все строки, страницами по 500.
pub fn all_file_rows(store: &Store, after_id: &str) -> Result<Vec<FileRow>, WriteError> {
    let mut conn = store.connect_ro()?;
    match &mut conn {
        Conn::Sqlite { conn, .. } => {
            let sql = format!("select {COLS} from oq_files where id > ?1 order by id asc limit 500");
            let mut stmt = conn.prepare(&sql).map_err(db_err)?;
            let rows = stmt.query_map([after_id], row_from_sqlite).map_err(db_err)?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r.map_err(db_err)?);
            }
            Ok(out)
        }
        Conn::Pg { client, .. } => {
            let sql = format!("select {COLS} from oq.files where id > $1 order by id asc limit 500");
            let rows = client.query(&sql, &[&after_id]).map_err(db_err)?;
            Ok(rows.iter().map(row_from_pg).collect())
        }
    }
}

/// Документы коллекции для уборки: id → (updated_at, data). Ошибка чтения — Err, а не пустая карта:
/// иначе вызывающий примет живые документы за отсутствующие.
pub fn load_docs(store: &Store, collection: &str, ids: &[String]) -> Result<HashMap<String, (i64, Value)>, WriteError> {
    let mut out = HashMap::new();
    let mut conn = store.connect_ro()?;
    for chunk in ids.chunks(200) {
        match &mut conn {
            Conn::Sqlite { conn, .. } => {
                let ph = vec!["?"; chunk.len()].join(",");
                let sql = format!(
                    "select id, updated_at, data_json from oq_docs where collection = ? and id in ({ph})"
                );
                let mut stmt = conn.prepare(&sql).map_err(db_err)?;
                let mut params: Vec<SqlValue> = vec![SqlValue::Text(collection.to_string())];
                params.extend(chunk.iter().map(|id| SqlValue::Text(id.clone())));
                let mut rows = stmt
                    .query_map(rusqlite::params_from_iter(params), |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?))
                    })
                    .map_err(db_err)?;
                while let Some(row) = rows.next() {
                    let (id, updated_at, data_json) = row.map_err(db_err)?;
                    let data = serde_json::from_str(&data_json).unwrap_or_else(|_| serde_json::json!({}));
                    out.insert(id, (updated_at, data));
                }
            }
            Conn::Pg { client, .. } => {
                let ph = (2..=chunk.len() + 1).map(|i| format!("${i}")).collect::<Vec<_>>().join(",");
                let sql = format!("select id, updated_at, data_json from oq.docs where collection = $1 and id in ({ph})");
                let mut params: Vec<Box<dyn postgres::types::ToSql + Sync>> = vec![Box::new(collection.to_string())];
                for id in chunk {
                    params.push(Box::new(id.clone()));
                }
                let pref: Vec<&(dyn postgres::types::ToSql + Sync)> = params.iter().map(|p| p.as_ref()).collect();
                let rows = client.query(&sql, &pref).map_err(db_err)?;
                for r in rows {
                    let id: String = r.get(0);
                    let updated_at: i64 = r.get(1);
                    let data_json: String = r.get(2);
                    let data = serde_json::from_str(&data_json).unwrap_or_else(|_| serde_json::json!({}));
                    out.insert(id, (updated_at, data));
                }
            }
        }
    }
    Ok(out)
}

/// Для сводки: пункты и их продукты (только чтение) — не используется напрямую, но удобно в тестах.
pub fn products_of_items(store: &Store) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Ok(mut conn) = store.connect_ro() else { return out };
    match &mut conn {
        Conn::Sqlite { conn, .. } => {
            if let Ok(mut stmt) = conn.prepare("select id, product from oq_docs where collection = 'items'") {
                if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                    for (id, p) in rows.flatten() {
                        out.insert(id, p);
                    }
                }
            }
        }
        Conn::Pg { client, .. } => {
            if let Ok(rows) = client.query("select id, product from oq.docs where collection = 'items'", &[]) {
                for r in rows {
                    out.insert(r.get::<_, String>(0), r.get::<_, String>(1));
                }
            }
        }
    }
    out
}
