//! Кто обращается к очереди — порт `server/queue/auth.ts`.
//!
//! Токен (агенты любых аккаунтов, бот очереди, `Bearer oq_…`) или сессия владельца консоли
//! (cookie `ops_session`; изменяющий запрос с сессией требует `X-Ops-Csrf: 1`).
//! Область `notify` — отдельно: токен только с ней не читает и не пишет очередь.

use crate::store::Store;
use crate::Actor;
use axum::http::{HeaderMap, StatusCode};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const SESSION_COOKIE: &str = "ops_session";
const TOKEN_PREFIX: &str = "oq_";
const SSO_RECHECK_MS: i64 = 15_000;
const SSO_ACTION_FRESH_MS: i64 = 3_000;
const SSO_RETRY_VIEW_MS: i64 = 60_000;
const SSO_RETRY_ACTION_MS: i64 = 10_000;
const SSO_ACTION_RECHECKS_PER_MIN: usize = 20;

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

#[derive(Debug)]
pub struct AuthFailure {
    pub status: StatusCode,
    pub message: String,
}

impl AuthFailure {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
}

/// Токен только с notify (события 2FA от backend продукта) — ни страницы /queue, ни чтения, ни записи.
pub fn notify_only(a: &Actor) -> bool {
    !a.scopes.is_empty() && a.scopes.iter().all(|s| s == "notify")
}

pub fn token_from_headers(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get("authorization")?.to_str().ok()?.trim();
    let mut parts = raw.split_whitespace();
    let scheme = parts.next()?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    Some(token.to_string())
}

pub fn actor_from_token(store: &Store, token: &str) -> Result<Actor, String> {
    if !token.starts_with(TOKEN_PREFIX) || token.len() > 200 {
        return Err("unauthorized".into());
    }
    let hash = hex::encode(Sha256::digest(token.as_bytes()));
    let conn = store.sqlite_token_conn()?;
    let mut stmt = conn
        .prepare("select name, scopes, products from oq_tokens where hash = ?1 and revoked_at is null and (expires_at is null or expires_at > strftime('%s','now') * 1000) limit 1")
        .map_err(|e| format!("db: {e}"))?;
    let row = stmt
        .query_row([hash], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|_| "unauthorized".to_string())?;
    let scopes: Vec<String> = row
        .1
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let products: Vec<String> = row
        .2
        .and_then(|p| serde_json::from_str::<Vec<String>>(&p).ok())
        .unwrap_or_default();
    Ok(Actor { name: format!("token:{}", row.0), scopes, products })
}

pub fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    for hv in headers.get_all("cookie") {
        if let Ok(raw) = hv.to_str() {
            for part in raw.split(';') {
                if let Some((k, v)) = part.trim().split_once('=') {
                    if k.trim() == name && !v.is_empty() {
                        return Some(v.to_string());
                    }
                }
            }
        }
    }
    None
}

#[derive(Clone, Debug)]
struct SessionUser {
    id: i64,
    email: String,
    name: String,
    role: String,
    platform_id: Option<String>,
    sso_checked_at: Option<i64>,
}

struct SessionResolution {
    user: SessionUser,
    #[allow(dead_code)]
    outage: bool,
    throttled: bool,
}

