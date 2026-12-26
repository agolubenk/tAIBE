use crate::{can_see, can_write, list_products, Actor};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::{json, Map, Value};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_DOC_BYTES: usize = 96 * 1024;
const OWNER_FIELDS: &[&str] = &["done", "choice", "note", "dates", "answers", "at", "clarify", "clarifyLog"];
const AGENT_FIELDS: &[&str] = &["agentStatus", "agentNote", "agentBy", "agentAt", "blockedAt"];
const SERVER_CHECK_FIELDS: &[&str] = &["agentAt", "ownerAt", "blockedAt", "answerCmdHash", "cmdChangedAt"];
const CHECK_KEYS: &[&str] = &[
    "done", "choice", "note", "clarify", "clarifyLog", "dates", "at", "agentStatus", "agentNote", "agentBy",
    "agentAt", "ownerAt", "blockedAt", "answerCmdHash", "cmdChangedAt", "answers", "assessment",
];
const AGENT_STATUSES: &[&str] = &["taken", "doing", "blocked", "done", "planned"];
const DEFAULT_PRODUCT: &str = "hr-helper";

#[derive(Debug)]
pub struct WriteError {
    pub status: u16,
    pub message: String,
}

impl WriteError {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
}

#[derive(Clone)]
struct DocRow {
    data_json: String,
    version: i64,
    created_at: i64,
    product: String,
}


fn millis() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn iso(at: i64) -> String {
    chrono::DateTime::<Utc>::from_timestamp_millis(at)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn doc_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '~' | ':' | '@' | '+' | '-'))
}

fn is_object(v: &Value) -> bool {
    v.is_object()
}

