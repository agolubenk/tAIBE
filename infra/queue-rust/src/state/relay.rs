//! Автопередача входящих сессии (`oq-relay`): отметка процесса `--relay`, сессии по продуктам и живость 3 минуты.
//! Контракт — `infra/ops-console/server/queue/relay.ts`.

use crate::settings::{iso_from_ms, parse_iso, read_raw, write_setting, STATE_LOCK};
use crate::state::{DEFAULT_PRODUCT, SESSION_MAX};
use crate::store::{Store, Vis};
use crate::write::WriteError;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};

pub const KEY: &str = "oq-relay";
pub const RELAY_STALE_MS: i64 = 3 * 60_000;
const FORGET_MS: i64 = 24 * 3600_000;
const MAX_SESSIONS: usize = 5;
/// Записей всего: продукты числом не ограничены (OPS-69, п. 4).
const MAX_ALL_SESSIONS: usize = 50;
const MAX_RELAYED: usize = 100;
const RELAYED_IN_BEAT_MAX: usize = 50;
const RESERVED: [&str; 3] = ["__proto__", "constructor", "prototype"];

#[derive(Debug, Clone, Default)]
pub struct RelayBeat {
    pub session: String,
    pub relayed: Vec<String>,
    pub product: Option<String>,
}

fn valid_session(s: &str) -> bool {
    if s.is_empty() || s.chars().count() > SESSION_MAX || RESERVED.contains(&s) {
        return false;
    }
    Regex::new(r"^[A-Za-z0-9._-]+$").map(|r| r.is_match(s)).unwrap_or(false)
}

fn valid_doc_id(s: &str) -> bool {
    if RESERVED.contains(&s) {
        return false;
    }
    Regex::new(r"^[A-Za-z0-9_.~:@+-]{1,80}$").map(|r| r.is_match(s)).unwrap_or(false)
}

fn valid_product(s: &str) -> bool {
    Regex::new(r"^[a-z][a-z0-9-]{1,30}$").map(|r| r.is_match(s)).unwrap_or(false)
}

pub fn parse_beat(v: &Value) -> Result<RelayBeat, WriteError> {
    let obj = v
        .as_object()
        .ok_or_else(|| WriteError::new(400, "body: ожидается объект"))?;
    let session = obj
        .get("session")
        .and_then(Value::as_str)
        .ok_or_else(|| WriteError::new(400, "session: строка обязательна"))?;
    if !valid_session(session) {
        return Err(WriteError::new(
            400,
            "session — имя сессии: латиница, цифры, «.», «_», «-»",
        ));
    }
    let relayed = match obj.get("relayed") {
        None => Vec::new(),
        Some(Value::Array(items)) => {
            if items.len() > RELAYED_IN_BEAT_MAX {
                return Err(WriteError::new(400, "relayed: не больше 50"));
            }
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let id = item
                    .as_str()
                    .ok_or_else(|| WriteError::new(400, "relayed: массив строк"))?;
                if !valid_doc_id(id) {
                    return Err(WriteError::new(400, "relayed: недопустимый id пункта"));
                }
                out.push(id.to_string());
            }
            out
        }
        Some(_) => return Err(WriteError::new(400, "relayed: массив строк")),
    };
    let product = match obj.get("product") {
        None => None,
        Some(Value::String(s)) => {
            if !valid_product(s) {
                return Err(WriteError::new(400, "product — slug продукта"));
            }
            Some(s.clone())
        }
        Some(_) => return Err(WriteError::new(400, "product — slug продукта")),
    };
    Ok(RelayBeat {
        session: session.to_string(),
        relayed,
        product,
    })
}

/// Продукт отметки: явный — если виден; без явного — основной, если виден, иначе единственный продукт токена.
pub fn beat_product(vis: &Vis, asked: Option<&str>) -> Option<String> {
    if let Some(p) = asked {
        if p.is_empty() {
            return None;
        }
        return if vis.can_see(p) { Some(p.to_string()) } else { None };
    }
    if vis.can_see(DEFAULT_PRODUCT) {
        return Some(DEFAULT_PRODUCT.to_string());
    }
    match vis {
        Vis::Of(list) if list.len() == 1 => Some(list[0].clone()),
        _ => None,
    }
}

