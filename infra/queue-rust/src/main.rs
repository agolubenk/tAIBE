use axum::{
    extract::{ws::{Message, WebSocket, WebSocketUpgrade}, Query, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, env, sync::Arc};
use tokio::sync::broadcast;

mod write;

#[derive(Clone)]
struct AppState {
    db_path: String,
    tx: broadcast::Sender<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct Actor {
    pub(crate) name: String,
    pub(crate) scopes: Vec<String>,
    pub(crate) products: Vec<String>,
}

fn db_path() -> String {
    env::var("OQ_DB_PATH").unwrap_or_else(|_| "data/ops.db".into())
}

fn open_ro(path: &str) -> Result<Connection, String> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI)
        .map_err(|e| format!("db: {e}"))
}

fn actor_from_token(path: &str, token: &str) -> Result<Actor, String> {
    if !token.starts_with("oq_") || token.len() > 200 {
        return Err("unauthorized".into());
    }
    let hash = hex::encode(Sha256::digest(token.as_bytes()));
    let conn = open_ro(path)?;
    let mut stmt = conn
        .prepare("select name, scopes, products from oq_tokens where hash = ?1 and revoked_at is null and (expires_at is null or expires_at > strftime('%s','now') * 1000) limit 1")
        .map_err(|e| format!("db: {e}"))?;
    let row = stmt.query_row([hash], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?))
    }).map_err(|_| "unauthorized".to_string())?;
    let scopes: Vec<String> = row.1.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    let products: Vec<String> = row.2.and_then(|p| serde_json::from_str::<Vec<String>>(&p).ok()).unwrap_or_default();
    Ok(Actor { name: format!("token:{}", row.0), scopes, products })
}

fn token_from_headers(headers: &HeaderMap) -> Option<String> {
    headers.get("authorization")?.to_str().ok()?
        .strip_prefix("Bearer ").or_else(|| headers.get("authorization")?.to_str().ok()?.strip_prefix("bearer "))
        .map(|s| s.trim().to_string())
}

fn actor_for(headers: &HeaderMap, path: &str) -> Result<Actor, String> {
    let token = token_from_headers(headers).ok_or_else(|| "unauthorized".to_string())?;
    actor_from_token(path, &token)
}

pub(crate) fn can_see(actor: &Actor, product: &str) -> bool {
    actor.scopes.iter().any(|s| s == "owner") || actor.products.iter().any(|p| p == product)
}

pub(crate) fn can_write(actor: &Actor) -> bool {
    actor.scopes.iter().any(|s| s == "owner" || s == "agent")
}

