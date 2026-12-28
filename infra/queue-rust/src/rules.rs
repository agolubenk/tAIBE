//! Правила записи и чтения очереди, перенесённые из Node:
//! item_cmd (идемпотентный systemd-run, b64, отпечаток команд), plan_end (срок строки плана), open_rule (?open=1).

use crate::store::{Conn, Vis};
use crate::write::WriteError;
use base64::Engine;
use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

const UNIT_NAME_CHARS: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.@:-";
const B64_REF: &str = "{{b64}}";
const B64_MAX: usize = 8000;
const SESSION_MAX: usize = 1000;

fn is_unit_char(c: char) -> bool {
    UNIT_NAME_CHARS.contains(c)
}

/// Постоянные имена юнитов из `systemd-run --unit=...` в строке (без `$`, `${}`, переменных).
fn unit_names_in_line(line: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if !line.contains("systemd-run") {
        return out;
    }
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        // ищем "--unit", слева пробел или начало
        let left_ok = i == 0 || bytes[i - 1].is_ascii_whitespace();
        if left_ok && line[i..].starts_with("--unit") {
            let mut j = i + "--unit".len();
            let rest = &line[j..];
            let skip_ws = if rest.starts_with('=') {
                j += 1;
                false
            } else if rest.starts_with(char::is_whitespace) {
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                true
            } else {
                i += 1;
                continue;
            };
            let _ = skip_ws;
            let quote = line[j..].chars().next().filter(|c| *c == '"' || *c == '\'').unwrap_or('\0');
            let qlen = if quote == '\0' { 0 } else { 1 };
            j += qlen;
            let start = j;
            while j < bytes.len() && is_unit_char(bytes[j] as char) {
                j += 1;
            }
            let name = &line[start..j];
            let end_ok = if quote != '\0' {
                if !line[j..].starts_with(quote) {
                    i += 1;
                    continue;
                }
                j += 1;
                j == line.len() || bytes[j].is_ascii_whitespace()
            } else {
                j == line.len() || bytes[j].is_ascii_whitespace()
            };
            if end_ok
                && !name.is_empty()
                && !name.contains('$')
                && !name.contains('{')
                && !out.iter().any(|u| u == name)
            {
                out.push(name.to_string());
            }
            i = j;
            continue;
        }
        i += 1;
    }
    out
}

pub fn systemd_unit_names(cmd: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in cmd.split('\n') {
        for u in unit_names_in_line(line) {
            if !out.contains(&u) {
                out.push(u);
            }
        }
    }
    out
}

fn handled(cmd: &str, unit: &str) -> bool {
    for line in cmd.split('\n') {
        if !line.contains("reset-failed") {
            continue;
        }
        let re = Regex::new(&format!(r"reset-failed[^\n]*\b{}\b", regex::escape(unit))).unwrap();
        if re.is_match(line) {
            return true;
        }
    }
    false
}

fn quote_start_at(line: &str, pos: usize) -> Option<usize> {
    let mut quote = '\0';
    let mut start: isize = -1;
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() && i < pos {
        let ch = chars[i];
        if quote != '\0' {
            if ch == '\\' && quote == '"' {
                i += 1;
            } else if ch == quote {
                quote = '\0';
            }
            i += 1;
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = ch;
            start = (i + 1) as isize;
        }
        i += 1;
    }
    if quote != '\0' && start >= 0 {
        Some(start as usize)
    } else {
        None
    }
}

fn fix_base64_payloads(cmd: &str) -> String {
    let re = Regex::new(r"[A-Za-z0-9+/]{40,}={0,2}").unwrap();
    if !re.is_match(cmd) {
        return cmd.to_string();
    }
    re.replace_all(cmd, |caps: &regex::Captures| {
        let token = &caps[0];
        let engine = base64::engine::general_purpose::STANDARD;
        let Ok(buf) = engine.decode(token.as_bytes()) else {
            return token.to_string();
        };
        let Ok(decoded) = String::from_utf8(buf.clone()) else {
            return token.to_string();
        };
        if !decoded.contains("systemd-run") {
            return token.to_string();
        }
        if decoded.chars().any(|c| (c as u32) < 0x20 && !matches!(c, '\t' | '\n' | '\r')) {
            return token.to_string();
        }
        let re_stripped = |s: &str| s.trim_end_matches('=').to_string();
        if re_stripped(&engine.encode(&buf)) != re_stripped(token) {
            return token.to_string();
        }
        let fixed = idempotent_cmd(&decoded);
        if fixed == decoded {
            token.to_string()
        } else {
            engine.encode(fixed.as_bytes())
        }
    })
    .into_owned()
}