fn sqlite_truthy(v: rusqlite::types::Value) -> bool {
    match v {
        rusqlite::types::Value::Integer(i) => i != 0,
        rusqlite::types::Value::Real(f) => f != 0.0,
        rusqlite::types::Value::Text(s) => s == "1" || s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn resolve_session(store: &Store, token: Option<&str>) -> Result<Option<SessionUser>, String> {
    let Some(token) = token else { return Ok(None) };
    if token.is_empty() || token.len() > 128 {
        return Ok(None);
    }
    let hash = hex::encode(Sha256::digest(token.as_bytes()));
    let conn = store.sqlite_token_conn()?;
    let now = now_ms();
    let row = conn
        .query_row(
            "select u.id, u.email, u.name, u.role, u.disabled, u.platform_id, u.sso_checked_at \
             from sessions s join users u on u.id = s.user_id \
             where s.token_hash = ?1 and s.expires_at > ?2 limit 1",
            rusqlite::params![hash, now],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, rusqlite::types::Value>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<i64>>(6)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("db: {e}"))?;
    let Some((id, email, name, role, disabled, platform_id, sso_checked_at)) = row else {
        return Ok(None);
    };
    if sqlite_truthy(disabled) {
        return Ok(None);
    }
    Ok(Some(SessionUser { id, email, name, role, platform_id, sso_checked_at }))
}

fn sso_config() -> Option<(String, String)> {
    let api = std::env::var("OPS_SSO_API_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("OPS_SSO_PRODUCT_URL").ok().filter(|s| !s.trim().is_empty()))?;
    let secret = std::env::var("OPS_SSO_CLIENT_SECRET").ok().filter(|s| !s.trim().is_empty())?;
    Some((api.trim_end_matches('/').to_string(), secret))
}

fn outage_at() -> &'static Mutex<HashMap<i64, i64>> {
    static M: OnceLock<Mutex<HashMap<i64, i64>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}
fn throttled_at() -> &'static Mutex<HashMap<i64, i64>> {
    static M: OnceLock<Mutex<HashMap<i64, i64>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}
fn action_checks() -> &'static Mutex<HashMap<i64, Vec<i64>>> {
    static M: OnceLock<Mutex<HashMap<i64, Vec<i64>>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_map(m: &Mutex<HashMap<i64, i64>>, id: i64) -> Option<i64> {
    m.lock().ok().and_then(|g| g.get(&id).copied())
}
fn set_map(m: &Mutex<HashMap<i64, i64>>, id: i64, v: i64) {
    if let Ok(mut g) = m.lock() {
        g.insert(id, v);
    }
}
fn del_map(m: &Mutex<HashMap<i64, i64>>, id: i64) {
    if let Ok(mut g) = m.lock() {
        g.remove(&id);
    }
}

fn general_outage_cap_min(store: &Store) -> i64 {
    let Ok(conn) = store.sqlite_token_conn() else { return 0 };
    let raw: Result<String, _> =
        conn.query_row("select value from settings where key = 'general' limit 1", [], |r| r.get(0));
    let Ok(raw) = raw else { return 0 };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|v| v.get("ssoOutageMaxMin").and_then(Value::as_i64))
        .unwrap_or(0)
}

fn take_action_check(user_id: i64, now: i64) -> bool {
    let Ok(mut g) = action_checks().lock() else { return true };
    let times = g.entry(user_id).or_default();
    times.retain(|t| now - *t < 60_000);
    if times.len() >= SSO_ACTION_RECHECKS_PER_MIN {
        return false;
    }
    times.push(now);
    true
}

fn open_rw(store: &Store) -> Result<Connection, String> {
    Connection::open(&store.token_db).map_err(|e| format!("db: {e}"))
}

fn curl_introspect(api: &str, secret: &str, platform_id: &str) -> Result<(u16, String), String> {
    let body = json!({"platform_admin_id": platform_id, "client_secret": secret}).to_string();
    let out = std::process::Command::new("curl")
        .arg("-sS")
        .arg("--max-time")
        .arg("2")
        .arg("-X")
        .arg("POST")
        .arg("-H")
        .arg("Content-Type: application/json")
        .arg("-d")
        .arg(&body)
        .arg("-w")
        .arg("\n%{http_code}")
        .arg(format!("{api}/api/v1/platform/ops-sso/introspect"))
        .output()
        .map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let (text, code) = match stdout.rsplit_once('\n') {
        Some((t, c)) => (t.to_string(), c.trim().parse::<u16>().unwrap_or(0)),
        None => (String::new(), stdout.trim().parse::<u16>().unwrap_or(0)),
    };
    if code == 0 {
        return Err("платформа недоступна".into());
    }
    Ok((code, text))
}