fn normalize_entry(v: &Value) -> Option<Value> {
    let obj = v.as_object()?;
    let at = obj.get("at")?.as_str()?.to_string();
    let mut relayed = Map::new();
    match obj.get("relayed") {
        None => {}
        Some(Value::Object(m)) => {
            for (id, at) in m {
                let at = at.as_str()?;
                relayed.insert(id.clone(), Value::String(at.to_string()));
            }
        }
        Some(_) => return None,
    }
    let product = match obj.get("product") {
        None => DEFAULT_PRODUCT.to_string(),
        Some(Value::String(p)) => p.clone(),
        Some(_) => return None,
    };
    Some(json!({"at": at, "relayed": relayed, "product": product}))
}

/// Прочитанная настройка: записи, прошедшие схему; иначе пусто (как readSetting при ошибке схемы).
fn read_sessions_map(store: &Store) -> Map<String, Value> {
    let Some(raw) = read_raw(store, KEY) else {
        return Map::new();
    };
    let Some(sessions) = raw.get("sessions").and_then(Value::as_object) else {
        return Map::new();
    };
    let mut out = Map::new();
    for (key, entry) in sessions {
        match normalize_entry(entry) {
            Some(v) => {
                out.insert(key.clone(), v);
            }
            None => return Map::new(),
        }
    }
    out
}

fn session_of(key: &str) -> &str {
    match key.rfind('@') {
        Some(i) => &key[..i],
        None => key,
    }
}

fn alive_at(at: &str, now_ms: i64) -> bool {
    match parse_iso(at) {
        Some(ms) => now_ms - ms < RELAY_STALE_MS,
        None => false,
    }
}

struct OwnSession {
    session: String,
    at: String,
    product: String,
    relayed: Vec<(String, String)>,
}

fn own_sessions(sessions: &Map<String, Value>, vis: &Vis) -> Vec<OwnSession> {
    let mut own = Vec::new();
    for (key, v) in sessions {
        let Some(product) = v.get("product").and_then(Value::as_str) else {
            continue;
        };
        if !vis.can_see(product) {
            continue;
        }
        let Some(at) = v.get("at").and_then(Value::as_str) else {
            continue;
        };
        let mut relayed = Vec::new();
        if let Some(m) = v.get("relayed").and_then(Value::as_object) {
            for (id, at) in m {
                if let Some(at) = at.as_str() {
                    relayed.push((id.clone(), at.to_string()));
                }
            }
        }
        own.push(OwnSession {
            session: session_of(key).to_string(),
            at: at.to_string(),
            product: product.to_string(),
            relayed,
        });
    }
    own
}

/// Снимок для актора: только видимые продукты.
pub fn view(sessions: &Map<String, Value>, now_ms: i64, vis: &Vis) -> Value {
    let own = own_sessions(sessions, vis);
    let mut list: Vec<Value> = own
        .iter()
        .map(|s| {
            json!({
                "session": s.session,
                "at": s.at,
                "alive": alive_at(&s.at, now_ms),
                "product": s.product,
            })
        })
        .collect();
    list.sort_by(|a, b| {
        let aa = a.get("at").and_then(Value::as_str).unwrap_or("");
        let bb = b.get("at").and_then(Value::as_str).unwrap_or("");
        bb.cmp(aa)
    });

    // Внутри продукта — первая (самая ранняя) передача пары (id, продукт).
    let mut by_pair: BTreeMap<(String, String), (String, String, String)> = BTreeMap::new();
    for s in &own {
        for (id, at) in &s.relayed {
            let k = (id.clone(), s.product.clone());
            match by_pair.get(&k) {
                Some((_, cur_at, _)) if cur_at <= at => {}
                _ => {
                    by_pair.insert(
                        k,
                        (s.session.clone(), at.clone(), s.product.clone()),
                    );
                }
            }
        }
    }
    // По продуктам (OPS-69, п. 2): relayed[id][product] — передача каждого продукта своя; после переноса
    // hr → taibe → hr пункт сверяет передачу своего продукта и становится stuck.
    let mut relayed_map: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    for ((id, _), (session, at, product)) in by_pair {
        relayed_map
            .entry(id)
            .or_default()
            .insert(product, json!({"session": session, "at": at}));
    }

    let mut products = Map::new();
    for s in &list {
        let product = s.get("product").and_then(Value::as_str).unwrap_or("").to_string();
        let alive = s.get("alive").and_then(Value::as_bool).unwrap_or(false);
        let replace = match products.get(&product) {
            None => true,
            Some(cur) => alive && !cur.get("alive").and_then(Value::as_bool).unwrap_or(false),
        };
        if replace {
            products.insert(
                product,
                json!({
                    "alive": alive,
                    "session": s.get("session").cloned().unwrap_or(Value::Null),
                    "at": s.get("at").cloned().unwrap_or(Value::Null),
                }),
            );
        }
    }
    let alive = list
        .iter()
        .any(|s| s.get("alive").and_then(Value::as_bool).unwrap_or(false));
    let relayed_obj: Map<String, Value> = relayed_map
        .into_iter()
        .map(|(id, per)| (id, Value::Object(per)))
        .collect();
    json!({
        "alive": alive,
        "sessions": list,
        "relayed": relayed_obj,
        "products": products,
    })
}

