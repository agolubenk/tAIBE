//! Приём 2FA-событий: лимит 30/ч, дедупликация в памяти и доставка в личные Telegram-подписки владельца.
//! Контракт — `infra/ops-console/server/queue/notify.ts` (и `telegram/subscriptions.ts` для доставляемости).

use super::message::owner_message;
use super::schema::NotifyBody;
use crate::settings::{log_activity, now_ms as wall_now, read_raw, slice_chars};
use crate::store::Store;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const DEDUPE_TTL_MS: i64 = 10 * 60_000;
const THROTTLE_MAX: usize = 30;
const THROTTLE_WINDOW_MS: i64 = 3_600_000;
const SSO_FRESH_MS: i64 = 3 * 86_400_000;

#[derive(Default)]
pub struct NotifyState {
    seen: HashMap<String, i64>,
    hits: HashMap<String, Vec<i64>>,
}

impl NotifyState {
    /// Списывает попытку актора; превышение лимита 30 в час — ошибка.
    pub fn throttle(&mut self, actor: &str, now: i64) -> Result<(), ()> {
        let list = self.hits.entry(actor.to_string()).or_default();
        list.retain(|t| now - *t < THROTTLE_WINDOW_MS);
        if list.len() >= THROTTLE_MAX {
            return Err(());
        }
        list.push(now);
        Ok(())
    }

    /// true — событие новое и запомнено; false — повтор.
    pub fn remember_event(&mut self, b: &NotifyBody, now: i64) -> bool {
        self.seen.retain(|_, t| now - *t < DEDUPE_TTL_MS);
        let minute = b.at_ms.div_euclid(60_000);
        let remaining = b.remaining.map(|r| r.to_string()).unwrap_or_default();
        let key = format!(
            "{}\n{}\n{}\n{}",
            b.event,
            b.login.as_deref().unwrap_or(""),
            minute,
            remaining
        );
        if self.seen.contains_key(&key) {
            return false;
        }
        self.seen.insert(key, now);
        true
    }
}

pub fn global_state() -> &'static Mutex<NotifyState> {
    static STATE: OnceLock<Mutex<NotifyState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(NotifyState::default()))
}

/// Запомнить событие (дедупликация): false — повтор, второго сообщения не будет.
pub fn accept_notify(b: &NotifyBody, actor: &str) -> bool {
    let _ = actor;
    let mut state = global_state().lock().unwrap_or_else(|e| e.into_inner());
    state.remember_event(b, wall_now())
}

pub trait TelegramSender: Send + Sync {
    fn send(&self, token: &str, chat_id: &str, html: &str) -> Result<(), String>;
}

pub struct CurlSender;

fn fit_telegram(html: &str, max: usize) -> String {
    if html.chars().count() <= max {
        return html.to_string();
    }
    let mut acc = String::new();
    for (i, ch) in html.chars().enumerate() {
        if i >= max - 2 {
            break;
        }
        if ch == '\n' {
            return format!("{}\n…", acc);
        }
        acc.push(ch);
    }
    format!("{acc}\n…")
}

impl TelegramSender for CurlSender {
    fn send(&self, token: &str, chat_id: &str, html: &str) -> Result<(), String> {
        let body = json!({
            "chat_id": chat_id,
            "text": fit_telegram(html, 4000),
            "parse_mode": "HTML",
            "disable_web_page_preview": true,
        })
        .to_string();
        let url = format!("https://api.telegram.org/bot{token}/sendMessage");
        let out = std::process::Command::new("curl")
            .arg("-sS")
            .arg("--max-time")
            .arg("10")
            .arg("-H")
            .arg("Content-Type: application/json")
            .arg("-d")
            .arg(&body)
            .arg(&url)
            .output()
            .map_err(|_| "Telegram: сеть недоступна".to_string())?;
        let text = String::from_utf8_lossy(&out.stdout);
        let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if parsed.get("ok").and_then(Value::as_bool) == Some(true) {
            return Ok(());
        }
        let desc = parsed
            .get("description")
            .and_then(Value::as_str)
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("HTTP {}", out.status.code().unwrap_or(0)));
        Err(format!("Telegram: {desc}"))
    }
}