/// Команда с прелюдией stop/reset-failed для каждого фиксированного юнита, который ещё не чистится в команде.
pub fn idempotent_cmd(cmd: &str) -> String {
    if cmd.is_empty() {
        return cmd.to_string();
    }
    let fixed = fix_base64_payloads(cmd);
    if !fixed.contains("systemd-run") {
        return fixed;
    }
    let units = systemd_unit_names(&fixed);
    if units.is_empty() || units.iter().all(|u| handled(&fixed, u)) {
        return fixed;
    }
    let mut out: Vec<String> = Vec::new();
    let mut done: Vec<String> = units.iter().filter(|u| handled(&fixed, u)).cloned().collect();
    for line in fixed.split('\n') {
        if !line.contains("systemd-run") {
            out.push(line.to_string());
            continue;
        }
        let pending: Vec<String> = unit_names_in_line(line)
            .into_iter()
            .filter(|u| !done.contains(u))
            .collect();
        if pending.is_empty() {
            out.push(line.to_string());
            continue;
        }
        let first = line.find("systemd-run").unwrap();
        let byte_pos = line[..first].chars().count();
        if let Some(inside_char) = quote_start_at(line, byte_pos) {
            let inside_byte = line.char_indices().nth(inside_char).map(|(b, _)| b).unwrap_or(line.len());
            let pre: String = pending
                .iter()
                .map(|u| format!("systemctl stop {u} 2>/dev/null || true; systemctl reset-failed {u} 2>/dev/null || true; "))
                .collect();
            out.push(format!("{}{}{}", &line[..inside_byte], pre, &line[inside_byte..]));
        } else {
            let indent: String = line.chars().take_while(|c| *c == ' ' || *c == '\t').collect();
            for u in &pending {
                out.push(format!("{indent}systemctl stop {u} 2>/dev/null || true"));
                out.push(format!("{indent}systemctl reset-failed {u} 2>/dev/null || true"));
            }
            out.push(line.to_string());
        }
        for u in pending {
            done.push(u);
        }
    }
    out.join("\n")
}

pub fn idempotent_item_data(data: &Value) -> Value {
    let Some(obj) = data.as_object() else {
        return data.clone();
    };
    let mut out = obj.clone();
    let mut changed = false;
    for k in ["cmd", "cmd2", "after", "after2"] {
        if let Some(Value::String(v)) = obj.get(k) {
            if v.is_empty() {
                continue;
            }
            let fixed = idempotent_cmd(v);
            if &fixed != v {
                out.insert(k.to_string(), Value::String(fixed));
                changed = true;
            }
        }
    }
    if changed {
        Value::Object(out)
    } else {
        data.clone()
    }
}

/// Дубликат Base64 из cmd и cmd2 хранится один раз полем b64 (OPS-18, AC-2).
pub fn pack_b64(data: &Value) -> Value {
    let Some(obj) = data.as_object() else {
        return data.clone();
    };
    let (Some(Value::String(cmd)), Some(Value::String(cmd2))) = (obj.get("cmd"), obj.get("cmd2")) else {
        return data.clone();
    };
    let re = Regex::new(r"[A-Za-z0-9+/]{200,}={0,2}").unwrap();
    let shared = re
        .find_iter(cmd)
        .map(|m| m.as_str())
        .filter(|run| cmd2.contains(run))
        .max_by_key(|run| run.len());
    let Some(shared) = shared else {
        return data.clone();
    };
    let mut out = obj.clone();
    out.insert("b64".into(), Value::String(shared.to_string()));
    out.insert("cmd".into(), Value::String(cmd.replace(shared, B64_REF)));
    out.insert("cmd2".into(), Value::String(cmd2.replace(shared, B64_REF)));
    Value::Object(out)
}

