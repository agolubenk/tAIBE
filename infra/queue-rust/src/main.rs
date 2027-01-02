use axum::{
    body::Bytes,
    extract::{ws::{Message, WebSocket, WebSocketUpgrade}, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::{collections::HashMap, env, io::{Read, Write}, net::TcpStream, sync::Arc};
use tokio::sync::{broadcast, Semaphore};

mod auth;
mod files;
mod github;
mod merge_cmd;
mod notify;
mod prs;
mod query;
mod rules;
mod settings;
mod state;
mod store;
mod write;

use auth::{actor_for_request, actor_from_token, token_from_headers};
use store::{Store, Vis};

#[derive(Clone)]
struct AppState {
    store: Store,
    tx: broadcast::Sender<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct Actor {
    pub(crate) name: String,
    pub(crate) scopes: Vec<String>,
    pub(crate) products: Vec<String>,
}

impl Actor {
    pub(crate) fn is_owner(&self) -> bool {
        self.scopes.iter().any(|s| s == "owner")
    }
    pub(crate) fn can_read(&self) -> bool {
        self.scopes.iter().any(|s| matches!(s.as_str(), "read" | "agent" | "owner"))
    }
    pub(crate) fn can_write(&self) -> bool {
        self.scopes.iter().any(|s| s == "owner" || s == "agent")
    }
    pub(crate) fn can_notify(&self) -> bool {
        self.is_owner() || self.scopes.iter().any(|s| s == "notify")
    }
    pub(crate) fn vis(&self) -> Vis {
        if self.is_owner() {
            Vis::All
        } else {
            Vis::Of(self.products.clone())
        }
    }
}

pub(crate) fn can_see(actor: &Actor, product: &str) -> bool {
    actor.is_owner() || actor.products.iter().any(|p| p == product)
}

/// Совместимость для маршрутов вложений: сессия владельца или Bearer-токен.
pub(crate) fn actor_for(headers: &HeaderMap, store: &Store) -> Result<Actor, String> {
    actor_for_request(headers, store, false).map_err(|e| e.message)
}

fn auth_actor(headers: &HeaderMap, store: &Store, mutating: bool) -> Result<Actor, Response> {
    actor_for_request(headers, store, mutating).map_err(|e| err_json(e.status, &e.message))
}

fn ok(v: Value) -> Response {
    (StatusCode::OK, Json(v)).into_response()
}

fn err_json(status: StatusCode, msg: &str) -> Response {
    let mut res = (status, Json(json!({"error": msg}))).into_response();
    if status == StatusCode::SERVICE_UNAVAILABLE {
        res.headers_mut().insert(header::RETRY_AFTER, header::HeaderValue::from_static("5"));
    }
    res
}

fn write_err_response(e: &write::WriteError) -> Response {
    let status = StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    err_json(status, &e.message)
}

fn status_for_write_error(e: &write::WriteError) -> i64 {
    match e.status {
        403 => -32003,
        404 => -32004,
        409 => -32009,
        422 => -32022,
        401 => -32001,
        _ => -32000,
    }
}

fn api_error(id: Value, e: &write::WriteError) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":status_for_write_error(e),"message":e.message,"data":{"status":e.status}}})
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

fn collections_of(raw: Option<&str>) -> Result<Vec<String>, String> {
    let all = ["items", "checks", "work"];
    match raw {
        None | Some("") => Ok(all.iter().map(|s| s.to_string()).collect()),
        Some(s) => {
            let want: Vec<&str> = s.split(',').map(|x| x.trim()).collect();
            for w in &want {
                if !all.contains(w) {
                    return Err("Нет такой коллекции: checks, items, work".into());
                }
            }
            Ok(all.iter().filter(|c| want.contains(c)).map(|s| s.to_string()).collect())
        }
    }
}

fn collection_ok(raw: &str) -> Option<&str> {
    if matches!(raw, "items" | "checks" | "work") {
        Some(raw)
    } else {
        None
    }
}

fn with_product_filter(actor: &Actor, slug: Option<&str>) -> Vis {
    let base = actor.vis();
    match slug {
        None | Some("") => base,
        Some(s) => {
            let ok = rules_slug(s);
            let visible = match &base {
                Vis::All => true,
                Vis::Of(list) => list.iter().any(|p| p == s),
            };
            if ok && visible {
                Vis::Of(vec![s.to_string()])
            } else {
                Vis::Of(vec![])
            }
        }
    }
}

fn rules_slug(s: &str) -> bool {
    regex::Regex::new(r"^[a-z][a-z0-9-]{1,30}$").map(|r| r.is_match(s)).unwrap_or(false)
}

fn emit_changed(state: &AppState, collection: &str, id: &str, action: &str) {
    let msg = json!({"jsonrpc":"2.0","method":"queue.changed","params":{"collection":collection,"id":id,"action":action}});
    let _ = state.tx.send(msg.to_string());
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    match rx.await {
        Ok(v) => v,
        Err(e) => panic!("blocking task failed: {e}"),
    }
}

/// Полный список коллекции собирается в памяти целиком (строки → JSON-значения → тело ответа):
/// замер 28.12 — коллекция 12 МБ, один `queue.list` даёт пик ~35 МБ, четыре параллельных — 134 МБ и
/// OOM контейнера с потолком 128m. Тяжёлые списки идут через этот семафор, не больше двух разом.
const HEAVY_LISTS: usize = 2;

fn heavy_gate() -> &'static Semaphore {
    static GATE: Semaphore = Semaphore::const_new(HEAVY_LISTS);
    &GATE
}

async fn enter_heavy() -> tokio::sync::SemaphorePermit<'static> {
    heavy_gate().acquire().await.expect("heavy gate is never closed")
}

async fn rpc(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let heavy = body.get("method").and_then(Value::as_str) == Some("queue.list");
    let _permit = if heavy { Some(enter_heavy().await) } else { None };
    blocking(move || -> Response {
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = body.get("params").cloned().unwrap_or_else(|| json!({}));
    if method == "queue.ping" {
        return ok(json!({"jsonrpc":"2.0","id":id,"result":{"pong":true}}));
    }
    let internal = method == "queue.filesSweep" && is_internal_rpc(&headers);
    let actor = if internal {
        Actor { name: "internal".into(), scopes: vec!["owner".into()], products: vec!["*".into()] }
    } else {
        match actor_for_request(&headers, &state.store, true) {
            Ok(a) => a,
            Err(e) => return (e.status, Json(rpc_error(id, -32001, &e.message))).into_response(),
        }
    };
    if !actor.can_read() {
        return ok(rpc_error(id, -32003, "forbidden"));
    }
    match method {
        "queue.list" => {
            let col = match params.get("collection").and_then(|v| v.as_str()).and_then(collection_ok) {
                Some(c) => c,
                _ => return ok(rpc_error(id, -32602, "collection must be items|checks|work")),
            };
            match query::list_docs(&state.store, col, &actor.vis()) {
                Ok(list) => ok(json!({"jsonrpc":"2.0","id":id,"result":{"collection":col,"docs":list.docs}})),
                Err(e) => ok(api_error(id, &e)),
            }
        }
        "queue.get" => {
            let col = match params.get("collection").and_then(|v| v.as_str()).and_then(collection_ok) {
                Some(c) => c,
                _ => return ok(rpc_error(id, -32602, "collection must be items|checks|work")),
            };
            let doc_id = match params.get("id").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ok(rpc_error(id, -32602, "id required")),
            };
            match query::get_doc(&state.store, col, doc_id, &actor.vis()) {
                Ok(doc) => ok(json!({"jsonrpc":"2.0","id":id,"result":doc})),
                Err(e) => ok(api_error(id, &e)),
            }
        }
        "queue.filesSweep" => {
            if !internal && !actor.is_owner() {
                return ok(rpc_error(id, -32003, "forbidden"));
            }
            match files::last_files_sweep(&state.store) {
                Some(v) => ok(json!({"jsonrpc":"2.0","id":id,"result":v})),
                None => ok(json!({"jsonrpc":"2.0","id":id,"result":null})),
            }
        }
        "queue.put" | "queue.patch" | "queue.delete" => {
            let col = match params.get("collection").and_then(|v| v.as_str()).and_then(collection_ok) {
                Some(c) => c,
                _ => return ok(rpc_error(id, -32602, "collection must be items|checks|work")),
            };
            let doc_id = match params.get("id").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ok(rpc_error(id, -32602, "id required")),
            };
            if method == "queue.delete" {
                return match write::delete_doc(&state.store, &actor, col, doc_id) {
                    Ok(change) => {
                        emit_changed(&state, col, doc_id, "delete");
                        ok(json!({"jsonrpc":"2.0","id":id,"result":change}))
                    }
                    Err(e) => ok(api_error(id, &e)),
                };
            }
            let data = match params.get("data") {
                Some(d) if d.is_object() => d,
                _ => return ok(rpc_error(id, -32602, "data object required")),
            };
            let opts = write::WriteOptions {
                merge: method == "queue.patch",
                if_version: params.get("ifVersion").and_then(|v| v.as_i64()),
                if_answer_at: params.get("ifAnswerAt").and_then(|v| v.as_str()).map(|s| s.to_string()),
                takeover: params.get("takeover").and_then(|v| v.as_str()).map(|s| s.to_string()),
                release: params.get("release").and_then(|v| v.as_bool()).unwrap_or(false),
            };
            match write::write_doc(&state.store, &actor, col, doc_id, data, &opts) {
                Ok((doc, change)) => {
                    let action = change.get("action").and_then(Value::as_str).unwrap_or("update");
                    emit_changed(&state, col, doc_id, action);
                    ok(json!({"jsonrpc":"2.0","id":id,"result":doc}))
                }
                Err(e) => ok(api_error(id, &e)),
            }
        }
        _ => ok(rpc_error(id, -32601, "method not found")),
    }

    }).await
}

