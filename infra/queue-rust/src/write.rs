use crate::rules::{
    cmd_fingerprint, guard_plan_end, idempotent_item_data, move_to_unseen, pack_b64, unpack_b64,
};
use crate::store::{Store, Vis};
use crate::Actor;
use chrono::Utc;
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
const CLAIM_TTL_MS: i64 = 12 * 3600_000;
const CLAIMED: &[&str] = &["taken", "doing"];
const PRODUCT_SLUG_RE: &str = r"^[a-z][a-z0-9-]{1,30}$";

#[derive(Debug)]
pub struct WriteError {
    pub status: u16,
    pub message: String,
}

impl WriteError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self { status: 500, message: message.into() }
    }
    /// Ошибка Postgres: недоступность базы (нет соединения, обрыв, выключение сервера, таймаут) — 503
    /// «повторите позже», как у консоли на Node (`isDbUnavailableError`), а не 500: запрос не сломан.
    pub fn pg(e: impl std::fmt::Display) -> Self {
        let text = e.to_string();
        let low = text.to_lowercase();
        let unavailable = [
            "error connecting to server",
            "connection refused",
            "connection closed",
            "connection reset",
            "connection timed out",
            "timeout expired",
            "timed out",
            "server closed the connection",
            "terminating connection",
            "the database system is shutting down",
            "too many connections",
        ]
        .iter()
        .any(|m| low.contains(m));
        if unavailable {
            Self::new(503, "Хранилище очереди временно недоступно — повторите позже")
        } else {
            Self::internal(format!("pg: {text}"))
        }
    }
}

#[derive(Default)]
pub struct WriteOptions {
    pub merge: bool,
    pub if_version: Option<i64>,
    pub if_answer_at: Option<String>,
    pub takeover: Option<String>,
    pub release: bool,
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

fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn object_map(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

/// Пространство id: продукт, чей slug с «-» — самое длинное начало id (`taibe-m-93` → taibe); без префикса — HR.
fn prefixed_of<'a>(id: &str, all: &'a [String]) -> Option<&'a str> {
    all.iter()
        .filter(|p| p.as_str() != DEFAULT_PRODUCT && id.starts_with(&format!("{p}-")))
        .max_by_key(|p| p.len())
        .map(|s| s.as_str())
}

fn plan_namespace_of<'a>(id: &str, all: &'a [String]) -> Option<&'a str> {
    let own: Vec<&String> = all.iter().filter(|p| p.as_str() != DEFAULT_PRODUCT).collect();
    if let Some(focus) = id.strip_prefix("focus-") {
        return own.into_iter().find(|p| p.as_str() == focus).map(|s| s.as_str());
    }
    if let Some(track) = id.strip_prefix("track-") {
        return own
            .into_iter()
            .filter(|p| track == p.as_str() || track.starts_with(&format!("{p}-")))
            .max_by_key(|p| p.len())
            .map(|s| s.as_str());
    }
    if !id.starts_with("w-") {
        return None;
    }
    own.into_iter()
        .filter(|p| id.starts_with(&format!("w-{p}-")))
        .max_by_key(|p| p.len())
        .map(|s| s.as_str())
}

fn namespace_of<'a>(id: &str, all: &'a [String]) -> &'a str {
    prefixed_of(id, all).unwrap_or(DEFAULT_PRODUCT)
}