fn recheck_sso(
    store: &Store,
    user: &SessionUser,
    platform_id: &str,
    action: bool,
    now: i64,
) -> Result<Option<SessionResolution>, String> {
    let Some((api, secret)) = sso_config() else {
        return Ok(None);
    };
    let outage = |throttled: bool| -> Option<SessionResolution> {
        set_map(outage_at(), user.id, now);
        if action && throttled {
            set_map(throttled_at(), user.id, now);
        } else {
            del_map(throttled_at(), user.id);
        }
        Some(SessionResolution { user: user.clone(), outage: true, throttled })
    };
    let (status, text) = match curl_introspect(&api, &secret, platform_id) {
        Ok(r) => r,
        Err(_) => return Ok(outage(false)),
    };
    if status >= 500 || status == 429 {
        return Ok(outage(status == 429));
    }
    if !(200..300).contains(&status) {
        return Ok(None);
    }
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return Ok(None);
    };
    let Some(active) = v.get("active").and_then(Value::as_bool) else {
        return Ok(None);
    };
    if !active {
        let conn = open_rw(store)?;
        let _ = conn.execute("delete from sessions where user_id = ?1", [user.id]);
        return Ok(None);
    }
    let role = v.get("console_role").and_then(Value::as_str).unwrap_or("");
    if !matches!(role, "owner" | "operator") {
        return Ok(None);
    }
    let email = v.get("email").and_then(Value::as_str).unwrap_or("").trim().to_lowercase();
    let name = v.get("name").and_then(Value::as_str).unwrap_or("").to_string();
    if email.is_empty() {
        return Ok(None);
    }
    del_map(outage_at(), user.id);
    del_map(throttled_at(), user.id);
    let conn = open_rw(store)?;
    let clash: Option<i64> = conn
        .query_row(
            "select id from users where email = ?1 and id <> ?2 limit 1",
            rusqlite::params![email, user.id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("db: {e}"))?;
    let new_email = if clash.is_some() { user.email.clone() } else { email.clone() };
    conn.execute(
        "update users set role = ?1, name = ?2, email = ?3, sso_checked_at = ?4 where id = ?5",
        rusqlite::params![role, name, new_email, now, user.id],
    )
    .map_err(|e| format!("db: {e}"))?;
    Ok(Some(SessionResolution {
        user: SessionUser {
            id: user.id,
            email: new_email,
            name,
            role: role.to_string(),
            platform_id: user.platform_id.clone(),
            sso_checked_at: Some(now),
        },
        outage: false,
        throttled: false,
    }))
}

fn resolve_active_session(
    store: &Store,
    token: Option<&str>,
    action: bool,
) -> Result<Option<SessionResolution>, String> {
    let Some(user) = resolve_session(store, token)? else {
        return Ok(None);
    };
    let Some(platform_id) = user.platform_id.clone() else {
        return Ok(Some(SessionResolution { user, outage: false, throttled: false }));
    };
    if sso_config().is_none() {
        return Ok(None);
    }
    let now = now_ms();
    let checked_at = user.sso_checked_at.unwrap_or(0);
    let failed_at = get_map(outage_at(), user.id);
    let in_outage = failed_at.map(|f| f > checked_at).unwrap_or(false);
    let cap_ms = general_outage_cap_min(store) * 60_000;
    let over_cap = cap_ms > 0 && now - checked_at >= cap_ms;
    if in_outage && over_cap {
        return Ok(None);
    }
    let fresh = now - checked_at < if action { SSO_ACTION_FRESH_MS } else { SSO_RECHECK_MS };
    let paused = in_outage
        && failed_at
            .map(|f| now < f + if action { SSO_RETRY_ACTION_MS } else { SSO_RETRY_VIEW_MS })
            .unwrap_or(false);
    if fresh || paused {
        let throttled = action
            && in_outage
            && get_map(throttled_at(), user.id).map(|t| t > checked_at).unwrap_or(false);
        return Ok(Some(SessionResolution { user, outage: in_outage, throttled }));
    }
    if action && !take_action_check(user.id, now) {
        return Ok(Some(SessionResolution { user, outage: in_outage, throttled: true }));
    }
    let Some(res) = recheck_sso(store, &user, &platform_id, action, now)? else {
        return Ok(None);
    };
    if res.outage {
        if cap_ms > 0 && now - checked_at >= cap_ms {
            return Ok(None);
        }
        return Ok(Some(SessionResolution {
            user: res.user,
            outage: true,
            throttled: action && res.throttled,
        }));
    }
    Ok(Some(res))
}