/// Внутренний вызов консоли по общему секрету QUEUE_RUST_INTERNAL_TOKEN (как POST /notify).
fn is_internal_rpc(headers: &HeaderMap) -> bool {
    match env::var("QUEUE_RUST_INTERNAL_TOKEN") {
        Ok(secret) if !secret.is_empty() => token_from_headers(headers).as_deref() == Some(secret.as_str()),
        _ => false,
    }
}

async fn notify(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    blocking(move || -> axum::response::Response {
    let token = token_from_headers(&headers).unwrap_or_default();
    if let Ok(secret) = env::var("QUEUE_RUST_INTERNAL_TOKEN") {
        if token != secret {
            return StatusCode::UNAUTHORIZED.into_response();
        }
    } else {
        match actor_from_token(&state.store, &token) {
            Ok(a) if a.is_owner() => {}
            _ => return StatusCode::UNAUTHORIZED.into_response(),
        }
    }
    let msg = json!({"jsonrpc":"2.0","method":"queue.changed","params":body}).to_string();
    let _ = state.tx.send(msg);
    Json(json!({"ok":true})).into_response()

    }).await
}

async fn ws_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    let token = token_from_headers(&headers).or_else(|| q.get("token").cloned());
    let actor = {
        let st = state.clone();
        let hd = headers.clone();
        match blocking(move || -> Result<Actor, auth::AuthFailure> {
            if let Some(tk) = token {
                actor_from_token(&st.store, &tk).map_err(|e| auth::AuthFailure {
                    status: if e == "unauthorized" { StatusCode::UNAUTHORIZED } else { StatusCode::INTERNAL_SERVER_ERROR },
                    message: e,
                })
            } else {
                actor_for_request(&hd, &st.store, false)
            }
        }).await {
            Ok(a) if a.can_read() => a,
            _ => return (StatusCode::UNAUTHORIZED, "unauthorized").into_response(),
        }
    };
    ws.on_upgrade(move |socket| ws_loop(socket, state, actor))
}

