//! Чтение очереди: списки с потолками 10k/16МБ, ETag, ?open=1, дельта /changes, история, PR.

use crate::rules::{idempotent_item_data, oq_item_state, unpack_b64, ItemState};
use crate::store::{Conn, DocRow, Store, Vis};
use crate::write::WriteError;
use regex::Regex;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};

const LIST_MAX: usize = 10_000;
const LIST_BYTES: usize = 16 * 1024 * 1024;
const CHANGES_DOCS: usize = 500;
const CHANGES_EVENTS: i64 = 20_000;
const DEFAULT_PRODUCT: &str = "hr-helper";

pub struct DocList {
    pub docs: Vec<Value>,
    pub capped: Option<(usize, usize)>,
}

impl DocList {
    pub fn body(&self) -> Value {
        match &self.capped {
            Some((total, limit)) => json!({"docs": self.docs, "truncated": true, "total": total, "limit": limit}),
            None => json!({"docs": self.docs}),
        }
    }
}

fn parse_doc(collection: &str, id: &str, row: &DocRow) -> Value {
    let data: Value = serde_json::from_str(&row.data_json).unwrap_or(Value::Null);
    let data = if collection == "items" {
        idempotent_item_data(&unpack_b64(&data))
    } else {
        data
    };
    json!({
        "id": id,
        "data": data,
        "version": row.version,
        "updatedAt": row.updated_at,
        "createdAt": row.created_at,
        "product": row.product,
    })
}

fn vis_clause_sqlite(vis: &Vis, col: &str, start: usize) -> (String, Vec<String>) {
    match vis {
        Vis::All => (String::new(), vec![]),
        Vis::Of(list) => {
            if list.is_empty() {
                return (" and 1=0".into(), vec![]);
            }
            let ph: Vec<String> = (0..list.len()).map(|i| format!("?{}", start + i)).collect();
            (format!(" and {col} in ({})", ph.join(",")), list.clone())
        }
    }
}

fn vis_clause_pg(vis: &Vis, col: &str, start: usize) -> (String, Vec<String>) {
    match vis {
        Vis::All => (String::new(), vec![]),
        Vis::Of(list) => {
            if list.is_empty() {
                return (" and false".into(), vec![]);
            }
            let ph: Vec<String> = (0..list.len()).map(|i| format!("${}", start + i)).collect();
            (format!(" and {col} in ({})", ph.join(",")), list.clone())
        }
    }
}

/// Все видимые документы коллекции в порядке updated_at desc, id desc.
fn all_docs(conn: &mut Conn, collection: &str, vis: &Vis) -> Result<Vec<(String, DocRow)>, WriteError> {
    let mut out: Vec<(String, DocRow)> = Vec::new();
    match conn {
        Conn::Sqlite { conn, .. } => {
            let (clause, vparams) = vis_clause_sqlite(vis, "product", 2);
            let sql = format!(
                "select id, data_json, version, created_at, updated_at, product from oq_docs where collection = ?1{clause} order by updated_at desc, id desc"
            );
            let mut stmt = conn.prepare(&sql).map_err(|e| WriteError::internal(format!("db: {e}")))?;
            let mut params: Vec<rusqlite::types::Value> = vec![rusqlite::types::Value::Text(collection.to_string())];
            params.extend(vparams.into_iter().map(rusqlite::types::Value::Text));
            let rows = stmt
                .query_map(rusqlite::params_from_iter(params), |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        DocRow {
                            data_json: r.get(1)?,
                            version: r.get(2)?,
                            created_at: r.get(3)?,
                            updated_at: r.get(4)?,
                            product: r.get(5)?,
                        },
                    ))
                })
                .map_err(|e| WriteError::internal(format!("db: {e}")))?;
            for row in rows.flatten() {
                out.push(row);
            }
        }
        Conn::Pg { client, .. } => {
            let (clause, vparams) = vis_clause_pg(vis, "product", 2);
            let sql = format!(
                "select id, data_json, version, created_at, updated_at, product from oq.docs where collection = $1{clause} order by updated_at desc, id desc"
            );
            let mut params: Vec<&(dyn postgres::types::ToSql + Sync)> = vec![&collection];
            for p in &vparams {
                params.push(p);
            }
            let rows = client.query(&sql, &params).map_err(|e| WriteError::internal(format!("pg: {e}")))?;
            for r in rows {
                out.push((
                    r.get(0),
                    DocRow {
                        data_json: r.get(1),
                        version: r.get::<_, i32>(2) as i64,
                        created_at: r.get(3),
                        updated_at: r.get(4),
                        product: r.get(5),
                    },
                ));
            }
        }
    }
    Ok(out)
}