/// Развёртка b64 обратно в cmd и cmd2: страница и бот видят прежние команды целиком.
pub fn unpack_b64(data: &Value) -> Value {
    let Some(obj) = data.as_object() else {
        return data.clone();
    };
    let Some(Value::String(b64)) = obj.get("b64") else {
        return data.clone();
    };
    let mut out = obj.clone();
    out.remove("b64");
    if b64.len() > B64_MAX {
        return Value::Object(out);
    }
    for key in ["cmd", "cmd2"] {
        let Some(Value::String(value)) = out.get(key).cloned() else {
            continue;
        };
        let parts: Vec<&str> = value.split(B64_REF).collect();
        if parts.len() > 1 {
            let new_len = value.len() + (parts.len() - 1) * (b64.len() - B64_REF.len());
            if new_len <= B64_MAX {
                out.insert(key.to_string(), Value::String(parts.join(b64)));
            }
        }
    }
    Value::Object(out)
}

/// Отпечаток команд пункта для OPS-18 AC-3: правка cmd/cmd2/after после ответа владельца.
pub fn cmd_fingerprint(data: &Value) -> String {
    let pick = |k: &str| match data.get(k) {
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    };
    let arr = json!([pick("cmd"), pick("cmd2"), pick("after")]);
    let s = serde_json::to_string(&arr).unwrap_or_else(|_| "[]".into());
    hex::encode(Sha256::digest(s.as_bytes()))
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ItemState {
    Open,
    Again,
    Done,
}

pub fn parse_ts(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

/// Открыт ли пункт владельцу — одно правило на всех (open-rule.ts).
pub fn oq_item_state(kind: Option<&str>, check: Option<&Value>) -> ItemState {
    let c = check.cloned().unwrap_or_else(|| json!({}));
    let answered = match kind {
        Some("decision") | Some("permit") => c.get("choice").map(|v| !v.is_null() && v.as_str() != Some("")).unwrap_or(false),
        Some("inbox") | Some("prompt") => {
            c.get("done").and_then(Value::as_bool) == Some(true)
                || c.get("agentStatus").and_then(Value::as_str) == Some("done")
        }
        _ => c.get("done").and_then(Value::as_bool) == Some(true),
    };
    if !answered {
        return ItemState::Open;
    }
    let blocked = c.get("blockedAt").and_then(Value::as_str).or_else(|| c.get("agentAt").and_then(Value::as_str));
    let answered_at = c.get("ownerAt").and_then(Value::as_str).or_else(|| c.get("at").and_then(Value::as_str));
    let again = c.get("agentStatus").and_then(Value::as_str) == Some("blocked")
        && blocked.and_then(parse_ts).is_some()
        && answered_at.and_then(parse_ts).is_some()
        && blocked.and_then(parse_ts) > answered_at.and_then(parse_ts);
    let changed = c
        .get("cmdChangedAt")
        .and_then(Value::as_str)
        .and_then(parse_ts)
        .zip(answered_at.and_then(parse_ts))
        .map(|(a, b)| a >= b)
        .unwrap_or(false);
    if again || changed {
        ItemState::Again
    } else {
        ItemState::Done
    }
}

const DUE_MOVE: &str = "move";
const DUE_REFS_MAX: usize = 50;

fn day(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.chars().take(10).collect(),
        _ => String::new(),
    }
}

fn due_ref_ok(v: &str) -> bool {
    // ^(?:d-[A-Za-z0-9_.~:@+-]*-due|[a-z][a-z0-9-]{1,30}-d-due)(-[A-Za-z0-9_.~:@+-]*)?$
    if let Some(rest) = v.strip_prefix("d-") {
        let Some(rest) = rest.strip_suffix("") else { return false };
        // d-<prod>-due[-<тема>]
        if let Some(idx) = rest.find("-due") {
            let (prod, tail) = rest.split_at(idx);
            let tail = &tail["-due".len()..];
            let prod_ok = !prod.is_empty()
                && prod.chars().all(|c| c.is_ascii_alphanumeric() || "_.~:@+-".contains(c));
            let tail_ok = tail.is_empty()
                || (tail.starts_with('-')
                    && tail[1..].chars().all(|c| c.is_ascii_alphanumeric() || "_.~:@+-".contains(c)));
            return prod_ok && tail_ok;
        }
        return false;
    }
    // <slug>-d-due[-<тема>]
    if let Some(idx) = v.find("-d-due") {
        let slug = &v[..idx];
        let mut sc = slug.chars();
        let slug_ok = sc.next().map(|c| c.is_ascii_lowercase()).unwrap_or(false)
            && (2..=31).contains(&slug.chars().count())
            && slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
        let tail = &v[idx + "-d-due".len()..];
        let tail_ok = tail.is_empty()
            || (tail.starts_with('-')
                && tail[1..].chars().all(|c| c.is_ascii_alphanumeric() || "_.~:@+-".contains(c)));
        return slug_ok && tail_ok;
    }
    false
}

fn same_json(a: Option<&Value>, b: Option<&Value>) -> bool {
    a.cloned().unwrap_or(Value::Null) == b.cloned().unwrap_or(Value::Null)
}

/// Строка moveTo, чьей даты нет в тексте решения (TB-112).
pub fn move_to_unseen(move_to: Option<&Value>, text: &str) -> Option<(String, String)> {
    let Some(Value::Object(map)) = move_to else { return None };
    for (row, date) in map {
        let Some(Value::String(date)) = Some(date) else { continue };
        if date.len() != 10 || !date.is_char_boundary(10) {
            continue;
        }
        let ok = date.chars().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() });
        if !ok {
            continue;
        }
        let short = format!(r"(?:^|[^0-9]){}[.]({})(?:[^0-9]|$)", &date[8..10], &date[5..7]);
        let seen = text.contains(date.as_str())
            || Regex::new(&short).map(|r| r.is_match(text)).unwrap_or(false);
        if !seen {
            return Some((row.clone(), date.clone()));
        }
    }
    None
}