async fn ws_loop(mut socket: WebSocket, state: Arc<AppState>, actor: Actor) {
    let mut rx = state.tx.subscribe();
    let products: Value = match actor.vis() {
        Vis::All => json!("*"),
        Vis::Of(l) => json!(l),
    };
    let hello = json!({"jsonrpc":"2.0","method":"queue.ready","params":{"actor":actor.name,"products":products}}).to_string();
    if socket.send(Message::Text(hello.into())).await.is_err() {
        return;
    }
    loop {
        tokio::select! {
            msg = rx.recv() => match msg {
                Ok(m) => { if socket.send(Message::Text(m.into())).await.is_err() { break; } }
                Err(_) => break,
            },
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(t))) => {
                    if t.as_str().contains("\"method\":\"queue.ping\"") {
                        let _ = socket.send(Message::Text(json!({"jsonrpc":"2.0","result":{"pong":true}}).to_string().into())).await;
                    }
                }
                Some(Ok(Message::Close(_))) | None => break,
                _ => {}
            }
        }
    }
}

// ---------- HTTP API /api/oq/v1 ----------

fn etag_matches(header: Option<&str>, tag: &str) -> bool {
    match header {
        None => false,
        Some(v) => v.split(',').any(|part| {
            let p = part.trim();
            p == "*" || p == tag || p.trim_start_matches("W/") == tag.trim_start_matches("W/")
        }),
    }
}

async fn api_db_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(col): Path<String>,
    Query(qs): Query<HashMap<String, String>>,
) -> Response {
    let _permit = enter_heavy().await;
    blocking(move || -> Response {
    let actor = match auth_actor(&headers, &state.store, false) {
        Ok(a) if a.can_read() => a,
        Ok(_) => return err_json(StatusCode::FORBIDDEN, "Нужна область read или agent"),
        Err(r) => return r,
    };
    let Some(col) = collection_ok(&col) else {
        return err_json(StatusCode::NOT_FOUND, "Нет такой коллекции: checks, items, work");
    };
    let vis = with_product_filter(&actor, qs.get("product").map(|s| s.as_str()));
    let open = col == "items" && qs.get("open").map(|s| s.as_str()) == Some("1");
    let lean = col == "items" && qs.get("lean").map(|s| s.as_str()) == Some("1");
    let tag = if open {
        match query::open_items_tag(&state.store, &vis) {
            Ok(t) => t,
            Err(e) => return write_err_response(&e),
        }
    } else {
        match query::collection_tag(&state.store, col, &vis) {
            Ok(t) => t,
            Err(e) => return write_err_response(&e),
        }
    };
    let tag = if lean { format!("W/\"lean-{}\"", &tag[3..tag.len().saturating_sub(1)]) } else { tag };
    if etag_matches(headers.get("if-none-match").and_then(|v| v.to_str().ok()), &tag) {
        return (
            StatusCode::NOT_MODIFIED,
            [(header::ETAG, tag), (header::VARY, "Accept-Encoding".into())],
        )
            .into_response();
    }
    let body = if open {
        match query::list_open_items(&state.store, &vis) {
            Ok(list) => {
                let mut b = list.body();
                if let Some(o) = b.as_object_mut() {
                    o.insert("open".into(), Value::Bool(true));
                }
                b
            }
            Err(e) => return write_err_response(&e),
        }
    } else if lean {
        match query::list_items_lean(&state.store, &vis) {
            Ok(list) => list.body(),
            Err(e) => return write_err_response(&e),
        }
    } else {
        match query::list_docs(&state.store, col, &vis) {
            Ok(list) => list.body(),
            Err(e) => return write_err_response(&e),
        }
    };
    (
        StatusCode::OK,
        [(header::ETAG, tag), (header::VARY, "Accept-Encoding".into())],
        Json(body),
    )
        .into_response()

    }).await
}

async fn api_db_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((col, id)): Path<(String, String)>,
) -> Response {
    blocking(move || -> Response {
    let actor = match auth_actor(&headers, &state.store, false) {
        Ok(a) if a.can_read() => a,
        Ok(_) => return err_json(StatusCode::FORBIDDEN, "Нужна область read или agent"),
        Err(r) => return r,
    };
    let Some(col) = collection_ok(&col) else {
        return err_json(StatusCode::NOT_FOUND, "Нет такой коллекции: checks, items, work");
    };
    match query::get_doc(&state.store, col, &id, &actor.vis()) {
        Ok(Some(doc)) => ok(doc),
        Ok(None) => err_json(StatusCode::NOT_FOUND, "Нет такого документа"),
        Err(e) => write_err_response(&e),
    }

    }).await
}