/// Актор запроса или null: Bearer-токен, иначе сессия владельца консоли.
pub fn resolve_actor(
    headers: &HeaderMap,
    store: &Store,
    action: bool,
) -> Result<Option<Actor>, AuthFailure> {
    if let Some(bearer) = token_from_headers(headers) {
        return match actor_from_token(store, &bearer) {
            Ok(a) => Ok(Some(a)),
            Err(e) if e == "unauthorized" => Ok(None),
            Err(e) => Err(AuthFailure::new(StatusCode::INTERNAL_SERVER_ERROR, e)),
        };
    }
    let session = cookie_value(headers, SESSION_COOKIE);
    let resolved = resolve_active_session(store, session.as_deref(), action)
        .map_err(|e| AuthFailure::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let Some(res) = resolved else {
        return Ok(None);
    };
    if res.throttled {
        return Err(AuthFailure::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "Платформа временно ограничила сверку доступа — повторите через минуту",
        ));
    }
    if res.user.role != "owner" {
        return Ok(None);
    }
    Ok(Some(Actor {
        name: format!("console:{}", res.user.email),
        scopes: vec!["owner".into()],
        products: vec!["*".into()],
    }))
}

/// `requireQueueActor`: актор обязателен; изменяющий запрос с сессией требует `X-Ops-Csrf: 1`.
pub fn actor_for_request(
    headers: &HeaderMap,
    store: &Store,
    mutating: bool,
) -> Result<Actor, AuthFailure> {
    let auth_present = headers.get("authorization").is_some();
    let actor = resolve_actor(headers, store, mutating)?
        .ok_or_else(|| AuthFailure::new(StatusCode::UNAUTHORIZED, "Нужен токен очереди или вход владельца консоли"))?;
    if mutating && !auth_present {
        let csrf = headers.get("x-ops-csrf").and_then(|v| v.to_str().ok());
        if csrf != Some("1") {
            return Err(AuthFailure::new(StatusCode::FORBIDDEN, "Нет CSRF-заголовка"));
        }
    }
    Ok(actor)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use rusqlite::Connection;

    fn auth_db() -> String {
        let path = crate::tests::temp_db();
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "create table users (id integer primary key autoincrement, email text not null, name text not null default '', role text not null default 'viewer', disabled integer not null default 0, platform_id text, sso_checked_at integer);
             create table sessions (id integer primary key autoincrement, token_hash text not null unique, user_id integer not null, expires_at integer not null, created_at integer, ip text not null default '');",
        )
        .unwrap();
        path
    }

    fn store_of(path: &str) -> Store {
        Store { backend: crate::store::Backend::Sqlite(path.into()), token_db: path.into() }
    }

    fn headers_with(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
        }
        h
    }

    fn insert_user(conn: &Connection, email: &str, role: &str, disabled: i64, platform_id: Option<&str>) -> i64 {
        conn.execute(
            "insert into users(email, name, role, disabled, platform_id) values (?1, 'User', ?2, ?3, ?4)",
            rusqlite::params![email, role, disabled, platform_id],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    fn insert_session(conn: &Connection, token: &str, user_id: i64, expires_at: i64) {
        let hash = hex::encode(Sha256::digest(token.as_bytes()));
        conn.execute(
            "insert into sessions(token_hash, user_id, expires_at) values (?1, ?2, ?3)",
            rusqlite::params![hash, user_id, expires_at],
        )
        .unwrap();
    }

    #[test]
    fn owner_session_cookie_and_csrf() {
        let path = auth_db();
        let store = store_of(&path);
        let conn = Connection::open(&path).unwrap();
        let uid = insert_user(&conn, "owner@x.test", "owner", 0, None);
        insert_session(&conn, "sess-token-1", uid, now_ms() + 60_000);
        let headers = headers_with(&[("cookie", "other=1; ops_session=sess-token-1; x=2")]);

        let actor = actor_for_request(&headers, &store, false).unwrap();
        assert_eq!(actor.name, "console:owner@x.test");
        assert_eq!(actor.scopes, vec!["owner"]);
        assert_eq!(actor.products, vec!["*"]);

        let err = actor_for_request(&headers, &store, true).unwrap_err();
        assert_eq!(err.status, StatusCode::FORBIDDEN);
        assert_eq!(err.message, "Нет CSRF-заголовка");
        let with_csrf = headers_with(&[("cookie", "ops_session=sess-token-1"), ("x-ops-csrf", "1")]);
        assert!(actor_for_request(&with_csrf, &store, true).is_ok());

        // Просроченная сессия — 401.
        insert_session(&conn, "expired-token", uid, now_ms() - 1);
        let expired = headers_with(&[("cookie", "ops_session=expired-token")]);
        let err = actor_for_request(&expired, &store, false).unwrap_err();
        assert_eq!(err.status, StatusCode::UNAUTHORIZED);

        // Не owner — не актор очереди.
        let op = insert_user(&conn, "op@x.test", "operator", 0, None);
        insert_session(&conn, "op-token", op, now_ms() + 60_000);
        let op_headers = headers_with(&[("cookie", "ops_session=op-token")]);
        assert!(resolve_actor(&op_headers, &store, false).unwrap().is_none());

        // Заблокированный — не актор.
        let dis = insert_user(&conn, "dis@x.test", "owner", 1, None);
        insert_session(&conn, "dis-token", dis, now_ms() + 60_000);
        let dis_headers = headers_with(&[("cookie", "ops_session=dis-token")]);
        assert!(resolve_actor(&dis_headers, &store, false).unwrap().is_none());

        // SSO-учётка без настроенного SSO — 401 (fail-closed).
        let sso = insert_user(&conn, "sso@x.test", "owner", 0, Some("platform-1"));
        insert_session(&conn, "sso-token", sso, now_ms() + 60_000);
        std::env::remove_var("OPS_SSO_API_URL");
        std::env::remove_var("OPS_SSO_PRODUCT_URL");
        std::env::remove_var("OPS_SSO_CLIENT_SECRET");
        let sso_headers = headers_with(&[("cookie", "ops_session=sso-token")]);
        assert!(resolve_actor(&sso_headers, &store, false).unwrap().is_none());

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn bearer_token_path_and_no_session_fallback() {
        let path = auth_db();
        let store = store_of(&path);
        let conn = Connection::open(&path).unwrap();
        let token = "oq_owner_token_for_auth_test";
        let hash = hex::encode(Sha256::digest(token.as_bytes()));
        conn.execute(
            "insert into oq_tokens(name, hash, scopes, products, created_at) values ('owner', ?1, 'owner', '[\"*\"]', 1)",
            [&hash],
        )
        .unwrap();
        let uid = insert_user(&conn, "owner@x.test", "owner", 0, None);
        insert_session(&conn, "sess-token-2", uid, now_ms() + 60_000);

        let h = headers_with(&[("authorization", &format!("Bearer {token}"))]);
        let actor = actor_for_request(&h, &store, true).unwrap();
        assert_eq!(actor.name, "token:owner");
        assert!(actor.is_owner());

        // Битый Bearer не откатывается на сессию.
        let bad = headers_with(&[
            ("authorization", "Bearer oq_missing"),
            ("cookie", "ops_session=sess-token-2"),
            ("x-ops-csrf", "1"),
        ]);
        assert!(resolve_actor(&bad, &store, false).unwrap().is_none());

        let notify = Actor { name: "token:notify".into(), scopes: vec!["notify".into()], products: vec!["hr-helper".into()] };
        assert!(notify_only(&notify));
        let read = Actor { name: "token:r".into(), scopes: vec!["read".into()], products: vec!["hr-helper".into()] };
        assert!(!notify_only(&read));
        let owner = Actor { name: "owner".into(), scopes: vec!["owner".into(), "notify".into()], products: vec![] };
        assert!(!notify_only(&owner));

        let _ = std::fs::remove_file(path);
    }
}