fn console_conn(store: &Store) -> Result<Connection, String> {
    let conn = Connection::open(&store.token_db).map_err(|e| format!("db: {e}"))?;
    conn.busy_timeout(Duration::from_millis(2000))
        .map_err(|e| format!("db: {e}"))?;
    Ok(conn)
}

pub(crate) fn encryption_key() -> [u8; 32] {
    let raw = std::env::var("OPS_ENCRYPTION_KEY").unwrap_or_default();
    let seed = if raw.chars().count() < 16 {
        "hrh-ops-console-dev-only-key".to_string()
    } else {
        raw
    };
    Sha256::digest(seed.as_bytes()).into()
}

fn decrypt_secret(enc: &str) -> Result<String, String> {
    let parts: Vec<&str> = enc.split(':').collect();
    if parts.len() != 4 || parts[0] != "v1" {
        return Err("unsupported secret format".into());
    }
    let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let iv = b64.decode(parts[1]).map_err(|_| "bad iv".to_string())?;
    let tag = b64.decode(parts[2]).map_err(|_| "bad tag".to_string())?;
    let data = b64.decode(parts[3]).map_err(|_| "bad data".to_string())?;
    if iv.len() != 12 {
        return Err("bad iv".into());
    }
    let key = encryption_key();
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "bad key".to_string())?;
    let mut ct = data;
    ct.extend_from_slice(&tag);
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), ct.as_ref())
        .map_err(|_| "decrypt failed".to_string())?;
    String::from_utf8(plain).map_err(|_| "decrypt utf8".to_string())
}

fn sso_enabled() -> bool {
    let product = std::env::var("OPS_SSO_PRODUCT_URL").unwrap_or_default();
    let api = std::env::var("OPS_SSO_API_URL").unwrap_or_default();
    let secret = std::env::var("OPS_SSO_CLIENT_SECRET").unwrap_or_default();
    !product.trim().is_empty() && !(api.trim().is_empty() && product.trim().is_empty()) && !secret.trim().is_empty()
}

struct BotRow {
    token: String,
    bot_id: String,
    password_version: i64,
}

struct SubRow {
    user_id: i64,
    chat_id: String,
    confirmed_version: i64,
    disabled: bool,
    platform_id: Option<String>,
    sso_checked_at: Option<i64>,
}

fn timezone_of(store: &Store) -> String {
    let tz = read_raw(store, "general")
        .and_then(|v| v.get("timezone").and_then(Value::as_str).map(|s| s.to_string()))
        .unwrap_or_else(|| "Europe/Minsk".to_string());
    if tz.parse::<chrono_tz::Tz>().is_ok() {
        tz
    } else {
        "Europe/Minsk".to_string()
    }
}