fn parse_write_body(body: &Value, merge: bool) -> Result<write::WriteOptions, String> {
    let data = body.get("data").ok_or_else(|| "data — объект".to_string())?;
    if !data.is_object() {
        return Err("data — объект".into());
    }
    let if_version = match body.get("ifVersion") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) if n >= 0 => Some(n),
            _ => return Err("ifVersion должен быть неотрицательным".into()),
        },
    };
    Ok(write::WriteOptions {
        merge,
        if_version,
        if_answer_at: body.get("ifAnswerAt").and_then(|v| v.as_str()).map(|s| s.to_string()),
        takeover: body.get("takeover").and_then(|v| v.as_str()).map(|s| s.to_string()),
        release: body.get("release").and_then(|v| v.as_bool()).unwrap_or(false),
    })
}

async fn api_db_put(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((col, id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    api_db_write(state, headers, col, id, body, false).await
}

async fn api_db_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((col, id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    api_db_write(state, headers, col, id, body, true).await
}

async fn api_db_write(
    state: Arc<AppState>,
    headers: HeaderMap,
    col: String,
    id: String,
    body: Value,
    merge: bool,
) -> Response {
    blocking(move || -> Response {
    let actor = match auth_actor(&headers, &state.store, true) {
        Ok(a) if a.can_write() => a,
        Ok(_) => return err_json(StatusCode::FORBIDDEN, "Нужна область agent"),
        Err(r) => return r,
    };
    let Some(col) = collection_ok(&col) else {
        return err_json(StatusCode::NOT_FOUND, "Нет такой коллекции: checks, items, work");
    };
    let opts = match parse_write_body(&body, merge) {
        Ok(o) => o,
        Err(m) => return err_json(StatusCode::UNPROCESSABLE_ENTITY, &m),
    };
    let data = body.get("data").cloned().unwrap_or(Value::Null);
    match write::write_doc(&state.store, &actor, col, &id, &data, &opts) {
        Ok((doc, change)) => {
            emit_changed(&state, col, &id, change.get("action").and_then(Value::as_str).unwrap_or("update"));
            ok(doc)
        }
        Err(e) => write_err_response(&e),
    }

    }).await
}

async fn api_db_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((col, id)): Path<(String, String)>,
) -> Response {
    blocking(move || -> Response {
    let actor = match auth_actor(&headers, &state.store, true) {
        Ok(a) if a.is_owner() => a,
        Ok(_) => return err_json(StatusCode::FORBIDDEN, "Удаляет только владелец; агенту — archived: true"),
        Err(r) => return r,
    };
    let Some(col) = collection_ok(&col) else {
        return err_json(StatusCode::NOT_FOUND, "Нет такой коллекции: checks, items, work");
    };
    match write::delete_doc(&state.store, &actor, col, &id) {
        Ok(_) => {
            emit_changed(&state, col, &id, "delete");
            ok(json!({"ok": true}))
        }
        Err(e) => write_err_response(&e),
    }

    }).await
}

async fn api_changes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(qs): Query<HashMap<String, String>>,
) -> Response {
    let _permit = enter_heavy().await;
    blocking(move || -> Response {
    let actor = match auth_actor(&headers, &state.store, false) {
        Ok(a) if a.can_read() => a,
        Ok(_) => return err_json(StatusCode::FORBIDDEN, "Нужна область read или agent"),
        Err(r) => return r,
    };
    let cols = match collections_of(qs.get("col").map(|s| s.as_str())) {
        Ok(c) => c,
        Err(m) => return err_json(StatusCode::NOT_FOUND, &m),
    };
    let vis = with_product_filter(&actor, qs.get("product").map(|s| s.as_str()));
    let since = qs.get("since").map(|s| s.as_str());
    let paged = qs.get("paged").map(|s| s.as_str());
    let page = qs.get("page").map(|s| s.as_str());
    if paged.is_some() && paged != Some("1") {
        return err_json(StatusCode::BAD_REQUEST, "paged=1 — полный список по страницам");
    }
    if (page.is_some() || paged.is_some()) && since.is_some() {
        return err_json(StatusCode::BAD_REQUEST, "since — дельта, paged/page — полный список: одно из двух");
    }
    let mut resp = match since {
        None => match query::lists_with_cursor(&state.store, &cols, &vis) {
            Ok(v) => ok(v),
            Err(e) => write_err_response(&e),
        },
        Some(since) => {
            let re = regex::Regex::new(r"^[0-9a-z]{1,12}\.\d{1,15}$").unwrap();
            if !re.is_match(since) {
                return err_json(StatusCode::BAD_REQUEST, "since — курсор из прошлого ответа /changes");
            }
            match query::changes_since(&state.store, &cols, &vis, since) {
                Ok(query::Changes::Delta(v)) => ok(v),
                Ok(query::Changes::Resync(reason)) => {
                    (StatusCode::GONE, Json(json!({"resync": true, "reason": reason}))).into_response()
                }
                Err(e) => write_err_response(&e),
            }
        }
    };
    resp.headers_mut().insert("cache-control", "no-store".parse().unwrap());
    resp.headers_mut().insert("vary", "Accept-Encoding".parse().unwrap());
    resp

    }).await
}

async fn api_products(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    blocking(move || -> Response {
    let actor = match auth_actor(&headers, &state.store, false) {
        Ok(a) if a.can_read() => a,
        Ok(_) => return err_json(StatusCode::FORBIDDEN, "Нужна область read или agent"),
        Err(r) => return r,
    };
    ok(query::products_json(&state.store, &actor.vis()))

    }).await
}

async fn api_history(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((col, id)): Path<(String, String)>,
    Query(qs): Query<HashMap<String, String>>,
) -> Response {
    blocking(move || -> Response {
    let actor = match auth_actor(&headers, &state.store, false) {
        Ok(a) if a.can_read() => a,
        Ok(_) => return err_json(StatusCode::FORBIDDEN, "Нужна область read или agent"),
        Err(r) => return r,
    };
    let Some(col) = collection_ok(&col) else {
        return err_json(StatusCode::NOT_FOUND, "Нет такой коллекции: checks, items, work");
    };
    let limit: usize = qs.get("limit").and_then(|v| v.parse().ok()).unwrap_or(50);
    let before: Option<i64> = qs.get("before").and_then(|v| v.parse().ok());
    match query::doc_history(&state.store, col, &id, &actor.vis(), limit, before) {
        Ok(mut v) => {
            if qs.get("fields").map(|s| s.as_str()) == Some("meta") {
                if let Some(events) = v.get_mut("events").and_then(Value::as_array_mut) {
                    for e in events {
                        if let Some(o) = e.as_object_mut() {
                            o.remove("after");
                        }
                    }
                }
            }
            ok(v)
        }
        Err(e) => write_err_response(&e),
    }

    }).await
}

async fn api_item_product(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    blocking(move || -> Response {
    let actor = match auth_actor(&headers, &state.store, true) {
        Ok(a) if a.is_owner() => a,
        Ok(_) => return err_json(StatusCode::FORBIDDEN, "Продукт пункта меняет только владелец"),
        Err(r) => return r,
    };
    let to = body.get("to").and_then(Value::as_str).unwrap_or("");
    let reason = body.get("reason").and_then(Value::as_str).unwrap_or("");
    match write::change_item_product(&state.store, &actor, &id, to, reason) {
        Ok(v) => {
            emit_changed(&state, "items", &id, "product");
            emit_changed(&state, "checks", &id, "product");
            ok(v)
        }
        Err(e) => write_err_response(&e),
    }

    }).await
}

async fn api_work_product(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    blocking(move || -> Response {
    let actor = match auth_actor(&headers, &state.store, true) {
        Ok(a) if a.is_owner() => a,
        Ok(_) => return err_json(StatusCode::FORBIDDEN, "Продукт строки меняет только владелец"),
        Err(r) => return r,
    };
    let to = body.get("to").and_then(Value::as_str).unwrap_or("");
    let reason = body.get("reason").and_then(Value::as_str).unwrap_or("");
    match write::change_work_product(&state.store, &actor, &id, to, reason) {
        Ok(v) => {
            emit_changed(&state, "work", &id, "product");
            ok(v)
        }
        Err(e) => write_err_response(&e),
    }

    }).await
}

/// PR репозитория консоли за 7 дней для графика «Сколько PR ждали мёржа».
async fn api_prs(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    blocking(move || -> Response {
        let actor = match auth_actor(&headers, &state.store, false) {
            Ok(a) if a.can_read() => a,
            Ok(_) => return err_json(StatusCode::FORBIDDEN, "Нужна область read или agent"),
            Err(r) => return r,
        };
        let now = chrono::Utc::now().timestamp_millis();
        match prs::recent_prs(&state.store, github::default_transport(), &actor, now) {
            Some(v) => ok(v),
            None => err_json(StatusCode::NOT_FOUND, "Нет PR для продуктов токена: репозиторий консоли — HR"),
        }
    }).await
}

async fn api_merge_info(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
) -> Response {
    blocking(move || -> Response {
        let actor = match auth_actor(&headers, &state.store, false) {
            Ok(a) => a,
            Err(r) => return r,
        };
        if !actor.is_owner() {
            return err_json(StatusCode::FORBIDDEN, "Нужна область owner");
        }
        match github::merge_info(&state.store, github::default_transport(), &item_id, None) {
            Ok(v) => ok(v),
            Err(e) => write_err_response(&e),
        }
    }).await
}

async fn api_merge_item(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    blocking(move || -> Response {
        let actor = match auth_actor(&headers, &state.store, true) {
            Ok(a) => a,
            Err(r) => return r,
        };
        if !actor.is_owner() {
            return err_json(StatusCode::FORBIDDEN, "Нужна область owner");
        }
        let Some(sha) = body.get("sha").and_then(Value::as_str) else {
            return err_json(StatusCode::UNPROCESSABLE_ENTITY, "sha — строка с экрана подтверждения");
        };
        let version = match body.get("version") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_i64() {
                Some(n) if n >= 0 => Some(n),
                _ => return err_json(StatusCode::UNPROCESSABLE_ENTITY, "version — целое неотрицательное"),
            },
        };
        match github::merge_item(&state.store, github::default_transport(), github::global_gate(), &actor, &item_id, sha, version) {
            Ok(v) => {
                emit_changed(&state, "checks", &item_id, "update");
                emit_changed(&state, "items", &item_id, "merge");
                ok(v)
            }
            Err(e) => write_err_response(&e),
        }
    }).await
}

