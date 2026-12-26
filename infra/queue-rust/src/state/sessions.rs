//! Сессии и агенты Mac (`oq-sessions-mac`): строгий снимок Нерва, срез по продуктам, хранение 7 дней.
//! Контракт — `infra/ops-console/server/queue/sessions.ts`.

use crate::settings::{iso_from_ms, parse_iso, read_raw, slice_chars, write_setting, STATE_LOCK};
use crate::state::SESSION_MAX;
use crate::store::{Store, Vis};
use crate::write::WriteError;
use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub const KEY: &str = "oq-sessions-mac";
const KEEP_MS: i64 = 7 * 86_400_000;
const EPOCH_MAX: i64 = 4_102_444_800;

fn re(s: &str) -> Regex {
    Regex::new(s).unwrap()
}

fn is_product_slug(s: &str) -> bool {
    re(r"^[a-z][a-z0-9-]{1,30}$").is_match(s)
}

fn check_keys(
    obj: &Map<String, Value>,
    required: &[&str],
    optional: &[&str],
    ctx: &str,
) -> Result<(), WriteError> {
    for k in obj.keys() {
        if !required.contains(&k.as_str()) && !optional.contains(&k.as_str()) {
            return Err(WriteError::new(400, format!("{ctx}: лишнее поле {k}")));
        }
    }
    for k in required {
        if !obj.contains_key(*k) {
            return Err(WriteError::new(400, format!("{ctx}.{k}: обязателен")));
        }
    }
    Ok(())
}

fn need_obj<'a>(v: &'a Value, ctx: &str) -> Result<&'a Map<String, Value>, WriteError> {
    v.as_object()
        .ok_or_else(|| WriteError::new(400, format!("{ctx}: ожидается объект")))
}

fn need_array<'a>(v: &'a Value, max: usize, ctx: &str) -> Result<&'a Vec<Value>, WriteError> {
    let arr = v
        .as_array()
        .ok_or_else(|| WriteError::new(400, format!("{ctx}: ожидается массив")))?;
    if arr.len() > max {
        return Err(WriteError::new(400, format!("{ctx}: не больше {max}")));
    }
    Ok(arr)
}

fn need_str<'a>(v: &'a Value, ctx: &str) -> Result<&'a str, WriteError> {
    v.as_str()
        .ok_or_else(|| WriteError::new(400, format!("{ctx}: ожидается строка")))
}

fn check_epoch(v: &Value, ctx: &str) -> Result<(), WriteError> {
    if v.is_null() {
        return Ok(());
    }
    match v.as_i64() {
        Some(n) if (0..=EPOCH_MAX).contains(&n) => Ok(()),
        _ => Err(WriteError::new(400, format!("{ctx}: целое 0..{EPOCH_MAX} или null"))),
    }
}

fn check_count(v: &Value, max: i64, ctx: &str) -> Result<(), WriteError> {
    match v.as_i64() {
        Some(n) if (0..=max).contains(&n) => Ok(()),
        _ => Err(WriteError::new(400, format!("{ctx}: целое 0..{max}"))),
    }
}

fn check_nullable_count(v: &Value, max: i64, ctx: &str) -> Result<(), WriteError> {
    if v.is_null() {
        return Ok(());
    }
    check_count(v, max, ctx)
}