pub fn list_docs(store: &Store, collection: &str, vis: &Vis) -> Result<DocList, WriteError> {
    let mut conn = store.connect_ro()?;
    let rows = all_docs(&mut conn, collection, vis)?;
    let total = rows.len();
    let mut docs = Vec::new();
    let mut bytes = 0usize;
    for (id, row) in rows.iter() {
        if docs.len() >= LIST_MAX {
            break;
        }
        let size = row.data_json.len();
        if bytes + size > LIST_BYTES && !docs.is_empty() {
            break;
        }
        bytes += size;
        docs.push(parse_doc(collection, id, row));
    }
    let capped = if total > docs.len() { Some((total, docs.len())) } else { None };
    Ok(DocList { docs, capped })
}

pub fn get_doc(store: &Store, collection: &str, id: &str, vis: &Vis) -> Result<Option<Value>, WriteError> {
    let mut conn = store.connect_ro()?;
    let row = conn.doc(collection, id)?;
    Ok(row.filter(|r| vis.can_see(&r.product)).map(|r| parse_doc(collection, id, &r)))
}

fn counts(store: &Store, collection: &str, vis: &Vis) -> Result<(i64, i64, i64), WriteError> {
    let mut conn = store.connect_ro()?;
    match &mut conn {
        Conn::Sqlite { conn, .. } => {
            let (clause, vparams) = vis_clause_sqlite(vis, "product", 2);
            let sql = format!("select count(*), coalesce(max(updated_at), 0), coalesce(sum(version), 0) from oq_docs where collection = ?1{clause}");
            let mut stmt = conn.prepare(&sql).map_err(|e| WriteError::internal(format!("db: {e}")))?;
            let mut params: Vec<rusqlite::types::Value> = vec![rusqlite::types::Value::Text(collection.to_string())];
            params.extend(vparams.into_iter().map(rusqlite::types::Value::Text));
            stmt.query_row(rusqlite::params_from_iter(params), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .map_err(|e| WriteError::internal(format!("db: {e}")))
        }
        Conn::Pg { client, .. } => {
            let (clause, vparams) = vis_clause_pg(vis, "product", 2);
            let sql = format!("select count(*), coalesce(max(updated_at), 0), coalesce(sum(version), 0) from oq.docs where collection = $1{clause}");
            let mut params: Vec<&(dyn postgres::types::ToSql + Sync)> = vec![&collection];
            for p in &vparams {
                params.push(p);
            }
            let row = client.query_one(&sql, &params).map_err(|e| WriteError::internal(format!("pg: {e}")))?;
            Ok((row.get(0), row.get(1), row.get(2)))
        }
    }
}

fn sha1_hex(s: &str) -> String {
    hex::encode(Sha1::digest(s.as_bytes()))
}

pub fn collection_tag(store: &Store, collection: &str, vis: &Vis) -> Result<String, WriteError> {
    let (n, last, v) = counts(store, collection, vis)?;
    let key = format!("{collection}:{}:{LIST_MAX}:{LIST_BYTES}:{n}:{last}:{v}", vis.key());
    Ok(format!("W/\"{}\"", &sha1_hex(&key)[..20]))
}

pub fn open_items_tag(store: &Store, vis: &Vis) -> Result<String, WriteError> {
    let items = collection_tag(store, "items", vis)?;
    let checks = collection_tag(store, "checks", vis)?;
    Ok(format!("W/\"{}\"", &sha1_hex(&format!("open:{items}:{checks}"))[..20]))
}

pub fn list_open_items(store: &Store, vis: &Vis) -> Result<DocList, WriteError> {
    let list = list_docs(store, "items", vis)?;
    let checks = list_docs(store, "checks", vis)?;
    let mut answers: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for c in &checks.docs {
        if let Some(id) = c.get("id").and_then(Value::as_str) {
            if let Some(data) = c.get("data") {
                answers.insert(id.to_string(), data.clone());
            }
        }
    }
    let docs: Vec<Value> = list
        .docs
        .into_iter()
        .filter(|d| d.get("data").and_then(|x| x.get("archived")).and_then(Value::as_bool) != Some(true))
        .filter(|d| {
            let id = d.get("id").and_then(Value::as_str).unwrap_or("");
            let kind = d.get("data").and_then(|x| x.get("kind")).and_then(Value::as_str);
            oq_item_state(kind, answers.get(id)) != ItemState::Done
        })
        .collect();
    Ok(DocList { docs, capped: list.capped })
}

/// Список для страницы /queue: архивные не отдаются, а у закрытых пунктов сняты тяжёлые поля тела
/// (body, cmd, after, ссылки, grilling) — на странице тело закрытого пункта не показывается. Полный документ
/// по-прежнему отдаёт GET /db/items/:id (страница догружает его при переоткрытии пункта).
pub fn list_items_lean(store: &Store, vis: &Vis) -> Result<DocList, WriteError> {
    let list = list_docs(store, "items", vis)?;
    let checks = list_docs(store, "checks", vis)?;
    let mut answers: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for c in &checks.docs {
        if let Some(id) = c.get("id").and_then(Value::as_str) {
            if let Some(data) = c.get("data") {
                answers.insert(id.to_string(), data.clone());
            }
        }
    }
    const HEAVY: [&str; 7] = ["body", "cmd", "cmd2", "after", "after2", "links", "prototypes"];
    let docs: Vec<Value> = list
        .docs
        .into_iter()
        .filter(|d| d.get("data").and_then(|x| x.get("archived")).and_then(Value::as_bool) != Some(true))
        .map(|mut d| {
            let id = d.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let kind = d.get("data").and_then(|x| x.get("kind")).and_then(Value::as_str).map(str::to_string);
            if oq_item_state(kind.as_deref(), answers.get(&id)) == ItemState::Done {
                if let Some(obj) = d.get_mut("data").and_then(Value::as_object_mut) {
                    for k in HEAVY {
                        obj.remove(k);
                    }
                    obj.insert("lean".to_string(), Value::Bool(true));
                }
            }
            d
        })
        .collect();
    Ok(DocList { docs, capped: list.capped })
}

/// Поколение базы для курсора: хэш применённых миграций SQLite (+ колонок схемы oq в Postgres).
pub fn cursor_epoch(store: &Store) -> Result<String, WriteError> {
    let mut h = String::new();
    if let Ok(conn) = store.sqlite_token_conn() {
        let row: Result<String, _> = conn.query_row(
            "select coalesce(group_concat(hash, ''), '') from (select hash from __drizzle_migrations order by hash)",
            [],
            |r| r.get(0),
        );
        if let Ok(v) = row {
            h = sha1_hex(&v);
        } else {
            h = sha1_hex("");
        }
    } else {
        h = sha1_hex("");
    }
    if store.is_pg() {
        let mut conn = store.connect_ro()?;
        if let Conn::Pg { client, .. } = &mut conn {
            let row = client
                .query_one(
                    "select coalesce(string_agg(c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' order by c.relname, a.attname), '') from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'oq' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped",
                    &[],
                )
                .map_err(|e| WriteError::internal(format!("pg: {e}")))?;
            let s: String = row.get(0);
            h = sha1_hex(&format!("{h}|pg:{s}"));
        }
    }
    Ok(h[..10.min(h.len())].to_string())
}

pub fn event_cursor(store: &Store) -> Result<i64, WriteError> {
    let mut conn = store.connect_ro()?;
    conn.max_event_id()
}

pub fn cursor_of(id: i64, epoch: &str) -> String {
    format!("{epoch}.{id}")
}

pub fn lists_with_cursor(store: &Store, cols: &[String], vis: &Vis) -> Result<Value, WriteError> {
    let cursor = cursor_of(event_cursor(store)?, &cursor_epoch(store)?);
    let mut collections = serde_json::Map::new();
    for col in cols {
        let list = list_docs(store, col, vis)?;
        collections.insert(col.clone(), list.body());
    }
    Ok(json!({"full": true, "cursor": cursor, "collections": Value::Object(collections)}))
}

pub enum Changes {
    Delta(Value),
    Resync(String),
}

pub fn changes_since(store: &Store, cols: &[String], vis: &Vis, cursor: &str) -> Result<Changes, WriteError> {
    let re = Regex::new(r"^[0-9a-z]{1,12}\.\d{1,15}$").unwrap();
    let epoch_now = cursor_epoch(store)?;
    let (epoch, raw) = {
        let mut it = cursor.splitn(2, '.');
        (it.next().unwrap_or("").to_string(), it.next().unwrap_or("").to_string())
    };
    if !re.is_match(cursor) || epoch != epoch_now {
        return Ok(Changes::Resync("база обновлена миграцией после курсора — нужен полный список".into()));
    }
    let since: i64 = raw.parse().unwrap_or(0);
    let cur = event_cursor(store)?;
    if since > cur {
        return Ok(Changes::Resync("курсор новее журнала — база сменилась, нужен полный список".into()));
    }
    if cur - since > CHANGES_EVENTS {
        return Ok(Changes::Resync(format!("после курсора больше {CHANGES_EVENTS} событий журнала")));
    }
    let mut changes: serde_json::Map<String, Value> = serde_json::Map::new();
    for col in cols {
        changes.insert(col.clone(), json!({"docs": [], "removed": []}));
    }
    if vis.is_empty() {
        return Ok(Changes::Delta(json!({"cursor": cursor_of(cur, &epoch_now), "changes": Value::Object(changes)})));
    }
    let mut conn = store.connect_ro()?;
    let mut rows: Vec<(String, String)> = Vec::new();
    match &mut conn {
        Conn::Sqlite { conn, .. } => {
            let (clause, vparams) = vis_clause_sqlite(vis, "coalesce(product, 'hr-helper')", 3 + cols.len());
            let col_ph: Vec<String> = (0..cols.len()).map(|i| format!("?{}", 3 + i)).collect();
            let sql = format!(
                "select distinct collection, doc_id from oq_events where id > ?1 and id <= ?2 and collection in ({}){clause} limit {}",
                col_ph.join(","),
                CHANGES_DOCS + 1
            );
            let mut stmt = conn.prepare(&sql).map_err(|e| WriteError::internal(format!("db: {e}")))?;
            let mut params: Vec<rusqlite::types::Value> = vec![
                rusqlite::types::Value::Integer(since),
                rusqlite::types::Value::Integer(cur),
            ];
            params.extend(cols.iter().cloned().map(rusqlite::types::Value::Text));
            params.extend(vparams.into_iter().map(rusqlite::types::Value::Text));
            let q = stmt
                .query_map(rusqlite::params_from_iter(params), |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| WriteError::internal(format!("db: {e}")))?;
            for row in q.flatten() {
                rows.push(row);
            }
        }
        Conn::Pg { client, .. } => {
            let (clause, vparams) = vis_clause_pg(vis, "coalesce(product, 'hr-helper')", 3 + cols.len());
            let col_ph: Vec<String> = (0..cols.len()).map(|i| format!("${}", 3 + i)).collect();
            let sql = format!(
                "select distinct collection, doc_id from oq.events where id > $1 and id <= $2 and collection in ({}){clause} limit {}",
                col_ph.join(","),
                CHANGES_DOCS + 1
            );
            let mut params: Vec<&(dyn postgres::types::ToSql + Sync)> = vec![&since, &cur];
            for c in cols {
                params.push(c);
            }
            for p in &vparams {
                params.push(p);
            }
            let q = client.query(&sql, &params).map_err(|e| WriteError::internal(format!("pg: {e}")))?;
            for r in q {
                rows.push((r.get(0), r.get(1)));
            }
        }
    }
    if rows.len() > CHANGES_DOCS {
        return Ok(Changes::Resync(format!("после курсора изменено больше {CHANGES_DOCS} документов")));
    }
    for col in cols {
        let ids: Vec<String> = rows.iter().filter(|(c, _)| c == col).map(|(_, id)| id.clone()).collect();
        if ids.is_empty() {
            continue;
        }
        let mut docs: Vec<Value> = Vec::new();
        let mut present: Vec<String> = Vec::new();
        for id in &ids {
            if let Some(row) = conn.doc(col, id)? {
                if vis.can_see(&row.product) {
                    docs.push(parse_doc(col, id, &row));
                    present.push(id.clone());
                }
            }
        }
        let removed: Vec<String> = ids.iter().filter(|id| !present.contains(id)).cloned().collect();
        changes.insert(col.clone(), json!({"docs": docs, "removed": removed}));
    }
    Ok(Changes::Delta(json!({"cursor": cursor_of(cur, &epoch_now), "changes": Value::Object(changes)})))
}

pub fn doc_history(
    store: &Store,
    collection: &str,
    id: &str,
    vis: &Vis,
    limit: usize,
    before: Option<i64>,
) -> Result<Value, WriteError> {
    let lim = limit.min(100);
    let mut conn = store.connect_ro()?;
    let mut rows: Vec<(i64, i64, String, String, Option<String>)> = Vec::new();
    match &mut conn {
        Conn::Sqlite { conn, .. } => {
            let (clause, vparams) = vis_clause_sqlite(vis, "coalesce(product, 'hr-helper')", 4);
            let before_clause = if before.is_some() { format!(" and id < ?{}", 4 + vparams.len() + 1) } else { String::new() };
            let sql = format!(
                "select id, at, actor, action, after_json from oq_events where collection = ?1 and doc_id = ?2{clause}{before_clause} order by id desc limit {}",
                lim + 1
            );
            let mut stmt = conn.prepare(&sql).map_err(|e| WriteError::internal(format!("db: {e}")))?;
            let mut params: Vec<rusqlite::types::Value> = vec![
                rusqlite::types::Value::Text(collection.into()),
                rusqlite::types::Value::Text(id.into()),
            ];
            params.extend(vparams.into_iter().map(rusqlite::types::Value::Text));
            if let Some(b) = before {
                params.push(rusqlite::types::Value::Integer(b));
            }
            let q = stmt
                .query_map(rusqlite::params_from_iter(params), |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|e| WriteError::internal(format!("db: {e}")))?;
            for row in q.flatten() {
                rows.push(row);
            }
        }
        Conn::Pg { client, .. } => {
            let (clause, vparams) = vis_clause_pg(vis, "coalesce(product, 'hr-helper')", 3);
            let mut idx = 3 + vparams.len();
            let before_clause = if before.is_some() {
                idx += 1;
                format!(" and id < ${idx}")
            } else {
                String::new()
            };
            let sql = format!(
                "select id, at, actor, action, after_json from oq.events where collection = $1 and doc_id = $2{clause}{before_clause} order by id desc limit {}",
                lim + 1
            );
            let mut params: Vec<&(dyn postgres::types::ToSql + Sync)> = vec![&collection, &id];
            for p in &vparams {
                params.push(p);
            }
            let bval: i64 = before.unwrap_or(0);
            if before.is_some() {
                params.push(&bval);
            }
            let q = client.query(&sql, &params).map_err(|e| WriteError::internal(format!("pg: {e}")))?;
            for r in q {
                rows.push((r.get(0), r.get(1), r.get(2), r.get(3), r.get(4)));
            }
        }
    }
    let more = rows.len() > lim;
    let beyond = if more { rows.get(lim).cloned() } else { None };
    let page: Vec<_> = rows.into_iter().take(lim).collect();
    let parse_after = |raw: &Option<String>| -> Value {
        match raw {
            Some(s) => serde_json::from_str(s).unwrap_or_else(|_| {
                json!({"truncated": true, "head": s.chars().take(8000).collect::<String>()})
            }),
            None => Value::Null,
        }
    };
    let mut seen = std::collections::HashSet::new();
    let mut events: Vec<Value> = Vec::new();
    for (_, at, actor, action, after_json) in &page {
        if action == "product" {
            let key = format!("{at}|{actor}|{}", after_json.clone().unwrap_or_default());
            if !seen.insert(key) {
                continue;
            }
        }
        events.push(json!({"at": at, "actor": actor, "action": action, "after": parse_after(after_json)}));
    }
    let mut out = serde_json::Map::new();
    out.insert("events".into(), Value::Array(events));
    out.insert("more".into(), Value::Bool(more));
    if more {
        if let Some(last) = page.last() {
            out.insert("nextId".into(), json!(last.0));
        }
    }
    if let Some(b) = &beyond {
        out.insert("olderAfter".into(), parse_after(&b.4));
        out.insert("olderAction".into(), json!(b.3));
    }
    Ok(Value::Object(out))
}

pub fn products_json(store: &Store, vis: &Vis) -> Value {
    let products: Vec<Value> = store
        .list_products()
        .into_iter()
        .filter(|p| vis.can_see(p))
        .map(|slug| json!({"slug": slug, "name": slug, "boards": []}))
        .collect();
    json!({"default": DEFAULT_PRODUCT, "products": products})
}