async fn api_redeploy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    blocking(move || -> Response {
        let actor = match auth_actor(&headers, &state.store, true) {
            Ok(a) => a,
            Err(r) => return r,
        };
        if !actor.is_owner() {
            return err_json(StatusCode::FORBIDDEN, "Нужна область owner");
        }
        match github::redeploy(&state.store, github::default_transport(), &actor) {
            Ok(msg) => ok(json!({"message": msg})),
            Err(e) => write_err_response(&e),
        }
    }).await
}


// ---------- Состояние (relay/team/sessions) и 2FA-notify ----------

fn parse_json_body(bytes: &Bytes) -> Result<Value, Response> {
    serde_json::from_slice(bytes)
        .map_err(|_| err_json(StatusCode::BAD_REQUEST, "Тело запроса — не JSON"))
}

fn auth_read(headers: &HeaderMap, store: &Store) -> Result<Actor, Response> {
    match actor_for(headers, store) {
        Ok(a) if a.can_read() => Ok(a),
        Ok(_) => Err(err_json(StatusCode::FORBIDDEN, "Нужна область read или agent")),
        Err(e) => Err(err_json(
            StatusCode::UNAUTHORIZED,
            if e == "unauthorized" { "Нужен токен очереди или вход владельца консоли" } else { &e },
        )),
    }
}