fn check_session(v: &Value, ctx: &str) -> Result<(), WriteError> {
    let obj = need_obj(v, ctx)?;
    check_keys(
        obj,
        &["name", "line", "status", "t0", "t1", "ctx", "sub", "end"],
        &[],
        ctx,
    )?;
    let name = need_str(&obj["name"], &format!("{ctx}.name"))?;
    if !name.is_empty() && !re(r"^[a-z0-9][a-z0-9._-]{0,39}$").is_match(name) {
        return Err(WriteError::new(400, format!("{ctx}.name: имя сессии")));
    }
    let line = need_str(&obj["line"], &format!("{ctx}.line"))?;
    if !line.is_empty() && !re(r"^r(\.[a-z0-9]{1,12}){1,30}$").is_match(line) {
        return Err(WriteError::new(400, format!("{ctx}.line: линия поколения")));
    }
    let status = need_str(&obj["status"], &format!("{ctx}.status"))?;
    if !matches!(status, "" | "busy" | "idle" | "waiting" | "shell") {
        return Err(WriteError::new(400, format!("{ctx}.status")));
    }
    check_epoch(&obj["t0"], &format!("{ctx}.t0"))?;
    check_epoch(&obj["t1"], &format!("{ctx}.t1"))?;
    check_epoch(&obj["end"], &format!("{ctx}.end"))?;
    match &obj["ctx"] {
        Value::Null => {}
        v => match v.as_f64() {
            Some(f) if (0.0..=2.0).contains(&f) => {}
            _ => return Err(WriteError::new(400, format!("{ctx}.ctx: число 0..2"))),
        },
    }
    check_count(&obj["sub"], 99, &format!("{ctx}.sub"))?;
    Ok(())
}

fn check_hand(v: &Value, ctx: &str) -> Result<(), WriteError> {
    let obj = need_obj(v, ctx)?;
    check_keys(obj, &["at", "why", "ack"], &[], ctx)?;
    check_epoch(&obj["at"], &format!("{ctx}.at"))?;
    let why = need_str(&obj["why"], &format!("{ctx}.why"))?;
    if !matches!(why, "" | "ctx") {
        return Err(WriteError::new(400, format!("{ctx}.why")));
    }
    let ack = need_str(&obj["ack"], &format!("{ctx}.ack"))?;
    if !matches!(ack, "ack" | "wait" | "gone") {
        return Err(WriteError::new(400, format!("{ctx}.ack")));
    }
    Ok(())
}

fn check_role_chain(v: &Value, ctx: &str) -> Result<(), WriteError> {
    let obj = need_obj(v, ctx)?;
    check_keys(obj, &["role", "card", "cardAt", "chain", "hand"], &[], ctx)?;
    let role = need_str(&obj["role"], &format!("{ctx}.role"))?;
    if !re(r"^[a-z][a-z0-9-]{1,20}$").is_match(role) {
        return Err(WriteError::new(400, format!("{ctx}.role")));
    }
    let card = need_str(&obj["card"], &format!("{ctx}.card"))?;
    if !card.is_empty() && !re(r"^([A-Z]{2,6}-\d{1,6}|#\d{2,6})$").is_match(card) {
        return Err(WriteError::new(400, format!("{ctx}.card")));
    }
    check_epoch(&obj["cardAt"], &format!("{ctx}.cardAt"))?;
    let chain = need_array(&obj["chain"], 3, &format!("{ctx}.chain"))?;
    for (i, s) in chain.iter().enumerate() {
        check_session(s, &format!("{ctx}.chain[{i}]"))?;
    }
    let hand = need_array(&obj["hand"], 2, &format!("{ctx}.hand"))?;
    for (i, h) in hand.iter().enumerate() {
        check_hand(h, &format!("{ctx}.hand[{i}]"))?;
    }
    if hand.len() != chain.len().saturating_sub(1) {
        return Err(WriteError::new(
            400,
            "hand: по одной передаче между соседями цепочки",
        ));
    }
    Ok(())
}

fn check_stats(v: &Value, ctx: &str) -> Result<(), WriteError> {
    let obj = need_obj(v, ctx)?;
    check_keys(obj, &["wt", "wtLimit", "prs", "prsAt"], &[], ctx)?;
    check_nullable_count(&obj["wt"], 999, &format!("{ctx}.wt"))?;
    match obj["wtLimit"].as_i64() {
        Some(n) if (1..=99).contains(&n) => {}
        _ => return Err(WriteError::new(400, format!("{ctx}.wtLimit: целое 1..99"))),
    }
    check_nullable_count(&obj["prs"], 9999, &format!("{ctx}.prs"))?;
    check_epoch(&obj["prsAt"], &format!("{ctx}.prsAt"))?;
    Ok(())
}