pub fn read_relay(store: &Store, vis: &Vis, now_ms: i64) -> Value {
    let sessions = read_sessions_map(store);
    view(&sessions, now_ms, vis)
}

/// Отметка процесса: время серверное, id копятся (последние MAX_RELAYED на сессию).
pub fn beat_relay(
    store: &Store,
    beat: &RelayBeat,
    product: &str,
    vis: &Vis,
    now_ms: i64,
) -> Result<Value, WriteError> {
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut sessions = read_sessions_map(store);
    let at = iso_from_ms(now_ms);
    let key = format!("{}@{}", beat.session, product);

    let legacy = sessions.get(&beat.session).cloned();
    if let Some(l) = &legacy {
        if l.get("product").and_then(Value::as_str) == Some(product) {
            sessions.remove(&beat.session);
        }
    }
    let prev = sessions
        .get(&key)
        .cloned()
        .or_else(|| legacy.filter(|l| l.get("product").and_then(Value::as_str) == Some(product)));

    let mut relayed: Map<String, Value> = Map::new();
    if let Some(p) = &prev {
        if let Some(m) = p.get("relayed").and_then(Value::as_object) {
            for (id, t) in m {
                relayed.insert(id.clone(), t.clone());
            }
        }
    }
    for id in &beat.relayed {
        relayed.entry(id.clone()).or_insert_with(|| Value::String(at.clone()));
    }
    let mut pairs: Vec<(String, String)> = relayed
        .into_iter()
        .filter_map(|(id, t)| t.as_str().map(|s| (id, s.to_string())))
        .collect();
    pairs.sort_by(|a, b| b.1.cmp(&a.1));
    pairs.truncate(MAX_RELAYED);
    let relayed_sorted: Map<String, Value> =
        pairs.into_iter().map(|(id, t)| (id, Value::String(t))).collect();

    sessions.insert(
        key,
        json!({"at": at, "product": product, "relayed": relayed_sorted}),
    );

    // Сутки без отметки — забывается; не больше MAX_SESSIONS на продукт.
    let mut kept: Vec<(String, Value)> = sessions
        .into_iter()
        .filter(|(_, v)| {
            v.get("at")
                .and_then(Value::as_str)
                .and_then(parse_iso)
                .map(|ms| now_ms - ms < FORGET_MS)
                .unwrap_or(false)
        })
        .collect();
    kept.sort_by(|a, b| {
        let aa = a.1.get("at").and_then(Value::as_str).unwrap_or("");
        let bb = b.1.get("at").and_then(Value::as_str).unwrap_or("");
        bb.cmp(aa)
    });
    let mut per_product: HashMap<String, usize> = HashMap::new();
    let mut next_sessions = Map::new();
    for (key, v) in kept {
        let prod = v.get("product").and_then(Value::as_str).unwrap_or("").to_string();
        let count = per_product.entry(prod).or_insert(0);
        *count += 1;
        if *count <= MAX_SESSIONS && next_sessions.len() < MAX_ALL_SESSIONS {
            next_sessions.insert(key, v);
        }
    }
    let next = json!({"sessions": next_sessions});
    write_setting(store, KEY, &next)?;
    Ok(view(&next_sessions, now_ms, vis))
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
            "queue-rust-relay-{n}-{}.db",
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

    fn beat(session: &str, relayed: Vec<&str>, product: Option<&str>) -> RelayBeat {
        RelayBeat {
            session: session.to_string(),
            relayed: relayed.into_iter().map(|s| s.to_string()).collect(),
            product: product.map(|s| s.to_string()),
        }
    }

    #[test]
    fn empty_and_beat_keeps_first_transfer_time() {
        let (store, path) = temp_store();
        let hr = vis(&["hr-helper"]);
        let now = 1_800_000_000_000i64;
        assert_eq!(
            read_relay(&store, &hr, now),
            json!({"alive": false, "sessions": [], "relayed": {}, "products": {}})
        );

        let first = beat_relay(
            &store,
            &beat("hr-helper-v2-43", vec!["i-20261023-001000-ab12"], None),
            "hr-helper",
            &hr,
            now,
        )
        .unwrap();
        assert_eq!(first["alive"], true);
        assert_eq!(first["sessions"][0]["session"], "hr-helper-v2-43");
        assert_eq!(first["sessions"][0]["product"], "hr-helper");
        let at0 = first["relayed"]["i-20261023-001000-ab12"]["hr-helper"]["at"].clone();

        beat_relay(&store, &beat("hr-helper-v2-43", vec![], None), "hr-helper", &hr, now + 5000).unwrap();
        beat_relay(
            &store,
            &beat("hr-helper-v2-43", vec!["i-20261023-001000-ab12"], None),
            "hr-helper",
            &hr,
            now + 9000,
        )
        .unwrap();
        let got = read_relay(&store, &hr, now + 9000);
        assert_eq!(got["relayed"]["i-20261023-001000-ab12"]["hr-helper"]["at"], at0);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn validation_rejects_bad_names_and_ids() {
        let bad = json!({"session": "имя с пробелом"});
        assert!(parse_beat(&bad).is_err());
        assert!(parse_beat(&json!({"session": "__proto__"})).is_err());
        assert!(parse_beat(&json!({"session": "ok", "relayed": ["__proto__"]})).is_err());
        assert!(parse_beat(&json!({"session": "ok", "relayed": ["a b"]})).is_err());
        assert!(parse_beat(&json!({"session": "r.".to_string() + &"a".repeat(1001)})).is_err());
        assert!(parse_beat(&json!({"session": "ok", "product": "Не slug"})).is_err());
        let line = format!(
            "r{}",
            (0..30).map(|i| format!(".{i:04}")).collect::<String>()
        );
        assert!(parse_beat(&json!({"session": line, "relayed": ["i-1"]})).is_ok());
        assert!(parse_beat(&json!({"session": "ok", "relayed": (0..51).map(|i| format!("i-{i}")).collect::<Vec<_>>()})).is_err());
    }

    #[test]
    fn products_are_isolated_and_legacy_moves() {
        let (store, path) = temp_store();
        let hr = vis(&["hr-helper"]);
        let taibe = vis(&["taibe"]);
        let owner = Vis::All;
        let now = 1_800_000_000_000i64;

        beat_relay(&store, &beat("hr-helper-v2-43", vec!["i-hr-1"], None), "hr-helper", &owner, now).unwrap();
        let tb = beat_relay(&store, &beat("taibe-coord-1", vec!["i-tb-1"], None), "taibe", &taibe, now).unwrap();
        assert_eq!(tb["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(tb["relayed"].as_object().unwrap().len(), 1);

        let hr_view = read_relay(&store, &hr, now);
        assert_eq!(hr_view["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(hr_view["sessions"][0]["session"], "hr-helper-v2-43");
        assert!(hr_view["relayed"].get("i-tb-1").is_none());
        assert_eq!(hr_view["products"].as_object().unwrap().len(), 1);

        let all = read_relay(&store, &owner, now);
        assert_eq!(all["products"]["hr-helper"]["alive"], true);
        assert_eq!(all["products"]["taibe"]["alive"], true);
        assert_eq!(all["relayed"]["i-tb-1"]["taibe"]["session"], "taibe-coord-1");

        // Запись прежней версии (ключ — одно имя) переезжает под ключ сессии и продукта.
        write_setting(
            &store,
            KEY,
            &json!({"sessions": {
                "hr-helper-v2-old": {"at": iso_from_ms(now), "relayed": {"i-old-1": iso_from_ms(now)}}
            }}),
        )
        .unwrap();
        let moved_before = read_relay(&store, &hr, now);
        assert_eq!(moved_before["sessions"][0]["product"], "hr-helper");
        beat_relay(&store, &beat("hr-helper-v2-old", vec![], None), "hr-helper", &hr, now + 1000).unwrap();
        let moved = read_relay(&store, &hr, now + 1000);
        assert_eq!(moved["relayed"]["i-old-1"]["hr-helper"]["session"], "hr-helper-v2-old");
        let raw = read_raw(&store, KEY).unwrap();
        assert!(raw["sessions"].get("hr-helper-v2-old@hr-helper").is_some());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn relayed_earliest_within_product_latest_across() {
        let (store, path) = temp_store();
        let owner = Vis::All;
        let hr = vis(&["hr-helper"]);
        let taibe = vis(&["taibe"]);
        let now = 1_800_000_000_000i64;
        let t0 = iso_from_ms(now - 300_000);
        let t1 = iso_from_ms(now - 240_000);

        write_setting(
            &store,
            KEY,
            &json!({"sessions": {
                "hr-helper-v2-43@hr-helper": {"at": t1, "product": "hr-helper", "relayed": {"i-move-1": t0}},
                "hr-helper-v2-44@hr-helper": {"at": t1, "product": "hr-helper", "relayed": {"i-move-1": t1}}
            }}),
        )
        .unwrap();
        let all = read_relay(&store, &owner, now);
        assert_eq!(all["relayed"]["i-move-1"]["hr-helper"]["session"], "hr-helper-v2-43");

        beat_relay(&store, &beat("taibe-coord-1", vec!["i-move-1"], None), "taibe", &taibe, now).unwrap();
        let all = read_relay(&store, &owner, now);
        assert_eq!(all["relayed"]["i-move-1"]["taibe"]["session"], "taibe-coord-1");
        // Передача HR остаётся рядом: после переноса назад страница HR видит свою передачу (OPS-69, п. 2).
        assert_eq!(all["relayed"]["i-move-1"]["hr-helper"]["session"], "hr-helper-v2-43");
        let hr_view = read_relay(&store, &hr, now);
        assert_eq!(hr_view["relayed"]["i-move-1"]["hr-helper"]["session"], "hr-helper-v2-43");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn stale_forget_and_limits() {
        let (store, path) = temp_store();
        let hr = vis(&["hr-helper"]);
        let now = 1_800_000_000_000i64;
        let stale = iso_from_ms(now - RELAY_STALE_MS - 1000);
        let ancient = iso_from_ms(now - 25 * 3600_000);
        write_setting(
            &store,
            KEY,
            &json!({"sessions": {
                "hr-helper-v2-43": {"at": stale, "relayed": {}},
                "hr-helper-v2-old": {"at": ancient, "relayed": {}}
            }}),
        )
        .unwrap();
        let v = read_relay(&store, &hr, now);
        assert_eq!(v["alive"], false);
        assert_eq!(v["sessions"].as_array().unwrap().len(), 2);

        beat_relay(&store, &beat("hr-helper-v2-5f", vec![], None), "hr-helper", &hr, now).unwrap();
        let after = read_relay(&store, &hr, now);
        assert_eq!(after["alive"], true);
        let names: Vec<&str> = after["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["session"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["hr-helper-v2-5f", "hr-helper-v2-43"]);

        // Не больше 5 сессий на продукт.
        write_setting(&store, KEY, &json!({"sessions": {}})).unwrap();
        for i in 0..7 {
            beat_relay(
                &store,
                &beat(&format!("sess-{i}"), vec![], None),
                "hr-helper",
                &hr,
                now + 1000 + i * 1000,
            )
            .unwrap();
        }
        let capped = read_relay(&store, &hr, now + 10_000);
        assert_eq!(capped["sessions"].as_array().unwrap().len(), 5);

        // Не больше 100 переданных id на сессию (старые отбрасываются).
        let mut relayed = Map::new();
        for i in 0..120 {
            relayed.insert(format!("i-{i:03}"), json!(iso_from_ms(now - (120 - i) * 1000)));
        }
        write_setting(
            &store,
            KEY,
            &json!({"sessions": {"hr-helper-v2-big@hr-helper": {"at": iso_from_ms(now), "product": "hr-helper", "relayed": relayed}}}),
        )
        .unwrap();
        beat_relay(&store, &beat("hr-helper-v2-big", vec!["i-new"], None), "hr-helper", &hr, now + 1000).unwrap();
        let raw = read_raw(&store, KEY).unwrap();
        let len = raw["sessions"]["hr-helper-v2-big@hr-helper"]["relayed"]
            .as_object()
            .unwrap()
            .len();
        assert_eq!(len, 100);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn beat_product_cases() {
        assert_eq!(beat_product(&Vis::All, None), Some("hr-helper".into()));
        assert_eq!(beat_product(&Vis::All, Some("taibe")), Some("taibe".into()));
        assert_eq!(beat_product(&vis(&["taibe"]), None), Some("taibe".into()));
        assert_eq!(beat_product(&vis(&["taibe"]), Some("hr-helper")), None);
        assert_eq!(beat_product(&vis(&["hr-helper", "taibe"]), None), Some("hr-helper".into()));
        assert_eq!(beat_product(&vis(&["taibe", "other"]), None), None);
        assert_eq!(beat_product(&vis(&[]), None), None);
    }
}