fn object_map(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn product_for_new(actor: &Actor, id: &str, all: &[String]) -> Result<String, WriteError> {
    let plan = if let Some(focus) = id.strip_prefix("focus-") {
        all.iter().find(|p| p.as_str() == focus).cloned()
    } else if id.starts_with("w-") {
        all.iter()
            .filter(|p| p.as_str() != DEFAULT_PRODUCT && id.starts_with(&format!("w-{p}-")))
            .max_by_key(|p| p.len())
            .cloned()
    } else {
        None
    };
    let namespace = plan
        .or_else(|| {
            all.iter()
                .filter(|p| p.as_str() != DEFAULT_PRODUCT && id.starts_with(&format!("{p}-")))
                .max_by_key(|p| p.len())
                .cloned()
        })
        .unwrap_or_else(|| DEFAULT_PRODUCT.to_string());
    if !can_see(actor, &namespace) {
        return Err(WriteError::new(404, "Нет такого документа"));
    }
    Ok(namespace)
}

fn select_doc(tx: &Transaction<'_>, collection: &str, id: &str) -> Result<Option<DocRow>, WriteError> {
    tx.query_row(
        "select data_json, version, created_at, product from oq_docs where collection = ?1 and id = ?2 limit 1",
        params![collection, id],
        |r| Ok(DocRow { data_json: r.get(0)?, version: r.get(1)?, created_at: r.get(2)?, product: r.get(3)? }),
    )
    .optional()
    .map_err(|e| WriteError::new(500, format!("db: {e}")))
}

fn data_of(row: &DocRow) -> Result<Value, WriteError> {
    serde_json::from_str(&row.data_json).map_err(|e| WriteError::new(500, format!("data_json: {e}")))
}

fn changed_keys(before: &Value, after: &Value) -> Vec<String> {
    let a = object_map(before);
    let b = object_map(after);
    let mut keys: Vec<String> = a.keys().chain(b.keys()).cloned().collect();
    keys.sort();
    keys.dedup();
    keys.into_iter().filter(|k| a.get(k) != b.get(k)).collect()
}

fn answered(q: &Value, a: Option<&Value>) -> bool {
    let Some(a) = a else { return false };
    let option = str_field(a, "option");
    let text = str_field(a, "text").unwrap_or("");
    if option == Some("__custom") || (option.is_none() && !text.trim().is_empty()) {
        return !text.trim().is_empty();
    }
    let Some(option) = option else { return false };
    q.get("options")
        .and_then(Value::as_array)
        .map(|opts| opts.iter().any(|o| str_field(o, "id") == Some(option)))
        .unwrap_or(false)
}

fn assess_grilling(spec: &Value, answers: &Value, at: &str) -> Value {
    let mut issues: Vec<String> = Vec::new();
    let questions = spec.get("questions").and_then(Value::as_array).cloned().unwrap_or_default();
    for q in &questions {
        let qid = str_field(q, "id").unwrap_or("");
        if !answered(q, answers.get(qid)) {
            issues.push(format!("Вопрос «{}»: нет ответа", str_field(q, "title").unwrap_or("")));
        }
    }
    if let Some(conflicts) = spec.get("conflicts").and_then(Value::as_array) {
        for c in conflicts {
            let a = c.get("a");
            let b = c.get("b");
            let aq = a.and_then(|x| str_field(x, "q")).unwrap_or("");
            let bq = b.and_then(|x| str_field(x, "q")).unwrap_or("");
            let av = answers.get(aq);
            let bv = answers.get(bq);
            let a_ok = av.map(|v| a.and_then(|x| str_field(x, "option")).map_or(true, |opt| str_field(v, "option") == Some(opt))).unwrap_or(false);
            let b_ok = bv.map(|v| b.and_then(|x| str_field(x, "option")).map_or(true, |opt| str_field(v, "option") == Some(opt))).unwrap_or(false);
            if a_ok && b_ok {
                issues.push(str_field(c, "message").unwrap_or("Ответы противоречат друг другу").to_string());
            }
        }
    }
    json!({
        "ok": issues.is_empty(),
        "issues": issues,
        "summary": if issues.is_empty() { "Противоречий не найдено" } else { "Есть расхождения" },
        "at": at,
    })
}

fn parse_ts(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

fn reblocks_after_answer(before: &Value, data: &Value) -> bool {
    if str_field(data, "agentStatus") != Some("blocked") {
        return false;
    }
    let Some(owner_at) = str_field(before, "ownerAt").and_then(parse_ts) else { return false };
    match str_field(before, "blockedAt") {
        None => true,
        Some(blocked_at) => parse_ts(blocked_at).is_some_and(|b| owner_at > b),
    }
}

fn stamp_check(merged: &mut Map<String, Value>, before: Option<&Value>, data: &Value, owner: bool, merge: bool, at_iso: &str) {
    for key in ["ownerAt", "blockedAt"] {
        match before.and_then(|b| b.get(key)) {
            Some(v) if !v.is_null() => { merged.insert(key.into(), v.clone()); }
            _ => { merged.remove(key); }
        }
    }
    if owner && !merge {
        if let Some(b) = before {
            for key in AGENT_FIELDS {
                if let Some(v) = b.get(*key) {
                    if !data.as_object().map(|d| d.contains_key(*key)).unwrap_or(false) {
                        merged.insert((*key).into(), v.clone());
                    }
                }
            }
        }
    }
    if owner && OWNER_FIELDS.iter().any(|k| data.get(*k).is_some()) {
        merged.insert("ownerAt".into(), Value::String(at_iso.into()));
    }
    if !owner {
        merged.insert("agentAt".into(), Value::String(at_iso.into()));
        let blocked = merged.get("agentStatus").and_then(Value::as_str) == Some("blocked");
        let was_blocked = before.and_then(|b| b.get("agentStatus")).and_then(Value::as_str) == Some("blocked");
        let reblocks = before.map(|b| reblocks_after_answer(b, data)).unwrap_or(false);
        if blocked && (!was_blocked || reblocks) {
            merged.insert("blockedAt".into(), Value::String(at_iso.into()));
        }
    }
}

fn check_schema(data: &Value) -> Result<(), WriteError> {
    let obj = data.as_object().ok_or_else(|| WriteError::new(422, "checks — объект"))?;
    for key in obj.keys() {
        if !CHECK_KEYS.contains(&key.as_str()) {
            return Err(WriteError::new(422, format!("Неверный документ: {key}: неизвестное поле")));
        }
    }
    if let Some(v) = obj.get("done") {
        if !v.is_boolean() { return Err(WriteError::new(422, "done — boolean")); }
    }
    if let Some(v) = obj.get("clarify") {
        if !v.is_boolean() { return Err(WriteError::new(422, "clarify — boolean")); }
    }
    if let Some(v) = obj.get("agentStatus") {
        let Some(s) = v.as_str() else { return Err(WriteError::new(422, "agentStatus — строка")); };
        if !AGENT_STATUSES.contains(&s) { return Err(WriteError::new(422, "agentStatus: недопустимый статус")); }
    }
    for (key, max) in [("choice", 40usize), ("note", 20_000), ("agentNote", 2_000), ("agentBy", 1000), ("at", 40)] {
        if let Some(v) = obj.get(key) {
            if v.is_null() && key == "choice" { continue; }
            let Some(s) = v.as_str() else { return Err(WriteError::new(422, format!("{key} — строка"))); };
            if s.chars().count() > max { return Err(WriteError::new(422, format!("{key}: длиннее {max}"))); }
        }
    }
    if let Some(v) = obj.get("answers") {
        if !v.is_object() { return Err(WriteError::new(422, "answers — объект")); }
    }
    Ok(())
}

fn item_schema(data: &Value) -> Result<(), WriteError> {
    let obj = data.as_object().ok_or_else(|| WriteError::new(422, "items — объект"))?;
    let Some(kind) = obj.get("kind").and_then(Value::as_str) else {
        return Err(WriteError::new(422, "Неверный документ: kind: обязательное поле"));
    };
    if !matches!(kind, "decision" | "merge" | "server" | "check" | "inbox") {
        return Err(WriteError::new(422, "kind: недопустимый вид пункта"));
    }
    let Some(title) = obj.get("title").and_then(Value::as_str) else {
        return Err(WriteError::new(422, "Неверный документ: title: обязательное поле"));
    };
    if title.is_empty() || title.chars().count() > 300 {
        return Err(WriteError::new(422, "title: от 1 до 300 символов"));
    }
    if kind == "decision" {
        let has_options = obj.get("options").and_then(Value::as_array).map(|a| !a.is_empty()).unwrap_or(false);
        let has_grilling = obj.get("grilling").map(|g| g.is_object()).unwrap_or(false);
        if !has_options && !has_grilling {
            return Err(WriteError::new(422, "У решения должны быть варианты (options) или grilling"));
        }
    }
    if (kind == "inbox") != obj.contains_key("inbox") {
        return Err(WriteError::new(422, "Поле inbox — у пункта kind: inbox, и только у него"));
    }
    Ok(())
}

fn work_schema(_data: &Value) -> Result<(), WriteError> {
    Ok(())
}

fn validate(collection: &str, data: &Value) -> Result<(), WriteError> {
    match collection {
        "checks" => check_schema(data),
        "items" => item_schema(data),
        "work" => work_schema(data),
        _ => Err(WriteError::new(422, "collection must be items|checks|work")),
    }
}

fn authorize(actor: &Actor, collection: &str, before: Option<&Value>, after: &Value, incoming: &Value) -> Result<(), WriteError> {
    let owner = actor.scopes.iter().any(|s| s == "owner");
    if !can_write(actor) {
        return Err(WriteError::new(403, "Нужна область agent"));
    }
    if collection == "checks" {
        let before = before.cloned().unwrap_or_else(|| json!({}));
        let changed = changed_keys(&before, after);
        let owner_change = changed.iter().any(|k| OWNER_FIELDS.contains(&k.as_str()));
        if owner_change && !owner {
            return Err(WriteError::new(403, "Ответ владельца (done, choice, note, at) меняет только владелец; агенту — agentStatus и agentNote"));
        }
        return Ok(());
    }
    if collection == "items" {
        let inbox_after = str_field(after, "kind") == Some("inbox");
        let inbox_before = before.map(|b| str_field(b, "kind") == Some("inbox")).unwrap_or(false);
        if (inbox_after || inbox_before) && !owner {
            return Err(WriteError::new(403, "Входящие (kind: inbox) пишет только владелец через бота; агенту — свой статус в checks (oq_agent_status)"));
        }
    }
    let _ = incoming;
    Ok(())
}

pub fn write_doc(
    path: &str,
    actor: &Actor,
    collection: &str,
    id: &str,
    data: &Value,
    merge: bool,
    if_version: Option<i64>,
    if_answer_at: Option<&str>,
) -> Result<(Value, Value), WriteError> {
    if !matches!(collection, "items" | "checks" | "work") {
        return Err(WriteError::new(422, "collection must be items|checks|work"));
    }
    if !doc_id_ok(id) {
        return Err(WriteError::new(422, "Недопустимый id документа"));
    }
    if !is_object(data) {
        return Err(WriteError::new(422, "data — объект"));
    }
    if !can_write(actor) {
        return Err(WriteError::new(403, "Нужна область agent"));
    }
    let owner = actor.scopes.iter().any(|s| s == "owner");
    let server_only = |k: &str| collection == "checks" && !owner && SERVER_CHECK_FIELDS.contains(&k);
    if merge && !data.as_object().map(|o| o.keys().any(|k| !server_only(k))).unwrap_or(false) {
        return Err(WriteError::new(422, "Пустая правка: нет полей — нечего записывать"));
    }
    if collection == "checks" {
        if let Some(by) = data.get("agentBy") {
            if !by.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false) {
                return Err(WriteError::new(422, "agentBy — имя сессии (линия), не пустое"));
            }
        }
    }

    let all = list_products(path);
    let mut conn = open_rw(path).map_err(|e| WriteError::new(500, e))?;
    let tx = conn.transaction().map_err(|e| WriteError::new(500, format!("db: {e}")))?;
    let row = select_doc(&tx, collection, id)?;
    if let Some(r) = &row {
        if !can_see(actor, &r.product) {
            return Err(WriteError::new(404, "Нет такого документа"));
        }
    }
    let pair = if collection == "checks" {
        select_doc(&tx, "items", id)?
    } else if collection == "items" {
        select_doc(&tx, "checks", id)?
    } else {
        None
    };
    if let Some(p) = &pair {
        if !can_see(actor, &p.product) {
            return Err(WriteError::new(404, "Нет такого документа"));
        }
    }
    if let (Some(r), Some(p)) = (&row, &pair) {
        if r.product != p.product {
            return Err(WriteError::new(409, format!("Ответ и пункт в разных продуктах ({}, {})", r.product, p.product)));
        }
    }
    let product = match &row {
        Some(r) => r.product.clone(),
        None => match &pair {
            Some(p) => p.product.clone(),
            None => product_for_new(actor, id, &all)?,
        },
    };
    let before = row.as_ref().map(data_of).transpose()?;
    let before_obj = before.clone().unwrap_or_else(|| json!({}));
    if let Some(p) = data.get("product") {
        if before_obj.get("product") != Some(p) {
            return Err(WriteError::new(422, "product — не поле документа: продукт нового пункта — пространство его id"));
        }
    }
    if let Some(v) = if_version {
        if v < 0 {
            return Err(WriteError::new(422, "ifVersion должен быть неотрицательным"));
        }
        let current = row.as_ref().map(|r| r.version).unwrap_or(0);
        if current != v {
            return Err(WriteError::new(409, format!("Документ изменился (версия {current}, у вас {v}) — перечитайте и повторите")));
        }
    }
    if collection == "checks" && !merge && !owner {
        return Err(WriteError::new(403, "Агенту по checks — только update полей agentStatus/agentNote"));
    }
    if collection == "checks" && owner {
        if let Some(expected) = if_answer_at {
            let stored = before_obj.get("at").and_then(Value::as_str).unwrap_or("");
            if stored != expected {
                return Err(WriteError::new(409, "Ответ уже изменён в другом месте (другая вкладка, телефон или бот) — показан сохранённый"));
            }
        }
    }

    let now = millis();
    let at_iso = iso(now);
    let mut merged = if merge {
        let mut base = object_map(&before_obj);
        if let Some(incoming) = data.as_object() {
            for (k, v) in incoming {
                if v.is_null() && collection != "checks" {
                    base.remove(k);
                } else {
                    base.insert(k.clone(), v.clone());
                }
            }
        }
        base
    } else {
        data.as_object().cloned().unwrap_or_default()
    };
    if collection != "checks" {
        merged.retain(|_, v| !v.is_null());
    }
    if collection == "checks" {
        for key in ["answerCmdHash", "cmdChangedAt"] {
            match before_obj.get(key) {
                Some(v) => { merged.insert(key.into(), v.clone()); }
                None => { merged.remove(key); }
            }
        }
        stamp_check(&mut merged, before.as_ref(), data, owner, merge, &at_iso);
    }
    if collection == "checks" && owner {
        if let Some(item_data) = pair.as_ref().map(data_of).transpose()? {
            if item_data.get("grilling").is_some() {
                if let Some(answers) = merged.get("answers") {
                    if answers.is_object() {
                        merged.insert("assessment".into(), assess_grilling(item_data.get("grilling").unwrap(), answers, &at_iso));
                    }
                }
            }
        }
    }
    if collection == "work" && owner {
        merged.remove("dueRef");
    }

    let after = Value::Object(merged);
    validate(collection, &after)?;
    let after_json = serde_json::to_string(&after).map_err(|e| WriteError::new(422, format!("json: {e}")))?;
    if after_json.len() > MAX_DOC_BYTES {
        return Err(WriteError::new(422, format!("Документ больше {} КБ", MAX_DOC_BYTES / 1024)));
    }
    authorize(actor, collection, before.as_ref(), &after, data)?;

    let version = row.as_ref().map(|r| r.version).unwrap_or(0) + 1;
    let created_at = row.as_ref().map(|r| r.created_at).unwrap_or(now);
    let action = if merge { "update" } else { "set" };
    if row.is_some() {
        tx.execute(
            "update oq_docs set data_json = ?1, version = ?2, updated_at = ?3, updated_by = ?4 where collection = ?5 and id = ?6",
            params![after_json, version, now, actor.name, collection, id],
        ).map_err(|e| WriteError::new(500, format!("db: {e}")))?;
    } else {
        tx.execute(
            "insert into oq_docs(collection, id, data_json, version, created_at, updated_at, updated_by, product) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![collection, id, after_json, version, created_at, now, actor.name, product],
        ).map_err(|e| WriteError::new(500, format!("db: {e}")))?;
    }
    tx.execute(
        "insert into oq_events(at, actor, collection, doc_id, action, before_json, after_json, product) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![now, actor.name, collection, id, action, row.as_ref().map(|r| r.data_json.clone()), after_json, product],
    ).map_err(|e| WriteError::new(500, format!("db: {e}")))?;
    tx.commit().map_err(|e| WriteError::new(500, format!("db: {e}")))?;

    let doc = json!({
        "id": id,
        "data": after,
        "version": version,
        "updatedAt": now,
        "createdAt": created_at,
        "product": product,
    });
    Ok((doc, json!({"collection": collection, "id": id, "action": action})))
}

pub fn delete_doc(path: &str, actor: &Actor, collection: &str, id: &str) -> Result<Value, WriteError> {
    if !matches!(collection, "items" | "checks" | "work") {
        return Err(WriteError::new(422, "collection must be items|checks|work"));
    }
    if !doc_id_ok(id) {
        return Err(WriteError::new(422, "Недопустимый id документа"));
    }
    if !actor.scopes.iter().any(|s| s == "owner") {
        return Err(WriteError::new(403, "Удаляет только владелец; агенту — archived: true"));
    }
    let mut conn = open_rw(path).map_err(|e| WriteError::new(500, e))?;
    let tx = conn.transaction().map_err(|e| WriteError::new(500, format!("db: {e}")))?;
    let row = select_doc(&tx, collection, id)?.ok_or_else(|| WriteError::new(404, "Нет такого документа"))?;
    if !can_see(actor, &row.product) {
        return Err(WriteError::new(404, "Нет такого документа"));
    }
    let now = millis();
    tx.execute("delete from oq_docs where collection = ?1 and id = ?2", params![collection, id])
        .map_err(|e| WriteError::new(500, format!("db: {e}")))?;
    tx.execute(
        "insert into oq_events(at, actor, collection, doc_id, action, before_json, after_json, product) values (?1, ?2, ?3, ?4, 'delete', ?5, null, ?6)",
        params![now, actor.name, collection, id, row.data_json, row.product],
    ).map_err(|e| WriteError::new(500, format!("db: {e}")))?;
    if collection == "items" {
        if let Some(check) = select_doc(&tx, "checks", id)? {
            let mut data = data_of(&check)?;
            if let Some(obj) = data.as_object_mut() {
                if obj.contains_key("cmdChangedAt") || obj.contains_key("answerCmdHash") {
                    obj.remove("cmdChangedAt");
                    obj.remove("answerCmdHash");
                    let json = serde_json::to_string(&data).map_err(|e| WriteError::new(500, format!("json: {e}")))?;
                    tx.execute(
                        "update oq_docs set data_json = ?1, version = ?2, updated_at = ?3, updated_by = ?4 where collection = 'checks' and id = ?5",
                        params![json, check.version + 1, now, actor.name, id],
                    ).map_err(|e| WriteError::new(500, format!("db: {e}")))?;
                    tx.execute(
                        "insert into oq_events(at, actor, collection, doc_id, action, before_json, after_json, product) values (?1, ?2, 'checks', ?3, 'update', ?4, ?5, ?6)",
                        params![now, actor.name, id, check.data_json, json, check.product],
                    ).map_err(|e| WriteError::new(500, format!("db: {e}")))?;
                }
            }
        }
    }
    tx.commit().map_err(|e| WriteError::new(500, format!("db: {e}")))?;
    Ok(json!({"collection": collection, "id": id, "action": "delete"}))
}

pub fn open_rw(path: &str) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("db: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_millis(5000)).map_err(|e| format!("db: {e}"))?;
    Ok(conn)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn setup() -> String {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("queue-rust-write-test-{n}.db"));
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "create table oq_docs (collection text not null, id text not null, data_json text not null, version integer not null default 1, created_at integer not null, updated_at integer not null, updated_by text not null default '', product text not null default 'hr-helper', primary key(collection,id));
             create table oq_tokens (id integer primary key autoincrement, name text not null, hash text not null unique, scopes text not null, products text not null default '[\"hr-helper\"]', created_at integer, last_used_at integer, revoked_at integer, expires_at integer);
             create table oq_events (id integer primary key autoincrement, at integer not null, actor text not null, collection text not null, doc_id text not null, action text not null, before_json text, after_json text, product text);
             create table oq_products (slug text primary key, name text not null);",
        ).unwrap();
        conn.execute("insert into oq_products(slug, name) values ('hr-helper', 'HR Helper')", []).unwrap();
        conn.execute("insert into oq_products(slug, name) values ('taibe', 'tAIBE')", []).unwrap();
        path.to_string_lossy().to_string()
    }

    fn agent() -> Actor {
        Actor { name: "token:agent".into(), scopes: vec!["agent".into()], products: vec!["hr-helper".into()] }
    }

    fn owner() -> Actor {
        Actor { name: "token:owner".into(), scopes: vec!["owner".into()], products: vec![] }
    }

    #[test]
    fn put_patch_versions_and_events() {
        let path = setup();
        let item = json!({"kind": "decision", "title": "Тест", "options": [{"id": "a", "label": "A"}]});
        let (doc, _) = write_doc(&path, &agent(), "items", "c-test-1", &item, false, Some(0), None).unwrap();
        assert_eq!(doc["version"], 1);
        assert_eq!(doc["product"], "hr-helper");
        let err = write_doc(&path, &agent(), "items", "c-test-1", &json!({"title": "Новое"}), true, Some(0), None).unwrap_err();
        assert_eq!(err.status, 409);
        let (doc2, _) = write_doc(&path, &agent(), "items", "c-test-1", &json!({"title": "Новое"}), true, Some(1), None).unwrap();
        assert_eq!(doc2["version"], 2);
        assert_eq!(doc2["data"]["title"], "Новое");
        let conn = Connection::open(&path).unwrap();
        let events: i64 = conn.query_row("select count(*) from oq_events", [], |r| r.get(0)).unwrap();
        assert_eq!(events, 2);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn only_owner_changes_owner_fields_in_checks() {
        let path = setup();
        let (_, _) = write_doc(&path, &agent(), "checks", "c-test-1", &json!({"agentStatus": "doing"}), true, Some(0), None).unwrap();
        let err = write_doc(&path, &agent(), "checks", "c-test-1", &json!({"done": true}), true, Some(1), None).unwrap_err();
        assert_eq!(err.status, 403);
        let (doc, _) = write_doc(&path, &owner(), "checks", "c-test-1", &json!({"done": true}), true, Some(1), None).unwrap();
        assert_eq!(doc["version"], 2);
        assert!(doc["data"]["ownerAt"].is_string());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn foreign_product_is_not_found() {
        let path = setup();
        let item = json!({"kind": "decision", "title": "Чужой", "options": [{"id": "a", "label": "A"}]});
        let err = write_doc(&path, &agent(), "items", "taibe-1", &item, false, None, None).unwrap_err();
        assert_eq!(err.status, 404);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn grilling_assessment_is_computed_by_server() {
        let path = setup();
        let item = json!({
            "kind": "decision",
            "title": "Grill",
            "grilling": {
                "questions": [{"id": "q1", "title": "Вопрос", "options": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}]}],
                "conflicts": []
            }
        });
        write_doc(&path, &owner(), "items", "c-grill-1", &item, false, None, None).unwrap();
        let (doc, _) = write_doc(&path, &owner(), "checks", "c-grill-1", &json!({"answers": {"q1": {"option": "a"}}}), true, None, None).unwrap();
        assert_eq!(doc["data"]["assessment"]["ok"], true);
        let _ = fs::remove_file(path);
    }
}