fn check_product(v: &Value, ctx: &str) -> Result<(), WriteError> {
    let obj = need_obj(v, ctx)?;
    check_keys(obj, &["slug", "roles", "other"], &["stats"], ctx)?;
    let slug = need_str(&obj["slug"], &format!("{ctx}.slug"))?;
    if !is_product_slug(slug) {
        return Err(WriteError::new(400, format!("{ctx}.slug")));
    }
    let roles = need_array(&obj["roles"], 12, &format!("{ctx}.roles"))?;
    for (i, r) in roles.iter().enumerate() {
        check_role_chain(r, &format!("{ctx}.roles[{i}]"))?;
    }
    let other = need_array(&obj["other"], 12, &format!("{ctx}.other"))?;
    for (i, s) in other.iter().enumerate() {
        check_session(s, &format!("{ctx}.other[{i}]"))?;
    }
    if let Some(stats) = obj.get("stats") {
        check_stats(stats, &format!("{ctx}.stats"))?;
    }
    Ok(())
}

/// Строгая схема снимка: только известные поля, шаблоны строк, размеры.
pub fn validate_feed(v: &Value) -> Result<(), WriteError> {
    let obj = need_obj(v, "body")?;
    check_keys(obj, &["v", "products"], &[], "body")?;
    if obj["v"].as_i64() != Some(1) {
        return Err(WriteError::new(400, "v: только 1"));
    }
    let products = need_array(&obj["products"], 8, "products")?;
    let mut slugs = std::collections::HashSet::new();
    for (i, p) in products.iter().enumerate() {
        check_product(p, &format!("products[{i}]"))?;
        let slug = p["slug"].as_str().unwrap_or("").to_string();
        if !slugs.insert(slug) {
            return Err(WriteError::new(400, "products: продукт повторяется"));
        }
    }
    Ok(())
}

fn stored_products(store: &Store) -> Vec<Value> {
    let Some(raw) = read_raw(store, KEY) else {
        return Vec::new();
    };
    let Some(obj) = raw.as_object() else {
        return Vec::new();
    };
    if obj.get("v").and_then(Value::as_i64) != Some(1) {
        return Vec::new();
    }
    let Some(products) = obj.get("products").and_then(Value::as_array) else {
        return Vec::new();
    };
    products
        .iter()
        .filter(|p| p.is_object() && p.get("slug").and_then(Value::as_str).is_some())
        .cloned()
        .collect()
}

fn iso_at(p: &Value) -> Option<&str> {
    p.get("at").and_then(Value::as_str)
}

/// Снимок для актора: только его продукты, `by` не отдаётся; `at` — самая свежая отметка.
pub fn read_sessions(store: &Store, vis: &Vis) -> Value {
    let mine: Vec<Value> = stored_products(store)
        .into_iter()
        .filter(|p| {
            p.get("slug")
                .and_then(Value::as_str)
                .map(|s| vis.can_see(s))
                .unwrap_or(false)
        })
        .collect();
    if mine.is_empty() {
        return json!({});
    }
    let at = mine
        .iter()
        .filter_map(|p| iso_at(p).and_then(parse_iso))
        .max()
        .map(iso_from_ms)
        .unwrap_or_else(|| iso_at(&mine[0]).unwrap_or("").to_string());
    let products: Vec<Value> = mine
        .into_iter()
        .map(|mut p| {
            if let Some(o) = p.as_object_mut() {
                o.remove("by");
            }
            p
        })
        .collect();
    json!({"v": 1, "at": at, "products": products})
}

fn base36(mut n: u64) -> String {
    if n == 0 {
        return "0".into();
    }
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut buf = Vec::new();
    while n > 0 {
        buf.push(DIGITS[(n % 36) as usize] as char);
        n /= 36;
    }
    buf.iter().rev().collect()
}

pub fn sessions_tag(view: &Value, vis: &Vis) -> String {
    let hash = hex::encode(Sha256::digest(vis.key().as_bytes()));
    let vis8 = &hash[..8];
    let at = view
        .get("at")
        .and_then(Value::as_str)
        .and_then(parse_iso)
        .map(|ms| base36(ms.max(0) as u64))
        .unwrap_or_else(|| "none".into());
    format!("W/\"sess-{at}-{vis8}\"")
}