fn deliver_inner(
    store: &Store,
    b: &NotifyBody,
    actor: &str,
    sender: &dyn TelegramSender,
    now: i64,
) -> Result<String, String> {
    let _ = actor;
    let conn = console_conn(store)?;
    let mut stmt = conn
        .prepare("select id from users where role = 'owner' and disabled = 0 limit 20")
        .map_err(|e| format!("db: {e}"))?;
    let owners: Vec<i64> = stmt
        .query_map([], |r| r.get::<_, i64>(0))
        .map_err(|e| format!("db: {e}"))?
        .filter_map(Result::ok)
        .collect();

    let bot: Option<BotRow> = conn
        .query_row(
            "select bot_token_enc, bot_id, password_version from tg_bot where id = 1 limit 1",
            [],
            |r| {
                Ok(BotRow {
                    token: r.get::<_, String>(0)?,
                    bot_id: r.get::<_, String>(1)?,
                    password_version: r.get::<_, i64>(2)?,
                })
            },
        )
        .ok();

    let tz = timezone_of(store);
    let (_, html) = owner_message(b, &tz, now);

    let mut targets: Vec<String> = Vec::new();
    if let Some(bot) = &bot {
        if bot.password_version != 0 {
            let mut q = conn
                .prepare(
                    "select s.user_id, s.chat_id, s.confirmed_version, u.disabled, u.platform_id, u.sso_checked_at \
                     from tg_subscriptions s join users u on u.id = s.user_id \
                     where s.state = 'active' and s.bot_id = ?1 limit 100",
                )
                .map_err(|e| format!("db: {e}"))?;
            let rows: Vec<SubRow> = q
                .query_map([&bot.bot_id], |r| {
                    Ok(SubRow {
                        user_id: r.get(0)?,
                        chat_id: r.get(1)?,
                        confirmed_version: r.get(2)?,
                        disabled: r.get::<_, i64>(3)? != 0,
                        platform_id: r.get(4)?,
                        sso_checked_at: r.get(5)?,
                    })
                })
                .map_err(|e| format!("db: {e}"))?
                .filter_map(Result::ok)
                .collect();
            for s in rows {
                if !owners.contains(&s.user_id) {
                    continue;
                }
                if s.confirmed_version != bot.password_version || s.disabled {
                    continue;
                }
                if s.platform_id.is_some() {
                    if !sso_enabled() {
                        continue;
                    }
                    match s.sso_checked_at {
                        Some(t) if now - t <= SSO_FRESH_MS => {}
                        _ => continue,
                    }
                }
                targets.push(s.chat_id);
            }
        }
    }

    if targets.is_empty() {
        return Ok("не доставлено: у владельца нет действующей Telegram-подписки в боте консоли".into());
    }
    let bot = bot.expect("targets без бота невозможны");
    let token = decrypt_secret(&bot.token)?;
    let mut delivered = 0usize;
    let mut first_err: Option<String> = None;
    for chat_id in &targets {
        match sender.send(&token, chat_id, &html) {
            Ok(()) => delivered += 1,
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }
    if delivered == targets.len() {
        Ok("доставлено владельцу в Telegram".into())
    } else {
        let err = first_err.unwrap_or_default();
        Ok(format!(
            "доставлено {delivered} из {}: {}",
            targets.len(),
            slice_chars(&err, 200)
        ))
    }
}

/// Доставка после ответа 202: ошибки не всплывают клиенту, а попадают в ленту консоли.
pub fn deliver_with(
    store: &Store,
    b: &NotifyBody,
    actor: &str,
    sender: &dyn TelegramSender,
    now: i64,
) {
    let what = match &b.login {
        Some(login) => format!("«{}» для {}", b.event, login),
        None => format!("«{}»", b.event),
    };
    let outcome = match deliver_inner(store, b, actor, sender, now) {
        Ok(outcome) => outcome,
        Err(e) => {
            log_activity(
                store,
                "auth",
                &format!("2FA-событие {what}: не доставлено — {}", slice_chars(&e, 200)),
                actor,
                now,
            );
            return;
        }
    };
    log_activity(
        store,
        "auth",
        &format!("2FA-событие {what}: {outcome}"),
        actor,
        now,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notify::parse_notify;
    use crate::store::{Backend, Store};
    use aes_gcm::aead::Aead;
    use rusqlite::Connection;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::{SystemTime, UNIX_EPOCH};

    const BOT_ID: &str = "123456789";
    const BOT_TOKEN: &str = concat!("123456789", ":", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    const OWNER_CHAT: &str = "7001";
    const OPERATOR_CHAT: &str = "7002";
    const CHROME_MAC: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    fn encrypt_secret(plain: &str) -> String {
        let key = encryption_key();
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let iv = [7u8; 12];
        let ct = cipher.encrypt(Nonce::from_slice(&iv), plain.as_bytes()).unwrap();
        let (data, tag) = ct.split_at(ct.len() - 16);
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        format!(
            "v1:{}:{}:{}",
            b64.encode(iv),
            b64.encode(tag),
            b64.encode(data)
        )
    }

    fn temp_store() -> (Store, String) {
        static N: AtomicU64 = AtomicU64::new(0);
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!(
            "queue-rust-notify-{n}-{}.db",
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let p = path.to_string_lossy().to_string();
        let conn = Connection::open(&p).unwrap();
        conn.execute_batch(
            "create table settings (key text primary key, value text not null, updated_at integer not null default 0);
             create table activity (id integer primary key autoincrement, kind text not null, message text not null, actor text not null default 'system', route text not null default '', created_at integer not null default 0);
             create table users (id integer primary key autoincrement, email text not null, name text not null default '', role text not null default 'viewer', password_hash text not null default '', disabled integer not null default 0, created_at integer not null default 0, last_login_at integer, platform_id text, sso_checked_at integer);
             create table tg_bot (id integer primary key, bot_token_enc text not null, bot_id text not null, bot_username text not null default '', password_version integer not null default 0);
             create table tg_subscriptions (id integer primary key autoincrement, user_id integer not null, bot_id text not null, tg_user_id text not null, chat_id text not null, state text not null default 'awaiting_password', confirmed_version integer not null default 0);",
        )
        .unwrap();
        conn.execute("insert into users(id, email, name, role, password_hash, disabled) values (1, 'owner@ops.test', 'Owner', 'owner', '', 0)", []).unwrap();
        conn.execute("insert into users(id, email, name, role, password_hash, disabled) values (2, 'op@ops.test', 'Op', 'operator', '', 0)", []).unwrap();
        conn.execute(
            "insert into tg_bot(id, bot_token_enc, bot_id, bot_username, password_version) values (1, ?1, ?2, 'bot', 1)",
            rusqlite::params![encrypt_secret(BOT_TOKEN), BOT_ID],
        )
        .unwrap();
        conn.execute(
            "insert into tg_subscriptions(user_id, bot_id, tg_user_id, chat_id, state, confirmed_version) values (1, ?1, '7001', ?2, 'active', 1)",
            rusqlite::params![BOT_ID, OWNER_CHAT],
        )
        .unwrap();
        conn.execute(
            "insert into tg_subscriptions(user_id, bot_id, tg_user_id, chat_id, state, confirmed_version) values (2, ?1, '7002', ?2, 'active', 1)",
            rusqlite::params![BOT_ID, OPERATOR_CHAT],
        )
        .unwrap();
        (Store { backend: Backend::Sqlite(p.clone()), token_db: p.clone() }, p)
    }

    struct MockSender {
        sent: Arc<Mutex<Vec<(String, String)>>>,
        fail: bool,
    }

    impl TelegramSender for MockSender {
        fn send(&self, _token: &str, chat_id: &str, html: &str) -> Result<(), String> {
            if self.fail {
                return Err("Telegram: Internal Server Error".into());
            }
            self.sent
                .lock()
                .unwrap()
                .push((chat_id.to_string(), html.to_string()));
            Ok(())
        }
    }

    fn body(event: &str, login: Option<&str>, at: &str, extra: Value) -> NotifyBody {
        let mut obj = json!({"event": event, "at": at});
        if let Some(l) = login {
            obj["login"] = json!(l);
        }
        if let Value::Object(m) = extra {
            for (k, v) in m {
                obj[k] = v;
            }
        }
        parse_notify(&obj).unwrap()
    }

    fn last_activity(store: &Store) -> (String, String) {
        let conn = Connection::open(&store.token_db).unwrap();
        conn.query_row(
            "select message, actor from activity where kind = 'auth' order by id desc limit 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap()
    }

    #[test]
    fn delivers_only_to_owner_subscription() {
        let (store, path) = temp_store();
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sender = MockSender { sent: sent.clone(), fail: false };
        let now = 1_796_300_000_000i64;
        let b = body(
            "recovery_login",
            Some("admin@hrhelper.space"),
            "2026-11-08T02:00:00Z",
            json!({"ua": CHROME_MAC, "ip": "203.0.113.7", "remaining": 7}),
        );
        deliver_with(&store, &b, "token:notify-1", &sender, now);
        let sent = sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, OWNER_CHAT);
        assert!(sent[0].1.contains("2FA: admin@hrhelper.space — выполнен вход резервным кодом (осталось 7 из 10)"));
        assert!(sent[0].1.contains("Chrome 131, macOS, IP 203.0.113.7"));
        assert!(sent[0].1.contains(
            "Если не ожидали — сброс на сервере: <code>/opt/hr-helper/infra/scripts/prod/contabo-compose.sh exec -T -w /app/apps/backend backend node dist/scripts/platform-admin-mfa.js --reset 'admin@hrhelper.space'</code>"
        ));
        let (message, actor) = last_activity(&store);
        assert_eq!(message, "2FA-событие «recovery_login» для admin@hrhelper.space: доставлено владельцу в Telegram");
        assert_eq!(actor, "token:notify-1");
        assert!(!message.contains("203.0.113.7"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn delivery_failure_is_logged_not_returned() {
        let (store, path) = temp_store();
        let sender = MockSender { sent: Arc::new(Mutex::new(Vec::new())), fail: true };
        let now = 1_796_300_000_000i64;
        let b = body("changed", Some("admin@hrhelper.space"), "2026-11-08T02:00:00Z", json!({}));
        deliver_with(&store, &b, "token:t", &sender, now);
        let (message, _) = last_activity(&store);
        assert!(message.starts_with("2FA-событие «changed» для admin@hrhelper.space: доставлено 0 из 1: "));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn no_active_owner_subscription() {
        let (store, path) = temp_store();
        let conn = Connection::open(&store.token_db).unwrap();
        conn.execute("update tg_subscriptions set state = 'suspended' where chat_id = ?1", [OWNER_CHAT]).unwrap();
        let sender = MockSender { sent: Arc::new(Mutex::new(Vec::new())), fail: false };
        let b = body("reset", Some("admin@hrhelper.space"), "2026-11-08T02:00:00Z", json!({}));
        deliver_with(&store, &b, "token:t", &sender, 1_796_300_000_000);
        let (message, _) = last_activity(&store);
        assert_eq!(
            message,
            "2FA-событие «reset» для admin@hrhelper.space: не доставлено: у владельца нет действующей Telegram-подписки в боте консоли"
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn dedupe_login_event_minute_and_remaining() {
        let mut st = NotifyState::default();
        let now = 1_796_300_000_000i64;
        let at = "2026-11-08T02:00:00Z";
        let a = body("enabled", Some("a@x.io"), at, json!({}));
        assert!(st.remember_event(&a, now));
        let a_again = body("enabled", Some("a@x.io"), "2026-11-08T02:00:30Z", json!({}));
        assert!(!st.remember_event(&a_again, now));
        let next_min = body("enabled", Some("a@x.io"), "2026-11-08T02:01:00Z", json!({}));
        assert!(st.remember_event(&next_min, now));
        let changed = body("changed", Some("a@x.io"), at, json!({}));
        assert!(st.remember_event(&changed, now));
        let r7 = body("recovery_login", Some("a@x.io"), at, json!({"remaining": 7}));
        let r6 = body("recovery_login", Some("a@x.io"), at, json!({"remaining": 6}));
        assert!(st.remember_event(&r7, now));
        assert!(st.remember_event(&r6, now));
        assert!(!st.remember_event(&r6, now));
        // Через 10 минут старый ключ забывается.
        assert!(st.remember_event(&a, now + DEDUPE_TTL_MS));
    }

    #[test]
    fn rate_limit_thirty_per_hour_per_token() {
        let mut st = NotifyState::default();
        let now = 1_796_300_000_000i64;
        for i in 0..30 {
            st.throttle("token:a", now + i).unwrap();
        }
        assert!(st.throttle("token:a", now + 30).is_err());
        st.throttle("token:b", now + 30).unwrap();
        // Окно скользит: через час лимит свободен.
        st.throttle("token:a", now + THROTTLE_WINDOW_MS + 100).unwrap();
    }
}
