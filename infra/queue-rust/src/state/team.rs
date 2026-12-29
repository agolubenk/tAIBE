//! Состояние команды ролей Mac (`oq-team-mac`): последняя отметка сторожа, время ставит сервер.
//! Контракт — `infra/ops-console/server/queue/team.ts`.

use crate::settings::{iso_from_ms, read_raw, slice_chars, write_setting};
use crate::state::SESSION_MAX;
use crate::store::Store;
use crate::write::WriteError;
use regex::Regex;
use serde_json::{json, Map, Value};

pub const KEY: &str = "oq-team-mac";
const PAIRS_MAX: usize = 8;

fn is_slug(s: &str) -> bool {
    Regex::new(r"^[a-z][a-z0-9-]{1,30}$").map(|r| r.is_match(s)).unwrap_or(false)
}

fn is_doc_id(s: &str) -> bool {
    Regex::new(r"^[A-Za-z0-9_.~:@+-]{1,80}$").map(|r| r.is_match(s)).unwrap_or(false)
}

fn count_value(v: &Value, nullable: bool) -> Result<Value, WriteError> {
    if v.is_null() {
        if nullable {
            return Ok(Value::Null);
        }
        return Err(WriteError::new(400, "ожидается число 0..100"));
    }
    match v.as_i64() {
        Some(n) if (0..=100).contains(&n) => Ok(json!(n)),
        _ => Err(WriteError::new(400, "ожидается целое 0..100")),
    }
}

fn parse_pairs(v: Option<&Value>) -> Result<Vec<Value>, WriteError> {
    let Some(v) = v else {
        return Ok(Vec::new());
    };
    let arr = v.as_array().ok_or_else(|| WriteError::new(400, "ожидается массив пар"))?;
    if arr.len() > PAIRS_MAX {
        return Err(WriteError::new(400, "пар не больше 8"));
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let pair = item.as_array().ok_or_else(|| WriteError::new(400, "пара [slug, число]"))?;
        if pair.len() != 2 {
            return Err(WriteError::new(400, "пара [slug, число]"));
        }
        let slug = pair[0].as_str().ok_or_else(|| WriteError::new(400, "slug продукта"))?;
        if !is_slug(slug) {
            return Err(WriteError::new(400, "slug продукта"));
        }
        let n = match pair[1].as_i64() {
            Some(n) if (0..=100).contains(&n) => n,
            _ => return Err(WriteError::new(400, "число ролей 0..100")),
        };
        out.push(json!([slug, n]));
    }
    Ok(out)
}

/// Проверка и нормализация отметки (неизвестные поля отбрасываются, умолчания подставляются).
pub fn parse_beat(v: &Value) -> Result<Map<String, Value>, WriteError> {
    let obj = v
        .as_object()
        .ok_or_else(|| WriteError::new(400, "body: ожидается объект"))?;
    let mut out = Map::new();
    let item = obj
        .get("item")
        .and_then(Value::as_str)
        .ok_or_else(|| WriteError::new(400, "item: строка обязательна"))?;
    if !is_doc_id(item) {
        return Err(WriteError::new(400, "item: недопустимый id пункта"));
    }
    out.insert("item".into(), json!(item));

    let total = count_value(
        obj.get("total").ok_or_else(|| WriteError::new(400, "total: число обязательно"))?,
        false,
    )?;
    out.insert("total".into(), total);

    out.insert("split".into(), json!(parse_pairs(obj.get("split"))?));
    out.insert("alloc".into(), json!(parse_pairs(obj.get("alloc"))?));
    out.insert("max".into(), json!(parse_pairs(obj.get("max"))?));

    let src = match obj.get("src") {
        None => "",
        Some(Value::String(s)) if s.chars().count() <= 40 => s.as_str(),
        Some(_) => return Err(WriteError::new(400, "src: строка до 40")),
    };
    out.insert("src".into(), json!(src));

    for key in ["want", "live", "extra", "cap"] {
        let val = match obj.get(key) {
            None => Value::Null,
            Some(v) => count_value(v, true)?,
        };
        out.insert(key.into(), val);
    }

    let mem = match obj.get("mem") {
        None => Value::Null,
        Some(Value::Null) => Value::Null,
        Some(v) => match v.as_f64() {
            Some(f) if (0.0..=100.0).contains(&f) => v.clone(),
            _ => return Err(WriteError::new(400, "mem: число 0..100")),
        },
    };
    out.insert("mem".into(), mem);

    let pause = match obj.get("pause") {
        None => "",
        Some(Value::String(s)) if matches!(s.as_str(), "" | "mac" | "queue") => s.as_str(),
        Some(_) => return Err(WriteError::new(400, "pause: '', mac или queue")),
    };
    out.insert("pause".into(), json!(pause));

    let seen = match obj.get("seen") {
        None => true,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(WriteError::new(400, "seen: boolean")),
    };
    out.insert("seen".into(), json!(seen));

    let hold = match obj.get("hold") {
        None => "",
        Some(Value::String(s)) if s.chars().count() <= 300 => s.as_str(),
        Some(_) => return Err(WriteError::new(400, "hold: строка до 300")),
    };
    out.insert("hold".into(), json!(hold));

    if let Some(by) = obj.get("by") {
        match by {
            Value::String(s) if s.chars().count() <= SESSION_MAX => {}
            _ => return Err(WriteError::new(400, "by: строка")),
        }
    }
    Ok(out)
}