fn product_for_new(vis: &Vis, id: &str, all: &[String]) -> Result<String, WriteError> {
    let ns = plan_namespace_of(id, all)
        .or_else(|| prefixed_of(id, all))
        .unwrap_or(DEFAULT_PRODUCT);
    if !vis.can_see(ns) {
        return Err(WriteError::new(404, "Нет такого документа"));
    }
    Ok(ns.to_string())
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
    if !matches!(kind, "decision" | "merge" | "server" | "check" | "inbox" | "prompt" | "permit") {
        return Err(WriteError::new(422, "kind: недопустимый вид пункта"));
    }
    let Some(title) = obj.get("title").and_then(Value::as_str) else {
        return Err(WriteError::new(422, "Неверный документ: title: обязательное поле"));
    };
    if title.is_empty() || title.chars().count() > 300 {
        return Err(WriteError::new(422, "title: от 1 до 300 символов"));
    }
    if kind == "decision" || kind == "permit" {
        let has_options = obj.get("options").and_then(Value::as_array).map(|a| !a.is_empty()).unwrap_or(false);
        let has_grilling = obj.get("grilling").map(|g| g.is_object()).unwrap_or(false);
        if !has_options && !has_grilling {
            return Err(WriteError::new(422, "У решения/разрешения должны быть варианты (options) или grilling"));
        }
    }
    if (kind == "inbox") != obj.contains_key("inbox") {
        return Err(WriteError::new(422, "Поле inbox — у пункта kind: inbox, и только у него"));
    }
    if let Some(move_to) = obj.get("moveTo") {
        let text = format!("{}\n{}", title, obj.get("body").and_then(Value::as_str).unwrap_or(""));
        if let Some((row, date)) = move_to_unseen(Some(move_to), &text) {
            return Err(WriteError::new(
                422,
                format!("Неверный документ: moveTo.{row}: впиши дату переноса строки {row} в текст ({} или {date}): владелец видит текст, не moveTo", &date[8..10]).replace(&format!("{}.", &date[8..10]), &format!("{}.{}.", &date[8..10], &date[5..7])),
            ));
        }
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

struct WriteCtx {
    inbox: bool,
    server: bool,
    now: i64,
    takeover: Option<String>,
    release: bool,
}

fn heir_of(by: &str, prev_by: &str) -> bool {
    let line = |s: &str| {
        s.starts_with("r.")
            && s.len() > 2
            && s[2..].split('.').all(|seg| !seg.is_empty() && seg.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
    };
    line(prev_by) && line(by) && by.starts_with(&format!("{prev_by}."))
}

fn authorize(actor: &Actor, collection: &str, before: Option<&Value>, after: &Value, incoming: &Value, ctx: &WriteCtx) -> Result<(), WriteError> {
    if !actor.can_write() {
        return Err(WriteError::new(403, "Нужна область agent"));
    }
    let owner = actor.is_owner();
    if collection == "checks" {
        let before = before.cloned().unwrap_or_else(|| json!({}));
        let changed = changed_keys(&before, after);
        let owner_change = changed.iter().any(|k| OWNER_FIELDS.contains(&k.as_str()));
        if owner_change && !owner {
            return Err(WriteError::new(403, "Ответ владельца (done, choice, note, at) меняет только владелец; агенту — agentStatus и agentNote"));
        }
        if !owner && (ctx.inbox || ctx.server) {
            let by = incoming.get("agentBy").and_then(Value::as_str).unwrap_or("");
            let prev_by = before.get("agentBy").and_then(Value::as_str).unwrap_or("");
            let since = before.get("agentAt").and_then(Value::as_str).and_then(parse_ts);
            let released = before.get("agentStatus").and_then(Value::as_str) == Some("done")
                || (ctx.server && before.get("agentStatus").and_then(Value::as_str) == Some("blocked"));
            let held = !prev_by.is_empty()
                && before.get("agentStatus").is_some()
                && !released
                && since.map(|t| !(ctx.now - t > CLAIM_TTL_MS)).unwrap_or(false);
            let line_heir = !prev_by.is_empty() && by != prev_by && heir_of(by, prev_by);
            if ctx.release && !prev_by.is_empty() && by != prev_by && !line_heir {
                return Err(WriteError::new(409, format!("Отпустить захват может только {prev_by} или наследник его линии — пункт вела эта сессия")));
            }
            let heir = held && line_heir;
            if held && by != prev_by && !(heir && (ctx.takeover.as_deref() == Some(prev_by) || ctx.release)) {
                let msg = if by.is_empty() {
                    format!("Пункт ведёт {prev_by}. Если это вы — передайте session (свою линию, а без линии — имя сессии)")
                } else if heir {
                    format!("Пункт ведёт {prev_by} — ваша линия его наследник: передайте takeover: «{prev_by}» (старый MCP поле не знает — переподключите /mcp)")
                } else {
                    format!("Пункт уже ведёт {prev_by} — возьмите другой или договоритесь с этой сессией. Если это вы под прежним именем — передайте session: «{prev_by}» как есть")
                };
                return Err(WriteError::new(409, msg));
            }
            if by.is_empty() && CLAIMED.contains(&incoming.get("agentStatus").and_then(Value::as_str).unwrap_or("")) {
                return Err(WriteError::new(422, "Входящее берут с session — своя линия r.<…>, а без линии — имя сессии (oq_agent_status). Старый MCP без session: переподключите /mcp"));
            }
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
    Ok(())
}

fn parse_item_read(data: Value) -> Value {
    idempotent_item_data(&unpack_b64(&data))
}

fn pack_for_store(data: Value) -> Value {
    let pack = std::env::var("OQ_B64_PACK").map(|v| v == "1" || v == "true").unwrap_or(false);
    if pack {
        pack_b64(&data)
    } else {
        data
    }
}

pub fn write_doc(
    store: &Store,
    actor: &Actor,
    collection: &str,
    id: &str,
    data: &Value,
    opts: &WriteOptions,
) -> Result<(Value, Value), WriteError> {
    if !matches!(collection, "items" | "checks" | "work") {
        return Err(WriteError::new(422, "collection must be items|checks|work"));
    }
    if !doc_id_ok(id) {
        return Err(WriteError::new(422, "Недопустимый id документа"));
    }
    if !data.is_object() {
        return Err(WriteError::new(422, "data — объект"));
    }
    if !actor.can_write() {
        return Err(WriteError::new(403, "Нужна область agent"));
    }
    let owner = actor.is_owner();
    let vis = actor.vis();
    let is_release = opts.release && !actor.is_owner();
    let server_only = |k: &str| collection == "checks" && !owner && SERVER_CHECK_FIELDS.contains(&k);
    if actor.can_write()
        && opts.merge
        && !(opts.release && collection == "checks" && !owner)
        && !data.as_object().map(|o| o.keys().any(|k| !server_only(k))).unwrap_or(false)
    {
        return Err(WriteError::new(422, "Пустая правка: нет полей — нечего записывать"));
    }
    if collection == "checks" {
        if let Some(by) = data.get("agentBy") {
            if !by.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false) {
                return Err(WriteError::new(422, "agentBy — линия сессии r.<…> (или её имя), не пустое"));
            }
        }
    }

    let all = store.list_products();
    let mut conn = store.connect()?;
    conn.begin()?;
    let result = write_doc_in(&mut conn, actor, &vis, collection, id, data, opts, &all, is_release);
    match result {
        Ok((doc, change)) => {
            conn.commit()?;
            Ok((doc, change))
        }
        Err(e) => {
            conn.rollback();
            Err(e)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn write_doc_in(
    conn: &mut crate::store::Conn,
    actor: &Actor,
    vis: &Vis,
    collection: &str,
    id: &str,
    data: &Value,
    opts: &WriteOptions,
    all: &[String],
    is_release: bool,
) -> Result<(Value, Value), WriteError> {
    let owner = actor.is_owner();
    let row = conn.doc(collection, id)?;
    if let Some(r) = &row {
        if !vis.can_see(&r.product) {
            return Err(WriteError::new(404, "Нет такого документа"));
        }
    }
    let pair_row = if collection == "checks" {
        conn.doc("items", id)?
    } else if collection == "items" {
        conn.doc("checks", id)?
    } else {
        None
    };
    if let Some(p) = &pair_row {
        if !vis.can_see(&p.product) {
            return Err(WriteError::new(404, "Нет такого документа"));
        }
    }
    if let (Some(r), Some(p)) = (&row, &pair_row) {
        if r.product != p.product {
            return Err(WriteError::new(409, format!("Ответ и пункт в разных продуктах ({}, {})", r.product, p.product)));
        }
    }
    let product = match &row {
        Some(r) => r.product.clone(),
        None => match &pair_row {
            Some(p) => p.product.clone(),
            None => product_for_new(vis, id, all)?,
        },
    };
    let before: Option<Value> = row.as_ref().map(|r| serde_json::from_str(&r.data_json)).transpose().map_err(|e| WriteError::internal(format!("data_json: {e}")))?;
    let before_obj = before.clone().unwrap_or_else(|| json!({}));
    if let Some(p) = data.get("product") {
        if before_obj.get("product") != Some(p) {
            return Err(WriteError::new(422, "product — не поле документа: продукт нового пункта — пространство его id"));
        }
    }
    if let Some(v) = opts.if_version {
        if v < 0 {
            return Err(WriteError::new(422, "ifVersion должен быть неотрицательным"));
        }
        let current = row.as_ref().map(|r| r.version).unwrap_or(0);
        if current != v {
            return Err(WriteError::new(409, format!("Документ изменился (версия {current}, у вас {v}) — перечитайте и повторите")));
        }
    }
    if collection == "checks" && !opts.merge && !owner {
        return Err(WriteError::new(403, "Агенту по checks — только update полей agentStatus/agentNote"));
    }
    if collection == "checks" && owner {
        if let Some(expected) = opts.if_answer_at.as_deref() {
            let stored = before_obj.get("at").and_then(Value::as_str).unwrap_or("");
            if stored != expected {
                return Err(WriteError::new(409, "Ответ уже изменён в другом месте (другая вкладка, телефон или бот) — показан сохранённый"));
            }
        }
    }
    let logical_item = collection == "items";
    let mut incoming_map = object_map(data);
    if logical_item {
        incoming_map.remove("b64");
    }
    let base_map = if opts.merge {
        if logical_item {
            let b = parse_item_read(before_obj.clone());
            object_map(&b)
        } else {
            object_map(&before_obj)
        }
    } else {
        Map::new()
    };
    let mut merged = if opts.merge {
        let mut m = base_map;
        for (k, v) in incoming_map {
            m.insert(k, v);
        }
        m
    } else {
        incoming_map
    };
    if collection != "checks" {
        merged.retain(|_, v| !v.is_null());
    }
    let now = millis();
    let at_iso = iso(now);
    if collection == "checks" {
        for key in ["answerCmdHash", "cmdChangedAt"] {
            match before_obj.get(key) {
                Some(v) => { merged.insert(key.into(), v.clone()); }
                None => { merged.remove(key); }
            }
        }
        stamp_check(&mut merged, before.as_ref(), data, owner, opts.merge, &at_iso);
    }
    let item_data: Option<Value> = pair_row
        .as_ref()
        .map(|r| serde_json::from_str::<Value>(&r.data_json).map_err(|e| WriteError::internal(format!("data_json: {e}"))))
        .transpose()?;
    if collection == "checks" && owner {
        if let Some(spec) = item_data.as_ref().and_then(|d| d.get("grilling")) {
            if let Some(answers) = merged.get("answers") {
                if answers.is_object() {
                    merged.insert("assessment".into(), assess_grilling(spec, answers, &at_iso));
                }
            }
        }
    }
    if collection == "checks" && owner && item_data.is_some() && OWNER_FIELDS.iter().any(|k| data.get(*k).is_some()) {
        let item_read = parse_item_read(item_data.clone().unwrap());
        merged.insert("answerCmdHash".into(), Value::String(cmd_fingerprint(&item_read)));
        merged.remove("cmdChangedAt");
    }
    let inbox_item = item_data.as_ref().map(|d| str_field(d, "kind") == Some("inbox")).unwrap_or(false);
    let server_item = item_data.as_ref().map(|d| str_field(d, "kind") == Some("server")).unwrap_or(false);
    if collection == "checks" && opts.release && pair_row.is_none() {
        return Err(WriteError::new(404, format!("Нет пункта items/{id}: отпускать нечего")));
    }
    if collection == "checks" && opts.release && !inbox_item {
        return Err(WriteError::new(422, "release — только у входящих (kind: inbox): у других пунктов захвата нет. Статус и заметка не сохранены — повторите без release"));
    }
    if collection == "checks" && opts.release && !owner {
        merged.remove("agentBy");
    }
    if collection == "work" && !owner {
        guard_plan_end(conn, id, before.as_ref(), &mut merged, vis)?;
    } else if collection == "work" {
        merged.remove("dueRef");
    }

    let parsed_val = if collection == "items" {
        idempotent_item_data(&Value::Object(merged))
    } else {
        Value::Object(merged)
    };
    validate(collection, &parsed_val)?;

    let ctx = WriteCtx {
        inbox: !owner && inbox_item,
        server: !owner && server_item,
        now,
        takeover: opts.takeover.clone(),
        release: opts.release,
    };
    authorize(actor, collection, before.as_ref(), &parsed_val, data, &ctx)?;

    let stored = if collection == "items" { pack_for_store(parsed_val.clone()) } else { parsed_val.clone() };
    let after_json = serde_json::to_string(&stored).map_err(|e| WriteError::new(422, format!("json: {e}")))?;
    if after_json.len() > MAX_DOC_BYTES {
        return Err(WriteError::new(422, format!("Документ больше {} КБ", MAX_DOC_BYTES / 1024)));
    }

    let version = row.as_ref().map(|r| r.version).unwrap_or(0) + 1;
    let created_at = row.as_ref().map(|r| r.created_at).unwrap_or(now);
    let action = if opts.merge { "update" } else { "set" };
    if row.is_some() {
        conn.update_doc(collection, id, &after_json, version, now, &actor.name, None)?;
    } else {
        conn.insert_doc(collection, id, &after_json, version, created_at, now, &actor.name, &product)?;
    }
    conn.insert_event(
        now,
        &actor.name,
        collection,
        id,
        action,
        row.as_ref().map(|r| r.data_json.as_str()),
        Some(&after_json),
        Some(&product),
    )?;

    // OPS-18 AC-3: команды пункта изменились после ответа владельца — отмечаем в checks.
    if collection == "items" {
        if let Some(check) = &pair_row {
            let mut check_data: Value = serde_json::from_str(&check.data_json).unwrap_or_else(|_| json!({}));
            if str_field(&check_data, "ownerAt").is_some() && str_field(&check_data, "answerCmdHash").is_some() {
                let next_hash = cmd_fingerprint(&parsed_val);
                if check_data.get("answerCmdHash").and_then(Value::as_str) != Some(next_hash.as_str()) {
                    if let Some(obj) = check_data.as_object_mut() {
                        obj.insert("answerCmdHash".into(), Value::String(next_hash));
                        obj.insert("cmdChangedAt".into(), Value::String(at_iso.clone()));
                    }
                    let next_json = serde_json::to_string(&check_data).unwrap_or_default();
                    conn.update_doc("checks", id, &next_json, check.version + 1, now, &actor.name, None)?;
                    conn.insert_event(now, &actor.name, "checks", id, "update", Some(&check.data_json), Some(&next_json), Some(&check.product))?;
                }
            }
        }
    }

    let doc = json!({
        "id": id,
        "data": parsed_val,
        "version": version,
        "updatedAt": now,
        "createdAt": created_at,
        "product": product,
    });
    let _ = is_release;
    Ok((doc, json!({"collection": collection, "id": id, "action": action})))
}

pub fn delete_doc(store: &Store, actor: &Actor, collection: &str, id: &str) -> Result<Value, WriteError> {
    if !matches!(collection, "items" | "checks" | "work") {
        return Err(WriteError::new(422, "collection must be items|checks|work"));
    }
    if !doc_id_ok(id) {
        return Err(WriteError::new(422, "Недопустимый id документа"));
    }
    if !actor.is_owner() {
        return Err(WriteError::new(403, "Удаляет только владелец; агенту — archived: true"));
    }
    let vis = actor.vis();
    let mut conn = store.connect()?;
    conn.begin()?;
    let res = (|| -> Result<Value, WriteError> {
        let row = conn.doc(collection, id)?.ok_or_else(|| WriteError::new(404, "Нет такого документа"))?;
        if !vis.can_see(&row.product) {
            return Err(WriteError::new(404, "Нет такого документа"));
        }
        let now = millis();
        conn.delete_doc_row(collection, id)?;
        conn.insert_event(now, &actor.name, collection, id, "delete", Some(&row.data_json), None, Some(&row.product))?;
        if collection == "items" {
            if let Some(check) = conn.doc("checks", id)? {
                let mut data: Value = serde_json::from_str(&check.data_json).unwrap_or_else(|_| json!({}));
                if data.get("cmdChangedAt").is_some() || data.get("answerCmdHash").is_some() {
                    if let Some(obj) = data.as_object_mut() {
                        obj.remove("cmdChangedAt");
                        obj.remove("answerCmdHash");
                    }
                    let json = serde_json::to_string(&data).unwrap_or_default();
                    conn.update_doc("checks", id, &json, check.version + 1, now, &actor.name, None)?;
                    conn.insert_event(now, &actor.name, "checks", id, "update", Some(&check.data_json), Some(&json), Some(&check.product))?;
                }
            }
        }
        Ok(json!({"collection": collection, "id": id, "action": "delete"}))
    })();
    match res {
        Ok(v) => {
            conn.commit()?;
            if collection == "items" {
                crate::files::remove_item_files(store, id);
            }
            Ok(v)
        }
        Err(e) => {
            conn.rollback();
            Err(e)
        }
    }
}

fn product_change_event(conn: &mut crate::store::Conn, actor: &Actor, collection: &str, id: &str, after: &str, products: &[&str]) -> Result<(), WriteError> {
    let now = millis();
    for product in products {
        conn.insert_event(now, &actor.name, collection, id, "product", None, Some(after), Some(product))?;
    }
    Ok(())
}

pub fn change_item_product(store: &Store, actor: &Actor, id: &str, to: &str, reason: &str) -> Result<Value, WriteError> {
    if !actor.is_owner() {
        return Err(WriteError::new(403, "Продукт пункта меняет только владелец"));
    }
    let slug_re = regex::Regex::new(PRODUCT_SLUG_RE).unwrap();
    if !slug_re.is_match(to) || !store.list_products().iter().any(|p| p == to) {
        return Err(WriteError::new(422, format!("Нет продукта «{to}»")));
    }
    let mut conn = store.connect()?;
    conn.begin()?;
    let res = (|| -> Result<Value, WriteError> {
        let item = conn.doc("items", id)?.ok_or_else(|| WriteError::new(404, "Нет такого пункта"))?;
        if item.product == to {
            return Ok(json!({"id": id, "from": to, "to": to, "changed": false}));
        }
        let data: Value = serde_json::from_str(&item.data_json).unwrap_or_else(|_| json!({}));
        if data.get("kind").and_then(Value::as_str) == Some("merge")
            && (data.get("sha").is_some() || data.get("base").is_some())
        {
            return Err(WriteError::new(409, "Пункт мёржа с вердиктом «Контроля» не переносится: вердикт дан для репозитория его продукта. Нужен другой продукт — попросите «Контроль» завести пункт там"));
        }
        let check = conn.doc("checks", id)?;
        let now = millis();
        let mut check_products: Vec<String> = Vec::new();
        if let Some(check) = &check {
            let mut cdata: Value = serde_json::from_str(&check.data_json).unwrap_or_else(|_| json!({}));
            if data.get("kind").and_then(Value::as_str) == Some("inbox") {
                if let Some(obj) = cdata.as_object_mut() {
                    for k in AGENT_FIELDS {
                        obj.remove(*k);
                    }
                }
            }
            let cjson = serde_json::to_string(&cdata).unwrap_or_default();
            conn.update_doc("checks", id, &cjson, check.version + 1, now, &actor.name, Some(to))?;
            check_products = vec![check.product.clone(), to.to_string()];
        }
        conn.update_doc("items", id, &item.data_json, item.version + 1, now, &actor.name, Some(to))?;
        let after = json!({"from": item.product, "to": to, "reason": reason.chars().take(500).collect::<String>()}).to_string();
        product_change_event(&mut conn, actor, "items", id, &after, &[&item.product, to])?;
        if !check_products.is_empty() {
            product_change_event(&mut conn, actor, "checks", id, &after, &[&check_products[0], to])?;
        }
        Ok(json!({"id": id, "from": item.product, "to": to, "changed": true}))
    })();
    match res {
        Ok(v) => {
            conn.commit()?;
            Ok(v)
        }
        Err(e) => {
            conn.rollback();
            Err(e)
        }
    }
}

pub fn change_work_product(store: &Store, actor: &Actor, id: &str, to: &str, reason: &str) -> Result<Value, WriteError> {
    if !actor.is_owner() {
        return Err(WriteError::new(403, "Продукт строки меняет только владелец"));
    }
    let slug_re = regex::Regex::new(PRODUCT_SLUG_RE).unwrap();
    if !slug_re.is_match(to) || !store.list_products().iter().any(|p| p == to) {
        return Err(WriteError::new(422, format!("Нет продукта «{to}»")));
    }
    let mut conn = store.connect()?;
    conn.begin()?;
    let res = (|| -> Result<Value, WriteError> {
        let doc = conn.doc("work", id)?.ok_or_else(|| WriteError::new(404, "Нет такой строки"))?;
        if doc.product == to {
            return Ok(json!({"id": id, "from": to, "to": to, "changed": false}));
        }
        let now = millis();
        conn.update_doc("work", id, &doc.data_json, doc.version + 1, now, &actor.name, Some(to))?;
        let after = json!({"from": doc.product, "to": to, "reason": reason.chars().take(500).collect::<String>()}).to_string();
        product_change_event(&mut conn, actor, "work", id, &after, &[&doc.product, to])?;
        Ok(json!({"id": id, "from": doc.product, "to": to, "changed": true}))
    })();
    match res {
        Ok(v) => {
            conn.commit()?;
            Ok(v)
        }
        Err(e) => {
            conn.rollback();
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Backend;
    use rusqlite::Connection;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn setup() -> (Store, String) {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("queue-rust-write-test-{n}.db"));
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "create table oq_docs (collection text not null, id text not null, data_json text not null, version integer not null default 1, created_at integer not null, updated_at integer not null, updated_by text not null default '', product text not null default 'hr-helper', primary key(collection,id));
             create table oq_tokens (id integer primary key autoincrement, name text not null, hash text not null unique, scopes text not null, products text not null default '[\"hr-helper\"]', created_at integer, last_used_at integer, revoked_at integer, expires_at integer);
             create table oq_events (id integer primary key autoincrement, at integer not null, actor text not null, collection text not null, doc_id text not null, action text not null, before_json text, after_json text, product text);
             create table oq_products (slug text primary key, name text not null);",
        )
        .unwrap();
        conn.execute("insert into oq_products(slug, name) values ('hr-helper', 'HR Helper')", []).unwrap();
        conn.execute("insert into oq_products(slug, name) values ('taibe', 'tAIBE')", []).unwrap();
        let p = path.to_string_lossy().to_string();
        (Store { backend: Backend::Sqlite(p.clone()), token_db: p.clone() }, p)
    }

    fn agent() -> Actor {
        Actor { name: "token:agent".into(), scopes: vec!["agent".into()], products: vec!["hr-helper".into()] }
    }

    fn owner() -> Actor {
        Actor { name: "token:owner".into(), scopes: vec!["owner".into()], products: vec!["*".into()] }
    }

    fn opts(merge: bool) -> WriteOptions {
        WriteOptions { merge, ..Default::default() }
    }

    #[test]
    fn put_patch_versions_and_events() {
        let (store, path) = setup();
        let item = json!({"kind": "decision", "title": "Тест", "options": [{"id": "a", "label": "A"}]});
        let (doc, _) = write_doc(&store, &agent(), "items", "c-test-1", &item, &opts(false)).unwrap();
        assert_eq!(doc["version"], 1);
        assert_eq!(doc["product"], "hr-helper");
        let mut o = opts(true);
        o.if_version = Some(0);
        let err = write_doc(&store, &agent(), "items", "c-test-1", &json!({"title": "Новое"}), &o).unwrap_err();
        assert_eq!(err.status, 409);
        o.if_version = Some(1);
        let (doc2, _) = write_doc(&store, &agent(), "items", "c-test-1", &json!({"title": "Новое"}), &o).unwrap();
        assert_eq!(doc2["version"], 2);
        assert_eq!(doc2["data"]["title"], "Новое");
        let conn = Connection::open(&path).unwrap();
        let events: i64 = conn.query_row("select count(*) from oq_events", [], |r| r.get(0)).unwrap();
        assert_eq!(events, 2);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn only_owner_changes_owner_fields_in_checks() {
        let (store, path) = setup();
        write_doc(&store, &agent(), "checks", "c-test-1", &json!({"agentStatus": "doing"}), &opts(true)).unwrap();
        let mut o = opts(true);
        o.if_version = Some(1);
        let err = write_doc(&store, &agent(), "checks", "c-test-1", &json!({"done": true}), &o).unwrap_err();
        assert_eq!(err.status, 403);
        let (doc, _) = write_doc(&store, &owner(), "checks", "c-test-1", &json!({"done": true}), &o).unwrap();
        assert_eq!(doc["version"], 2);
        assert!(doc["data"]["ownerAt"].is_string());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn foreign_product_is_not_found() {
        let (store, path) = setup();
        let item = json!({"kind": "decision", "title": "Чужой", "options": [{"id": "a", "label": "A"}]});
        let err = write_doc(&store, &agent(), "items", "taibe-1", &item, &opts(false)).unwrap_err();
        assert_eq!(err.status, 404);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn grilling_assessment_is_computed_by_server() {
        let (store, path) = setup();
        let item = json!({
            "kind": "decision",
            "title": "Grill",
            "grilling": {
                "questions": [{"id": "q1", "title": "Вопрос", "options": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}]}],
                "conflicts": []
            }
        });
        write_doc(&store, &owner(), "items", "c-grill-1", &item, &opts(false)).unwrap();
        let (doc, _) = write_doc(&store, &owner(), "checks", "c-grill-1", &json!({"answers": {"q1": {"option": "a"}}}), &opts(true)).unwrap();
        assert_eq!(doc["data"]["assessment"]["ok"], true);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn inbox_claim_blocks_other_session_and_allows_heir_takeover() {
        let (store, path) = setup();
        let inbox = json!({"kind": "inbox", "title": "Входящее", "inbox": {"type": "bug", "urgency": "queue", "text": "x", "originKind": "self", "forwarded": false, "receivedAt": "2026-12-26T10:00:00.000Z"}});
        write_doc(&store, &owner(), "items", "c-inbox-1", &inbox, &opts(false)).unwrap();
        let a1 = Actor { name: "token:a1".into(), scopes: vec!["agent".into()], products: vec!["hr-helper".into()] };
        write_doc(&store, &a1, "checks", "c-inbox-1", &json!({"agentBy": "r.0afd", "agentStatus": "taken"}), &opts(true)).unwrap();
        let a2 = Actor { name: "token:a2".into(), scopes: vec!["agent".into()], products: vec!["hr-helper".into()] };
        let err = write_doc(&store, &a2, "checks", "c-inbox-1", &json!({"agentBy": "r.other", "agentStatus": "doing"}), &opts(true)).unwrap_err();
        assert_eq!(err.status, 409);
        // без session взять нельзя
        let err = write_doc(&store, &a2, "checks", "c-inbox-1", &json!({"agentStatus": "taken"}), &opts(true)).unwrap_err();
        assert_eq!(err.status, 409);
        // наследник линии проходит, назвав takeover
        let mut o = opts(true);
        o.takeover = Some("r.0afd".into());
        write_doc(&store, &a2, "checks", "c-inbox-1", &json!({"agentBy": "r.0afd.ab12", "agentStatus": "doing"}), &o).unwrap();
        let _ = fs::remove_file(path);
    }

    #[test]
    fn release_only_for_inbox_and_clears_holder() {
        let (store, path) = setup();
        let inbox = json!({"kind": "inbox", "title": "Входящее", "inbox": {"type": "bug", "urgency": "queue", "text": "x", "originKind": "self", "forwarded": false, "receivedAt": "2026-12-26T10:00:00.000Z"}});
        write_doc(&store, &owner(), "items", "c-inbox-2", &inbox, &opts(false)).unwrap();
        write_doc(&store, &agent(), "checks", "c-inbox-2", &json!({"agentBy": "r.0afd", "agentStatus": "taken"}), &opts(true)).unwrap();
        let mut o = opts(true);
        o.release = true;
        let (doc, _) = write_doc(&store, &agent(), "checks", "c-inbox-2", &json!({"agentBy": "r.0afd", "agentStatus": "taken"}), &o).unwrap();
        assert!(doc["data"].get("agentBy").is_none());
        let err = write_doc(&store, &agent(), "checks", "c-regular-1", &json!({"agentStatus": "taken"}), &{ let mut o = opts(true); o.release = true; o }).unwrap_err();
        assert_eq!(err.status, 404);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn owner_answer_stamps_cmd_fingerprint_and_command_change_marks_again() {
        let (store, path) = setup();
        let item = json!({"kind": "server", "title": "Проверка", "cmd": "echo hi"});
        write_doc(&store, &owner(), "items", "s-cmd-1", &item, &opts(false)).unwrap();
        let (check, _) = write_doc(&store, &owner(), "checks", "s-cmd-1", &json!({"done": true, "choice": "ok"}), &opts(true)).unwrap();
        assert!(check["data"]["answerCmdHash"].is_string());
        assert!(check["data"].get("cmdChangedAt").is_none());
        // правка команды после ответа — check получает cmdChangedAt
        write_doc(&store, &owner(), "items", "s-cmd-1", &json!({"cmd": "echo changed"}), &opts(true)).unwrap();
        let store2 = store.clone();
        let c = crate::query::get_doc(&store2, "checks", "s-cmd-1", &Vis::All).unwrap().unwrap();
        assert!(c["data"]["cmdChangedAt"].is_string());
        let state = crate::rules::oq_item_state(Some("server"), Some(&c["data"]));
        assert_eq!(state, crate::rules::ItemState::Again);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn agent_cannot_shift_plan_end_without_owner_move_decision() {
        let (store, path) = setup();
        write_doc(&store, &owner(), "work", "w-taibe-row-1", &json!({"title": "Строка", "planEnd": "2026-12-30"}), &opts(false)).unwrap();
        let taibe = Actor { name: "token:taibe".into(), scopes: vec!["agent".into()], products: vec!["taibe".into()] };
        let err = write_doc(&store, &taibe, "work", "w-taibe-row-1", &json!({"planEnd": "2026-12-31"}), &opts(true)).unwrap_err();
        assert_eq!(err.status, 409);
        // решение due с ответом move и датой переноса
        let decision = json!({
            "kind": "decision", "title": "Сроки 31.12.2026",
            "options": [{"id": "move", "label": "Перенести на 31.12"}],
            "rows": ["w-taibe-row-1"],
            "moveTo": {"w-taibe-row-1": "2026-12-31"}
        });
        write_doc(&store, &owner(), "items", "taibe-d-due-20261226", &decision, &opts(false)).unwrap();
        write_doc(&store, &owner(), "checks", "taibe-d-due-20261226", &json!({"choice": "move"}), &opts(true)).unwrap();
        let mut o = opts(true);
        o.takeover = None;
        let (doc, _) = write_doc(&store, &taibe, "work", "w-taibe-row-1", &json!({"planEnd": "2026-12-31", "dueRef": "taibe-d-due-20261226"}), &o).unwrap();
        assert_eq!(doc["data"]["planEnd"], "2026-12-31");
        assert_eq!(doc["data"]["basePlanEnd"], "2026-12-30");
        assert_eq!(doc["data"]["dueRefs"], json!(["taibe-d-due-20261226"]));
        assert!(doc["data"].get("dueRef").is_none());
        // повтор той же ссылки — 409
        let err = write_doc(&store, &taibe, "work", "w-taibe-row-1", &json!({"planEnd": "2027-01-05", "dueRef": "taibe-d-due-20261226"}), &opts(true)).unwrap_err();
        assert_eq!(err.status, 409);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn product_change_moves_item_and_check_with_events() {
        let (store, path) = setup();
        let item = json!({"kind": "decision", "title": "Перенос", "options": [{"id": "a", "label": "A"}]});
        write_doc(&store, &owner(), "items", "c-move-1", &item, &opts(false)).unwrap();
        write_doc(&store, &owner(), "checks", "c-move-1", &json!({"agentBy": "r.1", "agentStatus": "doing"}), &opts(true)).unwrap();
        let res = change_item_product(&store, &owner(), "c-move-1", "taibe", "тест").unwrap();
        assert_eq!(res["changed"], true);
        let conn = Connection::open(&path).unwrap();
        let prod: String = conn.query_row("select product from oq_docs where collection='items' and id='c-move-1'", [], |r| r.get(0)).unwrap();
        assert_eq!(prod, "taibe");
        let prod: String = conn.query_row("select product from oq_docs where collection='checks' and id='c-move-1'", [], |r| r.get(0)).unwrap();
        assert_eq!(prod, "taibe");
        let n: i64 = conn.query_row("select count(*) from oq_events where action='product'", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 4);
        // merge с вердиктом не переносится
        let merge_item = json!({"kind": "merge", "title": "PR", "pr": 1, "sha": "0123456789abcdef0123456789abcdef01234567", "base": "main"});
        write_doc(&store, &owner(), "items", "m-verdict-1", &merge_item, &opts(false)).unwrap();
        let err = change_item_product(&store, &owner(), "m-verdict-1", "taibe", "").unwrap_err();
        assert_eq!(err.status, 409);
        let _ = fs::remove_file(path);
    }
}