fn auth_write(headers: &HeaderMap, store: &Store) -> Result<Actor, Response> {
    match actor_for(headers, store) {
        Ok(a) if a.can_write() => Ok(a),
        Ok(_) => Err(err_json(StatusCode::FORBIDDEN, "Нужна область agent")),
        Err(e) => Err(err_json(
            StatusCode::UNAUTHORIZED,
            if e == "unauthorized" { "Нужен токен очереди или вход владельца консоли" } else { &e },
        )),
    }
}

async fn api_relay_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    blocking(move || -> Response {
        let actor = match auth_read(&headers, &state.store) { Ok(a) => a, Err(r) => return r };
        ok(state::relay::read_relay(&state.store, &actor.vis(), settings::now_ms()))
    })
    .await
}

async fn api_relay_put(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    blocking(move || -> Response {
        let actor = match auth_write(&headers, &state.store) { Ok(a) => a, Err(r) => return r };
        let v = match parse_json_body(&body) { Ok(v) => v, Err(r) => return r };
        let beat = match state::relay::parse_beat(&v) { Ok(b) => b, Err(e) => return write_err_response(&e) };
        let vis = actor.vis();
        let product = match state::relay::beat_product(&vis, beat.product.as_deref()) {
            Some(p) => p,
            None => {
                let none = matches!(&vis, Vis::Of(l) if l.is_empty());
                if beat.product.is_some() || none {
                    return err_json(StatusCode::NOT_FOUND, "Нет автопередачи для продуктов токена");
                }
                return err_json(StatusCode::UNPROCESSABLE_ENTITY, "Укажите product: токен видит несколько продуктов");
            }
        };
        // Владелец (`*`) отмечает только существующий продукт (OPS-69, п. 4): выдуманный slug иначе жил бы 24 ч.
        if matches!(&vis, Vis::All) && beat.product.is_some() {
            let known = state.store.list_products();
            if !known.is_empty() && !known.iter().any(|p| p == &product) {
                return err_json(StatusCode::NOT_FOUND, &format!("Нет такого продукта: {product}"));
            }
        }
        match state::relay::beat_relay(&state.store, &beat, &product, &vis, settings::now_ms()) {
            Ok(v) => ok(v),
            Err(e) => write_err_response(&e),
        }
    })
    .await
}

async fn api_team_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    blocking(move || -> Response {
        let _actor = match auth_read(&headers, &state.store) { Ok(a) => a, Err(r) => return r };
        ok(state::team::read_team(&state.store))
    })
    .await
}

async fn api_team_put(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    blocking(move || -> Response {
        let actor = match auth_write(&headers, &state.store) { Ok(a) => a, Err(r) => return r };
        let v = match parse_json_body(&body) { Ok(v) => v, Err(r) => return r };
        let beat = match state::team::parse_beat(&v) { Ok(b) => b, Err(e) => return write_err_response(&e) };
        match state::team::beat_team(&state.store, beat, &actor.name, settings::now_ms()) {
            Ok(v) => ok(v),
            Err(e) => write_err_response(&e),
        }
    })
    .await
}

async fn api_sessions_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    blocking(move || -> Response {
        let actor = match auth_read(&headers, &state.store) { Ok(a) => a, Err(r) => return r };
        let vis = actor.vis();
        let view = state::sessions::read_sessions(&state.store, &vis);
        let tag = state::sessions::sessions_tag(&view, &vis);
        if etag_matches(headers.get("if-none-match").and_then(|v| v.to_str().ok()), &tag) {
            return (
                StatusCode::NOT_MODIFIED,
                [(header::ETAG, tag), (header::VARY, "Accept-Encoding".to_string())],
            )
                .into_response();
        }
        (
            StatusCode::OK,
            [(header::ETAG, tag), (header::VARY, "Accept-Encoding".to_string())],
            Json(view),
        )
            .into_response()
    })
    .await
}

async fn api_sessions_put(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    blocking(move || -> Response {
        let actor = match auth_write(&headers, &state.store) { Ok(a) => a, Err(r) => return r };
        if body.len() > 64 * 1024 {
            return err_json(StatusCode::PAYLOAD_TOO_LARGE, "Слишком большой запрос");
        }
        let v = match parse_json_body(&body) { Ok(v) => v, Err(r) => return r };
        if let Err(e) = state::sessions::validate_feed(&v) {
            return write_err_response(&e);
        }
        match state::sessions::write_sessions(&state.store, &v, &actor.name, &actor.vis(), settings::now_ms()) {
            Ok(v) => ok(v),
            Err(e) => write_err_response(&e),
        }
    })
    .await
}

