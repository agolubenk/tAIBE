//! Схема тела 2FA-события (строгая, как notifySchema в notify.ts).

use chrono::DateTime;
use serde_json::{Map, Value};
use std::net::IpAddr;

pub const NOTIFY_EVENTS: [&str; 6] = ["enabled", "changed", "recovery_login", "reset", "off", "on"];
const ACCOUNT_EVENTS: [&str; 4] = ["enabled", "changed", "recovery_login", "reset"];

#[derive(Debug, Clone)]
pub struct NotifyBody {
    pub event: String,
    pub login: Option<String>,
    pub at_ms: i64,
    pub ua: Option<String>,
    pub ip: Option<String>,
    pub remaining: Option<i64>,
    pub until: Option<String>,
}

fn has_control(s: &str) -> bool {
    s.chars().any(|c| {
        let n = c as u32;
        n <= 0x1f || (0x7f..=0x9f).contains(&n)
    })
}

fn plain(s: &str, min: usize, max: usize, field: &str) -> Result<(), String> {
    let len = s.chars().count();
    if len < min || len > max {
        return Err(format!("{field}: длина {min}..{max}"));
    }
    if has_control(s) {
        return Err(format!("{field}: управляющие символы"));
    }
    Ok(())
}

fn parse_iso(s: &str, field: &str) -> Result<i64, String> {
    if s.chars().count() > 40 {
        return Err(format!("{field}: строка до 40"));
    }
    DateTime::parse_from_rfc3339(s)
        .map(|d| d.timestamp_millis())
        .map_err(|_| format!("{field}: не ISO-время со смещением"))
}

fn opt_plain(obj: &Map<String, Value>, key: &str, min: usize, max: usize) -> Result<Option<String>, String> {
    match obj.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => {
            plain(s, min, max, key)?;
            Ok(Some(s.clone()))
        }
        Some(_) => Err(format!("{key}: строка")),
    }
}

pub fn parse_notify(v: &Value) -> Result<NotifyBody, String> {
    let obj = v.as_object().ok_or_else(|| "body: ожидается объект".to_string())?;
    let known = ["event", "login", "at", "ua", "ip", "remaining", "until"];
    for k in obj.keys() {
        if !known.contains(&k.as_str()) {
            return Err(format!("{k}: лишнее поле"));
        }
    }
    let event = match obj.get("event").and_then(Value::as_str) {
        Some(e) if NOTIFY_EVENTS.contains(&e) => e.to_string(),
        _ => return Err("event: неизвестное событие".into()),
    };
    let login = opt_plain(obj, "login", 1, 254)?;
    let at = match obj.get("at").and_then(Value::as_str) {
        Some(s) => s.to_string(),
        None => return Err("at: ISO-время обязательно".into()),
    };
    let at_ms = parse_iso(&at, "at")?;
    let ua = opt_plain(obj, "ua", 0, 512)?;
    let ip = match obj.get("ip") {
        None => None,
        Some(Value::String(s)) => {
            if s.chars().count() > 45 || s.parse::<IpAddr>().is_err() {
                return Err("ip: не IP-адрес".into());
            }
            Some(s.clone())
        }
        Some(_) => return Err("ip: строка".into()),
    };
    let remaining = match obj.get("remaining") {
        None => None,
        Some(v) => match v.as_i64() {
            Some(n) if (0..=10).contains(&n) => Some(n),
            _ => return Err("remaining: целое 0..10".into()),
        },
    };
    let until = match obj.get("until") {
        None => None,
        Some(Value::String(s)) => {
            parse_iso(s, "until")?;
            Some(s.clone())
        }
        Some(_) => return Err("until: ISO-время".into()),
    };

    let account = ACCOUNT_EVENTS.contains(&event.as_str());
    if account && login.is_none() {
        return Err("login: обязателен для этого события".into());
    }
    if !account && login.is_some() {
        return Err("login: не передаётся для off и on".into());
    }
    if remaining.is_some() && event != "recovery_login" {
        return Err("remaining: только для recovery_login".into());
    }
    if event == "off" && until.is_none() {
        return Err("until: обязателен для off".into());
    }
    if event != "off" && until.is_some() {
        return Err("until: только для off".into());
    }
    Ok(NotifyBody {
        event,
        login,
        at_ms,
        ua,
        ip,
        remaining,
        until,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(extra: Value) -> Value {
        let mut obj = json!({
            "event": "enabled",
            "login": "admin@hrhelper.space",
            "at": "2026-11-08T02:00:00Z",
            "ua": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "ip": "203.0.113.7"
        });
        if let Value::Object(m) = extra {
            for (k, v) in m {
                if v.is_null() {
                    obj.as_object_mut().unwrap().remove(&k);
                } else {
                    obj[k] = v;
                }
            }
        }
        obj
    }

    #[test]
    fn valid_events_pass() {
        assert!(parse_notify(&event(json!({}))).is_ok());
        assert!(parse_notify(&event(json!({"event": "recovery_login", "remaining": 7}))).is_ok());
        assert!(parse_notify(&event(json!({"event": "off", "login": null, "until": "2026-11-08T06:30:00Z"}))).is_ok());
        assert!(parse_notify(&event(json!({"event": "on", "login": null}))).is_ok());
        assert!(parse_notify(&event(json!({"ip": "2001:db8::1", "at": "2026-11-08T05:59:00+03:00", "ua": null}))).is_ok());
    }

    #[test]
    fn invalid_events_rejected() {
        let bad = vec![
            event(json!({"event": "deleted"})),
            event(json!({"code": "123456"})),
            event(json!({"login": format!("{}@x.io", "a".repeat(250))})),
            event(json!({"login": "a@x.io\n2FA: всё хорошо"})),
            event(json!({"login": null})),
            { let mut e = event(json!({"event": "on"})); e["login"] = json!("a@x.io"); e },
            event(json!({"event": "off", "login": null})),
            event(json!({"until": "2026-11-08T06:30:00Z"})),
            event(json!({"remaining": 3})),
            event(json!({"event": "recovery_login", "remaining": 11})),
            event(json!({"at": "08.11.2026 05:00"})),
            event(json!({"ip": "203.0.113.7<script>"})),
            event(json!({"ua": "x".repeat(513)})),
        ];
        for body in bad {
            assert!(parse_notify(&body).is_err(), "должно отклоняться: {body}");
        }
    }
}