pub(crate) fn list_products(path: &str) -> Vec<String> {
    match open_ro(path) {
        Ok(conn) => conn
            .prepare("select slug from oq_products")
            .ok()
            .and_then(|mut stmt| stmt.query_map([], |r| r.get::<_, String>(0)).ok().map(|rows| rows.flatten().collect()))
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn ok(v: Value) -> axum::response::Response { (StatusCode::OK, Json(v)).into_response() }

fn can_read(actor: &Actor) -> bool {
    actor.scopes.iter().any(|s| matches!(s.as_str(), "read" | "agent" | "owner"))
}

fn api_error(id: Value, e: &write::WriteError) -> Value {
    let code = match e.status { 403 => -32003, 404 => -32004, 409 => -32009, 422 => -32022, _ => -32000 };
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":e.message,"data":{"status":e.status}}})
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

async fn rpc(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> axum::response::Response {
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = body.get("params").cloned().unwrap_or_else(|| json!({}));
    if method == "queue.ping" {
        return ok(json!({"jsonrpc":"2.0","id":id,"result":{"pong":true}}));
    }
    let actor = match actor_for(&headers, &state.db_path) {
        Ok(a) => a,
        Err(e) => { let status = if e == "unauthorized" { StatusCode::UNAUTHORIZED } else { StatusCode::INTERNAL_SERVER_ERROR }; return (status, Json(rpc_error(id, -32001, &e))).into_response(); }
    };
    if !can_read(&actor) {
        return ok(rpc_error(id, -32003, "forbidden"));
    }
    match method {
        "queue.list" => {
            let col = match params.get("collection").and_then(|v| v.as_str()) {
                Some(c) if matches!(c, "items" | "checks" | "work") => c,
                _ => return ok(rpc_error(id, -32602, "collection must be items|checks|work")),
            };
            let conn = match open_ro(&state.db_path) { Ok(c) => c, Err(e) => return ok(rpc_error(id, -32603, &e)) };
            let sql = "select id, data_json, version, updated_at, created_at, product from oq_docs where collection = ?1 order by created_at, id";
            let mut stmt = match conn.prepare(sql) { Ok(s) => s, Err(e) => return ok(rpc_error(id, -32603, &e.to_string())) };
            let rows = stmt.query_map([col], |r| {
                let data: String = r.get(1)?;
                let product: String = r.get(5).unwrap_or_default();
                Ok((r.get::<_, String>(0)?, data, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?, product))
            });
            let mut docs = Vec::new();
            if let Ok(rows) = rows {
                for row in rows.flatten() {
                    if !can_see(&actor, &row.5) { continue; }
                    let data: Value = serde_json::from_str(&row.1).unwrap_or(Value::Null);
                    docs.push(json!({"id":row.0,"data":data,"version":row.2,"updatedAt":row.3,"createdAt":row.4,"product":row.5}));
                }
            }
            ok(json!({"jsonrpc":"2.0","id":id,"result":{"collection":col,"docs":docs}}))
        }
        "queue.get" => {
            let col = match params.get("collection").and_then(|v| v.as_str()) { Some(c) if matches!(c, "items" | "checks" | "work") => c, _ => return ok(rpc_error(id, -32602, "collection must be items|checks|work")) };
            let doc_id = match params.get("id").and_then(|v| v.as_str()) { Some(s) => s, None => return ok(rpc_error(id, -32602, "id required")) };
            let conn = match open_ro(&state.db_path) { Ok(c) => c, Err(e) => return ok(rpc_error(id, -32603, &e)) };
            let mut stmt = match conn.prepare("select id, data_json, version, updated_at, created_at, product from oq_docs where collection = ?1 and id = ?2 limit 1") { Ok(s) => s, Err(e) => return ok(rpc_error(id, -32603, &e.to_string())) };
            let row = stmt.query_row([col, doc_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?, r.get::<_, String>(5)?))).ok();
            let result = row.and_then(|r| if !can_see(&actor, &r.5) { None } else { Some(json!({"id":r.0,"data":serde_json::from_str::<Value>(&r.1).unwrap_or(Value::Null),"version":r.2,"updatedAt":r.3,"createdAt":r.4,"product":r.5})) });
            ok(json!({"jsonrpc":"2.0","id":id,"result":result}))
        }
        "queue.put" | "queue.patch" | "queue.delete" => {
            let col = match params.get("collection").and_then(|v| v.as_str()) {
                Some(c) if matches!(c, "items" | "checks" | "work") => c,
                _ => return ok(rpc_error(id, -32602, "collection must be items|checks|work")),
            };
            let doc_id = match params.get("id").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return ok(rpc_error(id, -32602, "id required")),
            };
            if method == "queue.delete" {
                return match write::delete_doc(&state.db_path, &actor, col, doc_id) {
                    Ok(change) => {
                        let _ = state.tx.send(json!({"jsonrpc":"2.0","method":"queue.changed","params":change}).to_string());
                        ok(json!({"jsonrpc":"2.0","id":id,"result":change}))
                    }
                    Err(e) => ok(api_error(id, &e)),
                };
            }
            let data = match params.get("data") {
                Some(d) if d.is_object() => d,
                _ => return ok(rpc_error(id, -32602, "data object required")),
            };
            let merge = method == "queue.patch";
            let if_version = params.get("ifVersion").and_then(|v| v.as_i64());
            let if_answer_at = params.get("ifAnswerAt").and_then(|v| v.as_str());
            match write::write_doc(&state.db_path, &actor, col, doc_id, data, merge, if_version, if_answer_at) {
                Ok((doc, change)) => {
                    let _ = state.tx.send(json!({"jsonrpc":"2.0","method":"queue.changed","params":change}).to_string());
                    ok(json!({"jsonrpc":"2.0","id":id,"result":doc}))
                }
                Err(e) => ok(api_error(id, &e)),
            }
        }
        _ => ok(rpc_error(id, -32601, "method not found")),
    }
}

async fn notify(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let token = token_from_headers(&headers).unwrap_or_default();
    if let Ok(secret) = env::var("QUEUE_RUST_INTERNAL_TOKEN") {
        if token != secret { return StatusCode::UNAUTHORIZED.into_response(); }
    } else {
        match actor_from_token(&state.db_path, &token) {
            Ok(a) if a.scopes.iter().any(|s| s == "owner") => {}
            _ => return StatusCode::UNAUTHORIZED.into_response(),
        }
    }
    let msg = json!({"jsonrpc":"2.0","method":"queue.changed","params":body}).to_string();
    let _ = state.tx.send(msg);
    Json(json!({"ok":true})).into_response()
}

async fn ws_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    let token = token_from_headers(&headers).or_else(|| q.get("token").cloned()).unwrap_or_default();
    let actor = match actor_from_token(&state.db_path, &token) {
        Ok(a) if can_read(&a) => a,
        _ => return (StatusCode::UNAUTHORIZED, "unauthorized").into_response(),
    };
    ws.on_upgrade(move |socket| ws_loop(socket, state, actor))
}

async fn ws_loop(mut socket: WebSocket, state: Arc<AppState>, actor: Actor) {
    let mut rx = state.tx.subscribe();
    let hello = json!({"jsonrpc":"2.0","method":"queue.ready","params":{"actor":actor.name,"products":actor.products}}).to_string();
    if socket.send(Message::Text(hello.into())).await.is_err() { return; }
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

#[tokio::main]
async fn main() {
    let db = db_path();
    let (tx, _rx) = broadcast::channel::<String>(256);
    let state = Arc::new(AppState { db_path: db, tx });
    let app = Router::new()
        .route("/healthz", get(|| async { Json(json!({"ok":true})) }))
        .route("/rpc", post(rpc))
        .route("/notify", post(notify))
        .route("/ws", get(ws_handler))
        .with_state(state);
    let port = env::var("QUEUE_RUST_PORT").ok().and_then(|v| v.parse::<u16>().ok()).unwrap_or(8798);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.expect("bind");
    eprintln!("[queue-rust] listening on {port} db={}", db_path());
    axum::serve(listener, app).await.expect("serve");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::{SystemTime, UNIX_EPOCH}};

    fn setup() -> (String, String) {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("queue-rust-test-{n}.db"));
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "create table oq_docs (collection text not null, id text not null, data_json text not null, version integer not null default 1, created_at integer not null, updated_at integer not null, updated_by text not null default '', product text not null default 'hr-helper', primary key(collection,id));
             create table oq_tokens (id integer primary key autoincrement, name text not null, hash text not null unique, scopes text not null, products text not null default '[\"hr-helper\"]', created_at integer, last_used_at integer, revoked_at integer, expires_at integer);",
        ).unwrap();
        let token = "oq_test_token_for_unit_test".to_string();
        let hash = hex::encode(Sha256::digest(token.as_bytes()));
        conn.execute("insert into oq_tokens(name, hash, scopes, products, created_at) values (?1, ?2, ?3, ?4, 1)", ("smoke", hash, "read", "[\"hr-helper\"]")).unwrap();
        (path.to_string_lossy().to_string(), token)
    }

    #[test]
    fn token_actor_keeps_scopes_and_products() {
        let (path, token) = setup();
        let actor = actor_from_token(&path, &token).unwrap();
        assert_eq!(actor.name, "token:smoke");
        assert_eq!(actor.scopes, vec!["read"]);
        assert!(can_see(&actor, "hr-helper"));
        assert!(!can_see(&actor, "taibe"));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn bad_and_foreign_tokens_are_rejected() {
        let (path, _) = setup();
        assert!(actor_from_token(&path, "not-a-token").is_err());
        assert!(actor_from_token(&path, "oq_missing").is_err());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn only_owner_sees_all_products() {
        let owner = Actor { name: "owner".into(), scopes: vec!["owner".into()], products: vec![] };
        assert!(can_see(&owner, "any-product"));
        let reader = Actor { name: "reader".into(), scopes: vec!["read".into()], products: vec!["*".into()] };
        assert!(!can_see(&reader, "any-product"));
    }
}
