//! PR репозитория консоли за 7 дней — порт `server/queue/prs.ts`.
//!
//! Источник — GitHub GraphQL токеном мёржей; «из этой очереди» — PR, у которого есть пункт мёржа HR
//! (номер — тем же правилом `mergePlan`, что у кнопки «Влить»). Ответ кэшируется на 5 минут
//! (ошибка — на минуту).

use crate::github::{github_graphql, merge_plan, GithubSettings, Transport};
use crate::query;
use crate::store::{Store, Vis};
use crate::write::WriteError;
use crate::Actor;
use chrono::Utc;
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const PR_WINDOW_DAYS: i64 = 7;
const DAY_MS: i64 = 86_400_000;
const PAGES: usize = 3;
const TTL_MS: i64 = 5 * 60_000;
const ERROR_TTL_MS: i64 = 60_000;
const DEFAULT_PRODUCT: &str = "hr-helper";

const QUERY: &str = "query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){pullRequests(first:100,after:$after,orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor}nodes{number title createdAt mergedAt state}}}}";

struct Cache {
    at: i64,
    ttl: i64,
    body: Value,
}

fn cache() -> &'static Mutex<Option<Cache>> {
    static CACHE: OnceLock<Mutex<Option<Cache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

pub fn reset_cache() {
    if let Ok(mut c) = cache().lock() {
        *c = None;
    }
}