async fn api_notify_2fa(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    blocking(move || -> Response {
        let actor = match actor_for(&headers, &state.store) {
            Ok(a) => a,
            Err(e) => {
                return err_json(
                    StatusCode::UNAUTHORIZED,
                    if e == "unauthorized" { "Нужен токен очереди или вход владельца консоли" } else { &e },
                )
            }
        };
        if !actor.can_notify() {
            return err_json(StatusCode::FORBIDDEN, "Нужна область notify");
        }
        {
            let mut st = notify::global_state().lock().unwrap_or_else(|e| e.into_inner());
            if st.throttle(&actor.name, settings::now_ms()).is_err() {
                return err_json(
                    StatusCode::TOO_MANY_REQUESTS,
                    "Слишком много уведомлений — не больше 30 в час на токен",
                );
            }
        }
        if body.len() > 4096 {
            return err_json(StatusCode::PAYLOAD_TOO_LARGE, "Слишком большой запрос");
        }
        let v = match parse_json_body(&body) { Ok(v) => v, Err(r) => return r };
        let parsed = match notify::parse_notify(&v) {
            Ok(b) => b,
            Err(m) => return err_json(StatusCode::BAD_REQUEST, &m),
        };
        let fresh = {
            let mut st = notify::global_state().lock().unwrap_or_else(|e| e.into_inner());
            st.remember_event(&parsed, settings::now_ms())
        };
        let store = state.store.clone();
        let actor_name = actor.name.clone();
        let deliver_body = parsed.clone();
        let sender = notify::CurlSender;
        std::thread::spawn(move || {
            notify::deliver_with(&store, &deliver_body, &actor_name, &sender, settings::now_ms());
        });
        (
            StatusCode::ACCEPTED,
            Json(json!({"accepted": true, "duplicate": !fresh})),
        )
            .into_response()
    })
    .await
}

async fn healthz(State(state): State<Arc<AppState>>) -> Response {
    let st = state.clone();
    let res: Result<(), String> = blocking(move || match st.store.connect_ro() {
        Ok(_conn) => Ok(()),
        Err(e) => Err(e.message),
    }).await;
    match res {
        Ok(()) => (StatusCode::OK, Json(json!({"ok": true, "store": if state.store.is_pg() { "pg" } else { "sqlite" }}))).into_response(),
        Err(m) => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"ok": false, "error": m}))).into_response(),
    }
}

fn healthcheck_cli() -> bool {
    let port = env::var("QUEUE_RUST_PORT").ok().and_then(|v| v.parse::<u16>().ok()).unwrap_or(8798);
    let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) else { return false };
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(3)));
    if stream.write_all(b"GET /healthz HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").is_err() { return false; }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.lines().next().map(|line| line.contains(" 200 ")).unwrap_or(false)
}