/// Правило срока строки плана (plan-end.ts) для записи агента. Владельцу не применяется.
pub fn guard_plan_end(
    conn: &mut Conn,
    row_id: &str,
    before: Option<&Value>,
    merged: &mut Map<String, Value>,
    vis: &Vis,
) -> Result<(), WriteError> {
    let due_ref = merged.get("dueRef").cloned();
    merged.remove("dueRef");
    let Some(before) = before else {
        if merged.get("dueRefs").is_some() {
            return Err(WriteError::new(409, "dueRefs ведёт сервер: у новой строки их нет"));
        }
        if let Some(base) = merged.get("basePlanEnd") {
            if day(Some(base)) != day(merged.get("planEnd")) {
                return Err(WriteError::new(409, "basePlanEnd новой строки — её planEnd или пусто: первый план ставит сервер"));
            }
        }
        return Ok(());
    };
    let sent_base = merged.get("basePlanEnd").cloned();
    let sent_refs = merged.get("dueRefs").cloned();
    for k in ["basePlanEnd", "dueRefs"] {
        match before.get(k) {
            Some(v) if !v.is_null() => {
                merged.insert(k.into(), v.clone());
            }
            _ => {
                merged.remove(k);
            }
        }
    }
    let prev = day(before.get("planEnd"));
    let next = day(merged.get("planEnd"));
    if !prev.is_empty() && !(!next.is_empty() && next.as_str() <= prev.as_str()) {
        allow_shift(conn, row_id, &prev, &next, due_ref.as_ref(), before, merged, vis)?;
    }
    if sent_base.is_some() && !same_json(sent_base.as_ref(), before.get("basePlanEnd")) {
        return Err(WriteError::new(409, "basePlanEnd — первый план строки: его ставит сервер при первом сдвиге, агент не меняет"));
    }
    if sent_refs.is_some() && !same_json(sent_refs.as_ref(), before.get("dueRefs")) {
        return Err(WriteError::new(409, "dueRefs ведёт сервер: ссылку на ответ передают в dueRef"));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn allow_shift(
    conn: &mut Conn,
    row_id: &str,
    prev: &str,
    next: &str,
    due_ref: Option<&Value>,
    before: &Value,
    merged: &mut Map<String, Value>,
    vis: &Vis,
) -> Result<(), WriteError> {
    if next.is_empty() {
        return Err(WriteError::new(409, format!("Снять planEnd («{prev}») может только владелец")));
    }
    let how = format!("Сдвиг срока позже «{prev}» — только по ответу владельца: решение d-<продукт>-due[-<тема>] (hr-helper) или <продукт>-d-due[-<тема>] (другой продукт) с rows: [«{row_id}»], moveTo: {{«{row_id}»: дата}} и вариантом id «{DUE_MOVE}» («перенести»); его id — в dueRef этой записи. Раньше срок — без ответа");
    let Some(Value::String(due_ref)) = due_ref else {
        return Err(WriteError::new(409, format!("planEnd не переписывается. {how}")));
    };
    if !due_ref_ok(due_ref) {
        return Err(WriteError::new(409, format!("planEnd не переписывается. {how}")));
    }
    let item = conn.doc("items", due_ref)?;
    let Some(item) = item.filter(|i| vis.can_see(&i.product)) else {
        return Err(WriteError::new(409, format!("Нет решения items/{due_ref}. {how}")));
    };
    let d: Value = serde_json::from_str(&item.data_json).unwrap_or(Value::Null);
    let has_row = d.get("rows").and_then(Value::as_array).map(|a| a.iter().any(|r| r.as_str() == Some(row_id))).unwrap_or(false);
    if !has_row {
        return Err(WriteError::new(409, format!("В решении {due_ref} нет этой строки (rows). {how}")));
    }
    let answer: Value = match conn.doc("checks", due_ref)? {
        Some(c) if vis.can_see(&c.product) => serde_json::from_str(&c.data_json).unwrap_or_else(|_| json!({})),
        _ => json!({}),
    };
    if answer.get("choice").and_then(Value::as_str) != Some(DUE_MOVE) {
        let got = answer.get("choice").cloned().unwrap_or(Value::Null);
        let got = got.as_str().map(|s| s.to_string()).unwrap_or_else(|| "нет".into());
        return Err(WriteError::new(409, format!("Владелец не ответил «перенести» в {due_ref} (ответ: {got}). {how}")));
    }
    let label = d
        .get("options")
        .and_then(Value::as_array)
        .and_then(|opts| opts.iter().find(|o| o.get("id").and_then(Value::as_str) == Some(DUE_MOVE)))
        .and_then(|o| o.get("label"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !label.to_lowercase().contains("перенести") {
        return Err(WriteError::new(409, format!("Вариант «{DUE_MOVE}» в {due_ref} подписан «{label}», а не «Перенести…»: владелец выбирал по подписи")));
    }
    let owner_at = answer.get("ownerAt").and_then(Value::as_str).and_then(parse_ts);
    if owner_at.map(|t| item.updated_at > t).unwrap_or(true) {
        return Err(WriteError::new(409, format!("Решение {due_ref} изменено после ответа владельца (или ответ без отметки сервера) — нужен новый ответ на текущий текст")));
    }
    let to = d
        .get("moveTo")
        .and_then(|m| m.get(row_id))
        .and_then(Value::as_str)
        .map(|s| s.to_string())
        .unwrap_or_default();
    let date_ok = to.len() == 10 && to.chars().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() });
    if !date_ok {
        return Err(WriteError::new(409, format!("В решении {due_ref} нет даты переноса строки (moveTo[«{row_id}»]). {how}")));
    }
    if next > to.as_str() {
        return Err(WriteError::new(409, format!("Перенос по {due_ref} — не позже «{to}»: эту дату видел владелец")));
    }
    let used: Vec<String> = before
        .get("dueRefs")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    if used.iter().any(|r| r == due_ref) {
        return Err(WriteError::new(409, format!("Ответ {due_ref} уже потрачен на сдвиг этой строки: новый сдвиг — новое решение")));
    }
    if used.len() >= DUE_REFS_MAX {
        return Err(WriteError::new(409, format!("У строки уже {DUE_REFS_MAX} переносов по ответам — дальше срок меняет только владелец")));
    }
    let mut next_refs: Vec<Value> = used.into_iter().map(Value::String).collect();
    next_refs.push(Value::String(due_ref.clone()));
    merged.insert("dueRefs".into(), Value::Array(next_refs));
    if before.get("basePlanEnd").is_none() {
        if let Some(v) = before.get("planEnd") {
            merged.insert("basePlanEnd".into(), v.clone());
        }
    }
    Ok(())
}

pub const SESSION_LIMIT: usize = SESSION_MAX;