/// Отметка Нерва: заменяет видимые токену продукты среза, невидимые отбрасываются; время ставит сервер.
pub fn write_sessions(
    store: &Store,
    feed: &Value,
    by: &str,
    vis: &Vis,
    now_ms: i64,
) -> Result<Value, WriteError> {
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let at = iso_from_ms(now_ms);
    let who = slice_chars(by, SESSION_MAX);
    let fresh: Vec<Value> = feed["products"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| {
            p.get("slug")
                .and_then(Value::as_str)
                .map(|s| vis.can_see(s))
                .unwrap_or(false)
        })
        .collect();
    let took: Vec<String> = fresh
        .iter()
        .filter_map(|p| p.get("slug").and_then(Value::as_str).map(|s| s.to_string()))
        .collect();
    let kept: Vec<Value> = stored_products(store)
        .into_iter()
        .filter(|p| {
            let slug = p.get("slug").and_then(Value::as_str).unwrap_or("").to_string();
            if took.contains(&slug) {
                return false;
            }
            iso_at(p)
                .and_then(parse_iso)
                .map(|ms| now_ms - ms < KEEP_MS)
                .unwrap_or(false)
        })
        .collect();
    let mut next: Vec<Value> = kept;
    for mut p in fresh {
        if let Some(o) = p.as_object_mut() {
            o.insert("at".into(), json!(at));
            o.insert("by".into(), json!(who));
        }
        next.push(p);
    }
    next.sort_by(|a, b| {
        let aa = a.get("slug").and_then(Value::as_str).unwrap_or("");
        let bb = b.get("slug").and_then(Value::as_str).unwrap_or("");
        aa.cmp(bb)
    });
    next.truncate(8);
    write_setting(store, KEY, &json!({"v": 1, "products": next}))?;
    Ok(json!({"at": at, "products": took}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Backend;
    use rusqlite::Connection;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_store() -> (Store, String) {
        static N: AtomicU64 = AtomicU64::new(0);
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!(
            "queue-rust-sessions-{n}-{}.db",
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let p = path.to_string_lossy().to_string();
        let conn = Connection::open(&p).unwrap();
        conn.execute_batch("create table settings (key text primary key, value text not null, updated_at integer not null default 0);").unwrap();
        (Store { backend: Backend::Sqlite(p.clone()), token_db: p.clone() }, p)
    }

    fn vis(list: &[&str]) -> Vis {
        Vis::Of(list.iter().map(|s| s.to_string()).collect())
    }

    fn session() -> Value {
        json!({"name": "taibe-boards-zsc6", "line": "r.zsc6", "status": "busy", "t0": 1_796_300_000, "t1": null, "ctx": 0.42, "sub": 1, "end": null})
    }

    fn role() -> Value {
        json!({"role": "boards", "card": "OPS-107", "cardAt": 1_796_300_100, "chain": [session()], "hand": []})
    }

    fn slice(slug: &str, roles: Vec<Value>, other: Vec<Value>) -> Value {
        json!({"v": 1, "products": [{"slug": slug, "roles": roles, "other": other}]})
    }

    #[test]
    fn write_read_without_token_name() {
        let (store, path) = temp_store();
        let tb = vis(&["taibe"]);
        assert_eq!(read_sessions(&store, &tb), json!({}));
        let feed = slice("taibe", vec![role()], vec![]);
        validate_feed(&feed).unwrap();
        let now = 1_800_000_000_000i64;
        let res = write_sessions(&store, &feed, "token:nerve-taibe", &tb, now).unwrap();
        assert_eq!(res["products"], json!(["taibe"]));
        let got = read_sessions(&store, &tb);
        assert_eq!(got["at"], iso_from_ms(now));
        assert_eq!(got["products"][0]["slug"], "taibe");
        let text = got.to_string();
        assert!(!text.contains("nerve-taibe"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn products_merge_and_visibility() {
        let (store, path) = temp_store();
        let hr = vis(&["hr-helper"]);
        let tb = vis(&["taibe"]);
        let owner = Vis::All;
        let now = 1_800_000_000_000i64;
        let other = json!({"name": "hr-helper-session-s5fk", "line": "r.s5fk", "status": "idle", "t0": 1_796_300_000, "t1": 1_796_300_500, "ctx": null, "sub": 0, "end": null});

        let hr_feed = slice("hr-helper", vec![], vec![other.clone()]);
        validate_feed(&hr_feed).unwrap();
        assert_eq!(write_sessions(&store, &hr_feed, "token:nerve-hr", &hr, now).unwrap()["products"], json!(["hr-helper"]));
        // tAIBE-токен шлёт HR — его срез отброшен, принятых нет.
        let foreign = slice("hr-helper", vec![], vec![]);
        validate_feed(&foreign).unwrap();
        assert_eq!(write_sessions(&store, &foreign, "token:nerve-taibe", &tb, now).unwrap()["products"], json!([]));

        let tb_feed = slice("taibe", vec![role()], vec![]);
        validate_feed(&tb_feed).unwrap();
        write_sessions(&store, &tb_feed, "token:nerve-taibe", &tb, now + 1000).unwrap();

        let all = read_sessions(&store, &owner);
        assert_eq!(all["products"].as_array().unwrap().len(), 2);
        assert_eq!(all["products"][0]["slug"], "hr-helper");
        assert_eq!(all["products"][0]["other"], json!([other]));
        let mine = read_sessions(&store, &tb);
        assert_eq!(mine["products"].as_array().unwrap().len(), 1);
        assert_eq!(mine["products"][0]["slug"], "taibe");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn etag_depends_on_visible_products_and_time() {
        let (store, path) = temp_store();
        let hr = vis(&["hr-helper"]);
        let tb = vis(&["taibe"]);
        let owner = Vis::All;
        let now = 1_800_000_000_000i64;
        let empty = read_sessions(&store, &tb);
        let tag0 = sessions_tag(&empty, &tb);
        assert!(tag0.starts_with("W/\"sess-none-"));
        let feed = slice("taibe", vec![role()], vec![]);
        validate_feed(&feed).unwrap();
        write_sessions(&store, &feed, "token:t", &tb, now).unwrap();
        let first = read_sessions(&store, &tb);
        let t1 = sessions_tag(&first, &tb);
        assert!(t1.starts_with("W/\"sess-"));
        assert_eq!(sessions_tag(&read_sessions(&store, &tb), &tb), t1);
        // Невидимый продукт тег читателя не меняет.
        let hr_feed = slice("hr-helper", vec![], vec![]);
        validate_feed(&hr_feed).unwrap();
        write_sessions(&store, &hr_feed, "token:h", &hr, now + 5000).unwrap();
        assert_eq!(sessions_tag(&read_sessions(&store, &tb), &tb), t1);
        // Свой продукт — меняет.
        write_sessions(&store, &feed, "token:t", &tb, now + 5000).unwrap();
        assert_ne!(sessions_tag(&read_sessions(&store, &tb), &tb), t1);
        // Разная видимость — разные теги при том же снимке.
        let all = read_sessions(&store, &owner);
        assert_ne!(sessions_tag(&all, &owner), sessions_tag(&all, &Vis::Of(vec!["taibe".into()])));
        let _ = std::fs::remove_file(path);
    }

    fn sess_with(key: &str, val: Value) -> Value {
        let mut s = session();
        s[key] = val;
        s
    }

    fn role_with(chain: Vec<Value>, hand: Vec<Value>) -> Value {
        let mut r = role();
        r["chain"] = json!(chain);
        r["hand"] = json!(hand);
        r
    }

    #[test]
    fn strict_schema_rejects_unknown_and_bad_values() {
        let bad = vec![
            slice("taibe", vec![{ let mut r = role(); r["prompt"] = json!("секрет"); r }], vec![]),
            slice("taibe", vec![role_with(vec![sess_with("note", json!("x"))], vec![])], vec![]),
            slice("taibe", vec![{ let mut r = role(); r["card"] = json!("fix the bug"); r }], vec![]),
            slice("taibe", vec![role_with(vec![sess_with("name", json!("Мой чат"))], vec![])], vec![]),
            slice("taibe", vec![role_with(vec![sess_with("line", json!("/Users/x"))], vec![])], vec![]),
            slice("taibe", vec![role_with(vec![sess_with("status", json!("thinking"))], vec![])], vec![]),
            slice("taibe", vec![role_with(vec![sess_with("ctx", json!(3))], vec![])], vec![]),
            slice("taibe", vec![role_with(vec![session(), session(), session(), session()], vec![])], vec![]),
            slice("taibe", vec![role_with(vec![session(), session()], vec![])], vec![]),
            slice("Tai Be", vec![role()], vec![]),
            json!({"v": 1, "products": [slice("taibe", vec![role()], vec![])["products"][0].clone(), slice("taibe", vec![role()], vec![])["products"][0].clone()]}),
            { let mut s = slice("taibe", vec![role()], vec![]); s["at"] = json!("2000-01-01T00:00:00Z"); s },
            json!({"v": 2, "products": []}),
        ];
        for body in bad {
            assert!(validate_feed(&body).is_err(), "должно отклоняться: {body}");
        }
        let hand = json!({"at": 1_796_300_200, "why": "ctx", "ack": "wait"});
        let ok = slice(
            "taibe",
            vec![role_with(vec![session(), sess_with("line", json!("r.zsc6.k2"))], vec![hand])],
            vec![],
        );
        assert!(validate_feed(&ok).is_ok());
    }

    #[test]
    fn stats_optional_and_strict() {
        let stats = json!({"wt": 9, "wtLimit": 10, "prs": 41, "prsAt": 1_796_300_300});
        let with_stats = |s: Value| -> Value {
            let mut p = slice("taibe", vec![role()], vec![]);
            p["products"][0]["stats"] = s;
            p
        };
        assert!(validate_feed(&with_stats(stats.clone())).is_ok());
        assert!(validate_feed(&with_stats(json!({"wt": null, "wtLimit": 10, "prs": null, "prsAt": null}))).is_ok());
        for bad in [
            { let mut s = stats.clone(); s["repo"] = json!("/Users/x"); s },
            { let mut s = stats.clone(); s["wt"] = json!(-1); s },
            { let mut s = stats.clone(); s["prs"] = json!(1.5); s },
            { let mut s = stats.clone(); s["wtLimit"] = json!(0); s },
            { let mut s = stats.clone(); s["prs"] = json!("41"); s },
        ] {
            assert!(validate_feed(&with_stats(bad)).is_err());
        }
        // Старый Нерв без stats проходит и читается как есть.
        let (store, path) = temp_store();
        let tb = vis(&["taibe"]);
        let feed = slice("taibe", vec![role()], vec![]);
        validate_feed(&feed).unwrap();
        write_sessions(&store, &feed, "token:t", &tb, 1000).unwrap();
        assert!(read_sessions(&store, &tb)["products"][0].get("stats").is_none());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn keeps_seven_days_and_max_eight_products() {
        let (store, path) = temp_store();
        let owner = Vis::All;
        let now = 1_800_000_000_000i64;
        let old = iso_from_ms(now - 8 * 86_400_000);
        let fresh = iso_from_ms(now - 6 * 86_400_000);
        write_setting(
            &store,
            KEY,
            &json!({"v": 1, "products": [
                {"slug": "old-prod", "roles": [], "other": [], "at": old, "by": "token:a"},
                {"slug": "fresh-prod", "roles": [], "other": [], "at": fresh, "by": "token:b"}
            ]}),
        )
        .unwrap();
        let feed = slice("taibe", vec![role()], vec![]);
        validate_feed(&feed).unwrap();
        write_sessions(&store, &feed, "token:t", &owner, now).unwrap();
        let got = read_sessions(&store, &owner);
        let slugs: Vec<&str> = got["products"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["slug"].as_str().unwrap())
            .collect();
        assert_eq!(slugs, vec!["fresh-prod", "taibe"]);
        let _ = std::fs::remove_file(path);
    }
}