fn millis() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn iso(at: i64) -> String {
    chrono::DateTime::<Utc>::from_timestamp_millis(at)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Номера PR из пунктов мёржа HR; пункт другого репозитория (поле repo или -R команды) — не этот PR.
fn queue_pr_numbers(store: &Store, repo: &str) -> Result<Vec<i64>, WriteError> {
    let mut out: Vec<i64> = Vec::new();
    let docs = query::list_docs(store, "items", &Vis::Of(vec![DEFAULT_PRODUCT.to_string()]))?.docs;
    for d in docs {
        let data = d.get("data").cloned().unwrap_or(Value::Null);
        if data.get("kind").and_then(Value::as_str) != Some("merge") {
            continue;
        }
        let plan = merge_plan(&data);
        if let Some(pr) = plan.pr {
            let same = match &plan.repo {
                None => true,
                Some(r) => r.eq_ignore_ascii_case(repo),
            };
            if same && !out.contains(&pr) {
                out.push(pr);
            }
        }
    }
    Ok(out)
}

fn parse_ts(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

fn load(store: &Store, t: &dyn Transport, now: i64) -> Result<Value, WriteError> {
    let settings = GithubSettings::load(store)?;
    let since = now - PR_WINDOW_DAYS * DAY_MS;
    let mut nodes: Vec<Value> = Vec::new();
    let mut repo = String::new();
    let mut after: Option<String> = None;
    for _ in 0..PAGES {
        let variables = json!({ "after": after });
        let (r, data) = github_graphql(t, &settings, QUERY, &variables)?;
        repo = r;
        let bad = || WriteError::new(503, "GitHub вернул неожиданный ответ");
        let page = data
            .get("repository")
            .and_then(|r| r.get("pullRequests"))
            .ok_or_else(bad)?;
        let page_info = page.get("pageInfo").ok_or_else(bad)?;
        let has_next = page_info.get("hasNextPage").and_then(Value::as_bool).ok_or_else(bad)?;
        let end_cursor = page_info
            .get("endCursor")
            .and_then(Value::as_str)
            .map(String::from);
        let page_nodes = page.get("nodes").and_then(Value::as_array).ok_or_else(bad)?;
        let mut last_created: Option<String> = None;
        for n in page_nodes {
            let number = n.get("number").and_then(Value::as_i64).ok_or_else(bad)?;
            let title = n.get("title").and_then(Value::as_str).unwrap_or("").to_string();
            let created = n.get("createdAt").and_then(Value::as_str).unwrap_or("").to_string();
            let merged = n.get("mergedAt").cloned().unwrap_or(Value::Null);
            let state = n.get("state").and_then(Value::as_str).unwrap_or("").to_string();
            nodes.push(json!({
                "number": number,
                "title": title,
                "createdAt": created,
                "mergedAt": merged,
                "state": state,
            }));
            last_created = Some(created);
        }
        let done = !has_next || last_created.is_none() || {
            let last_ts = parse_ts(last_created.as_deref().unwrap_or("")).unwrap_or(0);
            last_ts < since
        };
        if done {
            break;
        }
        after = end_cursor;
    }
    let ours = queue_pr_numbers(store, &repo)?;
    let mut prs: Vec<Value> = Vec::new();
    for p in nodes {
        let created = p.get("createdAt").and_then(Value::as_str).unwrap_or("");
        let created_ts = parse_ts(created).unwrap_or(0);
        if created_ts < since {
            continue;
        }
        let state = p.get("state").and_then(Value::as_str).unwrap_or("");
        let merged = p.get("mergedAt").cloned().unwrap_or(Value::Null);
        let merged_ok = merged.as_str().map(|s| !s.is_empty()).unwrap_or(false);
        if !(state == "OPEN" || merged_ok) {
            continue;
        }
        let number = p.get("number").and_then(Value::as_i64).unwrap_or(0);
        let title: String = p
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(160)
            .collect();
        prs.push(json!({
            "n": number,
            "title": title,
            "opened": created,
            "merged": merged,
            "ours": ours.contains(&number),
        }));
    }
    prs.reverse();
    Ok(json!({
        "repo": repo,
        "at": iso(now),
        "days": PR_WINDOW_DAYS,
        "prs": prs,
    }))
}

/// PR за окно для графика; null — актору не виден HR (репозиторий консоли — HR).
pub fn recent_prs(store: &Store, t: &dyn Transport, actor: &Actor, now: i64) -> Option<Value> {
    if !actor.vis().can_see(DEFAULT_PRODUCT) {
        return None;
    }
    if let Ok(guard) = cache().lock() {
        if let Some(c) = guard.as_ref() {
            if now - c.at < c.ttl {
                return Some(c.body.clone());
            }
        }
    }
    let body = match load(store, t, now) {
        Ok(v) => v,
        Err(e) => json!({
            "repo": null,
            "at": iso(now),
            "days": PR_WINDOW_DAYS,
            "prs": [],
            "error": e.message,
        }),
    };
    let ttl = if body.get("error").is_some() { ERROR_TTL_MS } else { TTL_MS };
    if let Ok(mut guard) = cache().lock() {
        *guard = Some(Cache { at: now, ttl, body: body.clone() });
    }
    let _ = millis();
    Some(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Backend;
    use crate::write::{write_doc, WriteOptions};
    use serde_json::Value;
    use std::sync::Mutex;

    struct PrTransport {
        calls: Mutex<Vec<String>>,
    }

    impl Transport for PrTransport {
        fn call(&self, method: &str, path: &str, _token: &str, body: Option<&Value>) -> crate::github::GithubResponse {
            self.calls.lock().unwrap().push(format!("{method} {path}"));
            let _ = body;
            if method == "POST" && path == "/graphql" {
                let nodes = json!([
                    {"number": 5, "title": "feat: x", "createdAt": "2026-12-20T10:00:00Z", "mergedAt": null, "state": "OPEN"},
                    {"number": 6, "title": "fix: y", "createdAt": "2026-12-19T10:00:00Z", "mergedAt": "2026-12-19T12:00:00Z", "state": "MERGED"}
                ]);
                let data = json!({"repository": {"pullRequests": {
                    "pageInfo": {"hasNextPage": false, "endCursor": null},
                    "nodes": nodes
                }}});
                return crate::github::GithubResponse { status: 200, text: json!({"data": data}).to_string() };
            }
            crate::github::GithubResponse { status: 404, text: "{}".into() }
        }
    }

    #[test]
    fn prs_marks_ours_and_caches() {
        reset_cache();
        let path = crate::tests::temp_db();
        let store = Store { backend: Backend::Sqlite(path.clone()), token_db: path.clone() };
        std::env::set_var("OQ_GITHUB_MERGE_TOKEN", "test-token");
        std::env::set_var("OQ_GITHUB_REPO", "agolubenk/HR_Helper-v2");
        let settings = GithubSettings::load(&store).unwrap();
        assert_eq!(settings.repo, "agolubenk/HR_Helper-v2");
        let owner = Actor { name: "console:o@x".into(), scopes: vec!["owner".into()], products: vec!["*".into()] };
        write_doc(&store, &owner, "items", "m-5", &json!({"kind": "merge", "title": "PR 5", "pr": 5, "sha": "a".repeat(40), "base": "main"}), &WriteOptions::default()).unwrap();
        let t = PrTransport { calls: Mutex::new(Vec::new()) };
        // now = 2026-12-21T10:00:00Z
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-21T10:00:00Z").unwrap().timestamp_millis();
        let list = recent_prs(&store, &t, &owner, now).unwrap();
        assert_eq!(list["repo"], "agolubenk/HR_Helper-v2");
        let prs = list["prs"].as_array().unwrap();
        assert_eq!(prs.len(), 2);
        assert_eq!(prs[0]["n"], 6);
        assert_eq!(prs[0]["ours"], false);
        assert_eq!(prs[1]["n"], 5);
        assert_eq!(prs[1]["ours"], true);
        assert_eq!(t.calls.lock().unwrap().len(), 1);
        // Кэш: второй вызов не ходит в GitHub.
        let again = recent_prs(&store, &t, &owner, now + 1000).unwrap();
        assert_eq!(again["prs"].as_array().unwrap().len(), 2);
        assert_eq!(t.calls.lock().unwrap().len(), 1);
        // Нет HR у токена — None.
        let reader = Actor { name: "token:r".into(), scopes: vec!["read".into()], products: vec!["taibe".into()] };
        assert!(recent_prs(&store, &t, &reader, now).is_none());
        reset_cache();
        let _ = std::fs::remove_file(path);
    }
}