#[tokio::main]
async fn main() {
    if env::args().any(|a| a == "--healthcheck") {
        std::process::exit(if healthcheck_cli() { 0 } else { 1 });
    }
    let store = match Store::from_env() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[queue-rust] {e}");
            std::process::exit(1);
        }
    };
    let mode = if store.is_pg() { "postgres" } else { "sqlite" };
    let (tx, _rx) = broadcast::channel::<String>(256);
    let state = Arc::new(AppState { store, tx });
    let app = Router::new()
        .route("/healthz", get(healthz))
        .route("/rpc", post(rpc))
        .route("/api/oq/v1/rpc", post(rpc))
        .route("/notify", post(notify))
        .route("/ws", get(ws_handler))
        .route("/api/oq/v1/ws", get(ws_handler))
        .route("/api/oq/v1/db/{col}", get(api_db_list))
        .route("/api/oq/v1/db/{col}/{id}", get(api_db_get).put(api_db_put).patch(api_db_patch).delete(api_db_delete))
        .route("/api/oq/v1/changes", get(api_changes))
        .route("/api/oq/v1/products", get(api_products))
        .route("/api/oq/v1/history/{col}/{id}", get(api_history))
        .route("/api/oq/v1/items/{id}/product", post(api_item_product))
        .route("/api/oq/v1/work/{id}/product", post(api_work_product))
        .route("/api/oq/v1/prs", get(api_prs))
        .route("/api/oq/v1/relay", get(api_relay_get).put(api_relay_put))
        .route("/api/oq/v1/team", get(api_team_get).put(api_team_put))
        .route("/api/oq/v1/sessions", get(api_sessions_get).put(api_sessions_put))
        .route("/api/oq/v1/notify", post(api_notify_2fa))
        .route("/api/oq/v1/files", get(files::list).post(files::upload))
        .route("/api/oq/v1/files/summary", get(files::summary))
        .route("/api/oq/v1/files/{id}", get(files::download).delete(files::delete_file))
        .route("/api/oq/v1/merge/{item_id}", get(api_merge_info).post(api_merge_item))
        .route("/api/oq/v1/redeploy", post(api_redeploy))
        .with_state(state.clone());
    tokio::spawn(files::sweep_loop(state.store.clone()));
    let port = env::var("QUEUE_RUST_PORT").ok().and_then(|v| v.parse::<u16>().ok()).unwrap_or(8798);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.expect("bind");
    eprintln!("[queue-rust] listening on {port} store={mode}");
    axum::serve(listener, app).await.expect("serve");
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use sha2::{Digest, Sha256};
    use std::{fs, time::{SystemTime, UNIX_EPOCH}};

    pub(crate) fn temp_db() -> String {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("queue-rust-test-{n}.db"));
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

    fn store_of(path: &str) -> Store {
        Store { backend: store::Backend::Sqlite(path.into()), token_db: path.into() }
    }

    #[test]
    fn token_actor_keeps_scopes_and_products() {
        let path = temp_db();
        let store = store_of(&path);
        let conn = Connection::open(&path).unwrap();
        let token = "oq_test_token_for_unit_test";
        let hash = hex::encode(Sha256::digest(token.as_bytes()));
        conn.execute("insert into oq_tokens(name, hash, scopes, products, created_at) values ('smoke', ?1, 'read', '[\"hr-helper\"]', 1)", [&hash]).unwrap();
        let actor = actor_from_token(&store, token).unwrap();
        assert_eq!(actor.name, "token:smoke");
        assert_eq!(actor.scopes, vec!["read"]);
        assert!(can_see(&actor, "hr-helper"));
        assert!(!can_see(&actor, "taibe"));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn bad_and_foreign_tokens_are_rejected() {
        let path = temp_db();
        let store = store_of(&path);
        assert!(actor_from_token(&store, "not-a-token").is_err());
        assert!(actor_from_token(&store, "oq_missing").is_err());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn only_owner_sees_all_products() {
        let owner = Actor { name: "owner".into(), scopes: vec!["owner".into()], products: vec![] };
        assert!(can_see(&owner, "any-product"));
        let reader = Actor { name: "reader".into(), scopes: vec!["read".into()], products: vec!["*".into()] };
        assert!(!can_see(&reader, "any-product"));
    }

    #[test]
    fn lean_items_drops_bodies_of_done_and_archived() {
        let path = temp_db();
        let store = store_of(&path);
        let conn = Connection::open(&path).unwrap();
        let insert = |collection: &str, id: &str, data: serde_json::Value| {
            conn.execute(
                "insert into oq_docs(collection,id,data_json,version,created_at,updated_at,product) values (?1,?2,?3,1,100,100,'hr-helper')",
                rusqlite::params![collection, id, data.to_string()],
            ).unwrap();
        };
        insert("items", "d-open", json!({"kind":"server","title":"Открытый","body":"тело","cmd":"echo 1"}));
        insert("items", "d-done", json!({"kind":"server","title":"Закрытый","body":"тело","cmd":"echo 2","after":"после"}));
        insert("items", "d-arch", json!({"kind":"server","title":"Архив","body":"тело","archived":true}));
        insert("checks", "d-done", json!({"done":true,"at":"2026-12-01T00:00:00Z"}));
        let list = query::list_items_lean(&store, &store::Vis::All).unwrap();
        assert_eq!(list.docs.len(), 2);
        let open = list.docs.iter().find(|d| d["id"] == "d-open").unwrap();
        assert_eq!(open["data"]["body"], "тело");
        let done = list.docs.iter().find(|d| d["id"] == "d-done").unwrap();
        assert!(done["data"].get("body").is_none());
        assert!(done["data"].get("cmd").is_none());
        assert_eq!(done["data"]["lean"], true);
        let _ = fs::remove_file(path);
    }

    async fn rpc_call(state: &Arc<AppState>, auth: &str, method: &str, params: Value) -> (StatusCode, Value) {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", axum::http::HeaderValue::from_str(&format!("Bearer {auth}")).unwrap());
        let res = rpc(State(state.clone()), headers, Json(json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}))).await;
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice::<Value>(&bytes).unwrap())
    }

    #[tokio::test]
    async fn internal_token_only_opens_files_sweep() {
        let path = temp_db();
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("create table settings (key text primary key, value text not null, updated_at integer not null default 0);").unwrap();
        let read_token = "oq_read_only_test_token";
        let hash = hex::encode(Sha256::digest(read_token.as_bytes()));
        conn.execute(
            "insert into oq_tokens(name, hash, scopes, products, created_at) values ('reader', ?1, 'read', '[\"hr-helper\"]', 1)",
            [&hash],
        ).unwrap();
        let store = Store { backend: store::Backend::Sqlite(path.clone().into()), token_db: path.clone() };
        settings::write_setting(&store, "oq-files-sweep-last", &json!({"at": 7, "refused": true, "reason": "проверка", "suspicious": 3})).unwrap();
        let (tx, _rx) = broadcast::channel(8);
        let state = Arc::new(AppState { store, tx });
        let secret = "internal-secret-test";
        env::set_var("QUEUE_RUST_INTERNAL_TOKEN", secret);

        let (status, body) = rpc_call(&state, secret, "queue.list", json!({"collection": "items"})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "queue.list по внутреннему секрету: {body}");
        assert_eq!(body["error"]["code"], -32001);

        let (status, _) = rpc_call(&state, secret, "queue.delete", json!({"collection": "items", "id": "x"})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "queue.delete по внутреннему секрету");

        let (status, body) = rpc_call(&state, secret, "queue.filesSweep", json!({})).await;
        assert_eq!(status, StatusCode::OK, "queue.filesSweep: {body}");
        assert_eq!(body["result"]["refused"], true);
        assert_eq!(body["result"]["suspicious"], 3);

        let (status, body) = rpc_call(&state, read_token, "queue.filesSweep", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["error"]["code"], -32003, "токен чтения не видит итог уборки: {body}");

        env::remove_var("QUEUE_RUST_INTERNAL_TOKEN");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn pg_unavailable_is_503_and_not_bypassable() {
        let e = write::WriteError::pg("error connecting to server");
        assert_eq!(e.status, 503);
        assert_eq!(e.message, "Хранилище очереди временно недоступно — повторите позже");
        let e = write::WriteError::pg("db error: ERROR: relation \"oq.docs\" does not exist");
        assert_eq!(e.status, 500);
        assert_eq!(e.message, "pg: db error: ERROR: relation \"oq.docs\" does not exist");
        let err = store::Conn::pg("postgres://oq:oq@127.0.0.1:1/oq").err().expect("порт 1 не отвечает");
        assert_eq!(err.status, 503);
        let res = err_json(StatusCode::SERVICE_UNAVAILABLE, "занято");
        assert_eq!(res.headers().get(header::RETRY_AFTER).unwrap(), "5");
    }
}