/// Последняя отметка сторожа; до первой — пустой объект.
pub fn read_team(store: &Store) -> Value {
    match read_raw(store, KEY) {
        Some(v) if v.is_object() => v,
        _ => json!({}),
    }
}

pub fn beat_team(
    store: &Store,
    mut beat: Map<String, Value>,
    by: &str,
    now_ms: i64,
) -> Result<Value, WriteError> {
    let _guard = crate::settings::STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    beat.insert("by".into(), json!(slice_chars(by, SESSION_MAX)));
    beat.insert("at".into(), json!(iso_from_ms(now_ms)));
    let next = Value::Object(beat);
    write_setting(store, KEY, &next)?;
    Ok(next)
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
            "queue-rust-team-{n}-{}.db",
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let p = path.to_string_lossy().to_string();
        let conn = Connection::open(&p).unwrap();
        conn.execute_batch("create table settings (key text primary key, value text not null, updated_at integer not null default 0);").unwrap();
        (Store { backend: Backend::Sqlite(p.clone()), token_db: p.clone() }, p)
    }

    fn beat_json() -> Value {
        json!({
            "item": "d-team-split", "total": 12,
            "split": [["hr-helper", 6], ["taibe", 6]],
            "alloc": [["hr-helper", 6], ["taibe", 6]],
            "max": [["hr-helper", 8], ["taibe", 8]],
            "src": "очередь", "want": 12, "live": 11, "extra": 0, "cap": 12,
            "mem": 34.5, "pause": "", "hold": ""
        })
    }

    #[test]
    fn empty_beat_and_read() {
        let (store, path) = temp_store();
        assert_eq!(read_team(&store), json!({}));
        let now = 1_800_000_000_000i64;
        let parsed = parse_beat(&beat_json()).unwrap();
        let got = beat_team(&store, parsed, "token:team-agent", now).unwrap();
        assert_eq!(got["by"], "token:team-agent");
        assert_eq!(got["at"], iso_from_ms(now));
        assert_eq!(got["split"], json!([["hr-helper", 6], ["taibe", 6]]));
        assert_eq!(read_team(&store).get("live"), Some(&json!(11)));
        // Часам Mac не верим: поле at из тела не проходит в схему и перезаписывается сервером.
        let mut with_at = beat_json();
        with_at["at"] = json!("2000-01-01T00:00:00Z");
        let parsed = parse_beat(&with_at).unwrap();
        let got = beat_team(&store, parsed, "token:team-agent", now + 5).unwrap();
        assert_eq!(got["at"], iso_from_ms(now + 5));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn null_counts_and_seen_false() {
        let (store, path) = temp_store();
        let mut b = beat_json();
        b["want"] = Value::Null;
        b["live"] = Value::Null;
        b["extra"] = Value::Null;
        b["hold"] = json!("сбой сторожа Mac");
        b["seen"] = json!(false);
        let parsed = parse_beat(&b).unwrap();
        let got = beat_team(&store, parsed, "token:x", 1000).unwrap();
        assert!(got["live"].is_null());
        assert_eq!(got["seen"], false);
        assert_eq!(got["hold"], "сбой сторожа Mac");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn invalid_fields_rejected() {
        let mut b = beat_json();
        b["pause"] = json!("всегда");
        assert!(parse_beat(&b).is_err());

        let mut b = beat_json();
        b["hold"] = json!("x".repeat(301));
        assert!(parse_beat(&b).is_err());

        let mut b = beat_json();
        b["split"] = json!([["HR Helper", 6]]);
        assert!(parse_beat(&b).is_err());

        let mut b = beat_json();
        b["item"] = json!("a b");
        assert!(parse_beat(&b).is_err());

        let mut b = beat_json();
        b["total"] = json!(101);
        assert!(parse_beat(&b).is_err());

        let mut b = beat_json();
        b["mem"] = json!(101);
        assert!(parse_beat(&b).is_err());
    }
}
