//! Мёрж и деплой из очереди задач — порт `server/queue/github.ts`.
//!
//! Гарантии: вливается только одобренное «Контролем» (полный SHA головы `sha` и база PR `base`),
//! ровно показанный head SHA, `[skip ci]` из пункта/команды/заголовка, способ и заголовок из пункта
//! или команды, PR чужого репозитория (`repo`, `-R`, URL, `GH_REPO`), пауза 30 с и один мёрж в полёте.

use crate::merge_cmd::{gh_merge_command, loose_repos, merge_flags, FoundRepos};
use crate::store::Store;
use crate::write::{write_doc, WriteError, WriteOptions};
use crate::Actor;
use chrono::Utc;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const DEFAULT_PRODUCT: &str = "hr-helper";
const MERGE_GAP_MS: i64 = 30_000;

fn re(p: &str) -> Regex {
    Regex::new(p).expect("regex")
}

fn millis() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn iso(at: i64) -> String {
    chrono::DateTime::<Utc>::from_timestamp_millis(at)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[derive(Clone, Debug)]
pub struct GithubResponse {
    pub status: u16,
    pub text: String,
}

pub trait Transport: Send + Sync {
    fn call(&self, method: &str, path: &str, token: &str, body: Option<&Value>) -> GithubResponse;
}

/// Настоящий транспорт: `curl` к api.github.com (как REST, так и GraphQL).
pub struct CurlTransport;

impl Transport for CurlTransport {
    fn call(&self, method: &str, path: &str, token: &str, body: Option<&Value>) -> GithubResponse {
        let mut cmd = std::process::Command::new("curl");
        cmd.arg("-sS")
            .arg("--max-time")
            .arg("20")
            .arg("-X")
            .arg(method)
            .arg("-H")
            .arg(format!("Authorization: Bearer {token}"))
            .arg("-H")
            .arg("Accept: application/vnd.github+json")
            .arg("-H")
            .arg("X-GitHub-Api-Version: 2022-11-28")
            .arg("-w")
            .arg("\n%{http_code}");
        if let Some(b) = body {
            cmd.arg("-H")
                .arg("Content-Type: application/json")
                .arg("--data-binary")
                .arg(serde_json::to_string(b).unwrap_or_default());
        }
        cmd.arg(format!("https://api.github.com{path}"));
        match cmd.output() {
            Ok(o) => {
                let stdout = String::from_utf8_lossy(&o.stdout).to_string();
                let (text, code) = match stdout.rsplit_once('\n') {
                    Some((t, c)) => (t.to_string(), c.trim().parse::<u16>().unwrap_or(0)),
                    None => (String::new(), stdout.trim().parse::<u16>().unwrap_or(0)),
                };
                GithubResponse { status: code, text }
            }
            Err(_) => GithubResponse { status: 0, text: String::new() },
        }
    }
}

pub fn default_transport() -> &'static dyn Transport {
    static T: OnceLock<CurlTransport> = OnceLock::new();
    T.get_or_init(|| CurlTransport)
}

#[derive(Clone, Debug)]
pub struct GithubSettings {
    pub repo: String,
    pub workflow: String,
    pub token: String,
}

impl GithubSettings {
    pub fn load(store: &Store) -> Result<Self, WriteError> {
        let mut repo = "agolubenk/HR_Helper-v2".to_string();
        let mut workflow = "deploy-contabo.yml".to_string();
        if let Ok(conn) = store.sqlite_token_conn() {
            let raw: Result<String, _> =
                conn.query_row("select value from settings where key = 'github' limit 1", [], |r| r.get(0));
            if let Ok(raw) = raw {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    if let Some(r) = v.get("repo").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                        repo = r.trim().to_string();
                    }
                    if let Some(w) = v.get("workflow").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                        workflow = w.trim().to_string();
                    }
                }
            }
        }
        if let Ok(r) = std::env::var("OQ_GITHUB_REPO") {
            if !r.trim().is_empty() {
                repo = r.trim().to_string();
            }
        }
        if let Ok(w) = std::env::var("OQ_GITHUB_WORKFLOW") {
            if !w.trim().is_empty() {
                workflow = w.trim().to_string();
            }
        }
        let token = std::env::var("OQ_GITHUB_MERGE_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| std::env::var("OQ_GITHUB_TOKEN").ok().filter(|s| !s.trim().is_empty()))
            .unwrap_or_default();
        if !re(r"^[\w.-]+/[\w.-]+$").is_match(&repo) || !re(r"^[\w.-]+$").is_match(&workflow) {
            return Err(WriteError::new(503, "GitHub не настроен: репозиторий или workflow"));
        }
        if token.is_empty() {
            return Err(WriteError::new(
                503,
                "Нет токена для мёржей: на сервере выполните npm run oq -- merge-token (README очереди)",
            ));
        }
        Ok(Self { repo, workflow, token })
    }
}

pub struct MergeGate {
    state: Mutex<GateState>,
}

struct GateState {
    last_merge_at: i64,
    in_flight: bool,
}

pub struct MergeGuard<'a> {
    gate: &'a MergeGate,
}

impl Drop for MergeGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut s) = self.gate.state.lock() {
            s.in_flight = false;
        }
    }
}

impl MergeGate {
    pub fn new() -> Self {
        Self { state: Mutex::new(GateState { last_merge_at: 0, in_flight: false }) }
    }

    pub fn begin(&self) -> Result<MergeGuard<'_>, WriteError> {
        let mut s = self.state.lock().map_err(|_| WriteError::internal("merge gate"))?;
        if s.in_flight {
            return Err(WriteError::new(429, "Мёрж уже идёт — дождитесь его итога"));
        }
        let now = millis();
        if s.last_merge_at != 0 && now - s.last_merge_at < MERGE_GAP_MS {
            return Err(WriteError::new(429, "Мёржи не чаще раза в 30 секунд — подождите"));
        }
        s.in_flight = true;
        Ok(MergeGuard { gate: self })
    }

    pub fn set_last(&self, at: i64) {
        if let Ok(mut s) = self.state.lock() {
            s.last_merge_at = at;
        }
    }
}

pub fn global_gate() -> &'static MergeGate {
    static GATE: OnceLock<MergeGate> = OnceLock::new();
    GATE.get_or_init(MergeGate::new)
}

fn trimmed(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn same_repo(a: &str, b: &str) -> bool {
    !a.is_empty() && !b.is_empty() && a.eq_ignore_ascii_case(b)
}

#[derive(Clone, Debug, Default)]
pub struct MergePlan {
    pub pr: Option<i64>,
    pub skip_ci: bool,
    pub deploys: bool,
    pub approved_sha: Option<String>,
    pub approved_base: Option<String>,
    pub repo: Option<String>,
    pub method: String,
    pub subject: Option<String>,
    pub problem: Option<String>,
}

impl MergePlan {
    pub fn to_value(&self) -> Value {
        json!({
            "pr": self.pr,
            "skipCi": self.skip_ci,
            "deploys": self.deploys,
            "approvedSha": self.approved_sha,
            "approvedBase": self.approved_base,
            "repo": self.repo,
            "method": self.method,
            "subject": self.subject,
            "problem": self.problem,
        })
    }
}

const FULL_SHA: &str = r"^[0-9a-f]{40}$";
const BRANCH_NAME: &str = r"^[A-Za-z0-9._/-]{1,200}$";
const SUBJECT: &str = r"^[^\r\n]{1,300}$";
const SKIP_MARKER: &str = r"(?i)\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]";
const SKIP_ANY: &str = r"(?i)\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]|skip-checks:\s*true";
const SKIP_MARKERS: &str = r"(?i) ?\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]";
const SKIP_TRAILER: &str = r"(?im)^[ \t]*skip-checks:[ \t]*true[ \t]*$";

/// До неподвижной точки: из «[sk[skip ci]ip ci]» один проход оставил бы «[skip ci]».
pub fn unskip(s: &str) -> String {
    let markers = re(SKIP_MARKERS);
    let trailer = re(SKIP_TRAILER);
    let mut cur = s.to_string();
    loop {
        let next = trailer.replace_all(&markers.replace_all(&cur, ""), "").to_string();
        if next == cur {
            return cur;
        }
        cur = next;
    }
}

fn manual_command(item_data: &Value, plan: &MergePlan, sha: Option<&str>) -> String {
    if let (Some(repo), Some(pr)) = (plan.repo.as_deref(), plan.pr) {
        return gh_merge_command(
            pr,
            repo,
            sha.or(plan.approved_sha.as_deref()),
            Some(plan.method.as_str()),
            plan.subject.as_deref(),
            None,
        );
    }
    let merge_re = re(r"\bgh\s+pr\s+merge\b|\bgh\s+merge\b");
    for key in ["cmd", "cmd2"] {
        if let Some(raw) = item_data.get(key).and_then(Value::as_str) {
            if merge_re.is_match(raw) {
                return re(r"\s*\n\s*").replace_all(raw, " ").trim().to_string();
            }
        }
    }
    String::new()
}

fn hint(cmd: &str) -> String {
    if cmd.is_empty() {
        String::new()
    } else {
        format!(" — выполните: {cmd}")
    }
}

/// Номер PR и последствия мёржа — из полей пункта или (для пунктов из артефакта) из его команды и меток.
pub fn merge_plan(item: &Value) -> MergePlan {
    let cmd = item.get("cmd").and_then(Value::as_str).unwrap_or("");
    let flags = merge_flags(cmd);
    let item_pr = item.get("pr").and_then(Value::as_i64);
    let pr = item_pr.or(flags.pr);
    let approved_sha = item
        .get("sha")
        .and_then(Value::as_str)
        .filter(|s| re(FULL_SHA).is_match(s))
        .map(String::from);
    let approved_base = item
        .get("base")
        .and_then(Value::as_str)
        .filter(|s| re(BRANCH_NAME).is_match(s))
        .map(String::from);
    let item_repo = trimmed(item, "repo");
    let cmd2 = item.get("cmd2").and_then(Value::as_str).unwrap_or("");
    let parsed2 = merge_flags(cmd2);
    let flags2 = if parsed2.pr.is_none() || parsed2.pr == pr { parsed2 } else { merge_flags("") };
    let loose: Vec<FoundRepos> = vec![loose_repos(cmd, pr), loose_repos(cmd2, pr)];
    let mut elsewhere: Vec<String> = Vec::new();
    let flags_repo_lower = flags.repo.as_ref().map(|r| r.to_lowercase());
    let mut candidates: Vec<String> = Vec::new();
    if let Some(r) = &flags2.repo {
        candidates.push(r.clone());
    }
    for l in &loose {
        candidates.extend(l.repos.iter().cloned());
    }
    for r in candidates {
        if r.is_empty() {
            continue;
        }
        if let Some(fr) = &flags_repo_lower {
            if r.to_lowercase() == *fr {
                continue;
            }
        }
        let low = r.to_lowercase();
        if !elsewhere.iter().any(|e| e.to_lowercase() == low) {
            elsewhere.push(r);
        }
    }
    let named = item_repo.clone().or_else(|| flags.repo.clone());
    let mut unclear: Vec<String> = Vec::new();
    if named.is_none() {
        for l in &loose {
            unclear.extend(l.problems.iter().cloned());
        }
        if !flags2.segment.is_empty() {
            if let Some(p) = &flags2.problems.repo {
                unclear.push(p.clone());
            }
        }
    }
    let stray: Vec<String> = elsewhere
        .iter()
        .filter(|r| match &named {
            Some(n) => r.to_lowercase() != n.to_lowercase(),
            None => true,
        })
        .cloned()
        .collect();
    let repo = named.clone().or_else(|| if elsewhere.len() == 1 { Some(elsewhere[0].clone()) } else { None });
    let mut problems: Vec<String> = Vec::new();
    let p1 = match (&item_repo, &flags.repo) {
        (Some(ir), Some(fr)) if ir.to_lowercase() != fr.to_lowercase() => Some(format!(
            "поле repo ({ir}) и команда ({fr}) называют разные репозитории"
        )),
        (Some(_), _) => None,
        (None, _) => flags.problems.repo.clone(),
    };
    if let Some(p) = p1 {
        problems.push(p);
    }
    if let (Some(n), true) = (&named, !stray.is_empty()) {
        problems.push(format!(
            "репозиторий PR — {n}, а вне команды мёржа (cmd2, -R, GH_REPO) назван {}",
            stray.join(", ")
        ));
    }
    if named.is_none() && elsewhere.len() > 1 {
        problems.push(format!(
            "вне команды мёржа названы разные репозитории: {}",
            elsewhere.join(", ")
        ));
    }
    for p in unclear {
        if !p.is_empty() {
            problems.push(format!("вне команды мёржа: {p}"));
        }
    }
    if item.get("mergeMethod").is_none() {
        if let Some(p) = &flags.problems.method {
            problems.push(p.clone());
        }
    }
    if trimmed(item, "subject").is_some() {
        // поле пункта главнее команды
    } else if let Some(p) = &flags.problems.subject {
        problems.push(p.clone());
    }
    if let Some(p) = &flags.problems.other {
        problems.push(p.clone());
    }
    if let (Some(ip), Some(fp)) = (item_pr, flags.pr) {
        if ip != fp {
            problems.push(format!("поле pr (#{ip}) и команда (#{fp}) называют разные PR"));
        }
    }
    let method = if item.get("mergeMethod").and_then(Value::as_str) == Some("squash")
        || (item.get("mergeMethod").is_none() && flags.method.as_deref() == Some("squash"))
    {
        "squash".to_string()
    } else {
        "merge".to_string()
    };
    let subject_raw = trimmed(item, "subject").or_else(|| flags.subject.clone());
    let subject = subject_raw
        .as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| re(SUBJECT).is_match(s));
    if subject_raw.is_some() && subject.is_none() {
        let what = if trimmed(item, "subject").is_some() { "поле subject" } else { "флаг --subject" };
        problems.push(format!(
            "заголовок коммита ({what}) — нужна одна строка до 300 символов"
        ));
    }
    let skip_ci = item.get("deploy").and_then(Value::as_str) == Some("skip")
        || re(SKIP_ANY).is_match(&flags.segment)
        || subject.as_deref().map(|s| re(SKIP_MARKER).is_match(s)).unwrap_or(false);
    let says_no_deploy = item
        .get("chips")
        .and_then(Value::as_array)
        .map(|chips| {
            chips.iter().any(|c| {
                c.as_array()
                    .and_then(|arr| arr.first())
                    .and_then(Value::as_str)
                    .map(|s| re(r"(?i)без деплоя").is_match(s))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false);
    let deploys = match item.get("deploy") {
        Some(d) if truthy(d) => d.as_str() == Some("deploy"),
        _ => !skip_ci && !says_no_deploy,
    };
    MergePlan {
        pr,
        skip_ci,
        deploys,
        approved_sha,
        approved_base,
        repo,
        method,
        subject,
        problem: if problems.is_empty() { None } else { Some(problems.join("; ")) },
    }
}

/// Тело PUT /pulls/N/merge. Заголовок и текст коммита — всегда явно.
#[allow(clippy::too_many_arguments)]
pub fn merge_request_body(
    pr: i64,
    title: &str,
    head_ref: &str,
    skip_ci: bool,
    method: &str,
    subject: Option<&str>,
    repo: &str,
    sha: &str,
    commits: Option<&[String]>,
) -> Value {
    let squash = method == "squash";
    let default_title = match subject {
        Some(s) => s.to_string(),
        None => {
            if squash {
                format!("{title} (#{pr})")
            } else {
                format!(
                    "Merge pull request #{pr} from {}/{}",
                    repo.split('/').next().unwrap_or(""),
                    head_ref
                )
            }
        }
    };
    let commit_title = if skip_ci {
        if re(SKIP_MARKER).is_match(&default_title) {
            default_title
        } else {
            format!("{default_title} [skip ci]")
        }
    } else {
        unskip(&default_title).trim().to_string()
    };
    let message = match commits {
        Some(list) if squash && !list.is_empty() => list
            .iter()
            .map(|m| format!("* {}", m.trim()))
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => title.to_string(),
    };
    json!({
        "sha": sha,
        "merge_method": method,
        "commit_title": commit_title,
        "commit_message": unskip(&message),
    })
}

fn approval_of(plan: &MergePlan, head_sha: &str, base_ref: &str) -> &'static str {
    match (&plan.approved_sha, &plan.approved_base) {
        (Some(sha), Some(base)) => {
            if sha != head_sha {
                "mismatch"
            } else if base != base_ref {
                "base"
            } else {
                "ok"
            }
        }
        _ => "missing",
    }
}

fn call(
    t: &dyn Transport,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&Value>,
) -> Result<GithubResponse, WriteError> {
    let res = t.call(method, path, token, body);
    if res.status == 401 || res.status == 403 {
        return Err(WriteError::new(
            503,
            format!("GitHub отказал ({}): проверьте токен для мёржей и его права", res.status),
        ));
    }
    Ok(res)
}

pub fn deploy_running(
    t: &dyn Transport,
    repo: &str,
    workflow: &str,
    token: &str,
) -> Result<bool, WriteError> {
    let path = format!("/repos/{repo}/actions/workflows/{workflow}/runs?branch=main&per_page=5");
    let res = call(t, "GET", &path, token, None)?;
    if res.status != 200 {
        return Ok(false);
    }
    let v: Value = serde_json::from_str(&res.text)
        .map_err(|_| WriteError::new(503, "GitHub вернул неожиданный ответ"))?;
    let runs = v
        .get("workflow_runs")
        .and_then(Value::as_array)
        .ok_or_else(|| WriteError::new(503, "GitHub вернул неожиданный ответ"))?;
    Ok(runs
        .iter()
        .any(|r| r.get("status").and_then(Value::as_str) != Some("completed")))
}

struct PrData {
    title: String,
    state: String,
    merged: bool,
    mergeable: Option<bool>,
    mergeable_state: String,
    html_url: String,
    head_sha: String,
    head_ref: String,
    base_ref: String,
}

fn parse_pr(text: &str) -> Result<PrData, WriteError> {
    let bad = || WriteError::new(503, "GitHub вернул неожиданный ответ");
    let v: Value = serde_json::from_str(text).map_err(|_| bad())?;
    let title = v.get("title").and_then(Value::as_str).ok_or_else(bad)?.to_string();
    let state = v.get("state").and_then(Value::as_str).ok_or_else(bad)?.to_string();
    let merged = v.get("merged").and_then(Value::as_bool).unwrap_or(false);
    let mergeable = v.get("mergeable").and_then(Value::as_bool);
    let mergeable_state = v
        .get("mergeable_state")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let html_url = v.get("html_url").and_then(Value::as_str).ok_or_else(bad)?.to_string();
    let head_sha = v
        .get("head")
        .and_then(|h| h.get("sha"))
        .and_then(Value::as_str)
        .ok_or_else(bad)?
        .to_string();
    let head_ref = v
        .get("head")
        .and_then(|h| h.get("ref"))
        .and_then(Value::as_str)
        .ok_or_else(bad)?
        .to_string();
    let base_ref = v
        .get("base")
        .and_then(|b| b.get("ref"))
        .and_then(Value::as_str)
        .ok_or_else(bad)?
        .to_string();
    Ok(PrData {
        title,
        state,
        merged,
        mergeable,
        mergeable_state,
        html_url,
        head_sha,
        head_ref,
        base_ref,
    })
}

/// Всё для экрана подтверждения: что вливаем, какой SHA, будет ли деплой и не идёт ли он сейчас.
pub fn merge_info(
    store: &Store,
    t: &dyn Transport,
    item_id: &str,
    shown_version: Option<i64>,
) -> Result<Value, WriteError> {
    let mut conn = store.connect_ro()?;
    let row = conn.doc("items", item_id)?;
    let Some(row) = row else {
        return Err(WriteError::new(404, "Нет такого пункта мёржа"));
    };
    let data: Value = serde_json::from_str(&row.data_json).unwrap_or_else(|_| json!({}));
    if data.get("kind").and_then(Value::as_str) != Some("merge") {
        return Err(WriteError::new(404, "Нет такого пункта мёржа"));
    }
    if let Some(v) = shown_version {
        if row.version != v {
            return Err(WriteError::new(
                409,
                "Пункт изменился после показа (способ, заголовок или деплой могли стать другими) — откройте мёрж заново",
            ));
        }
    }
    if row.product != DEFAULT_PRODUCT {
        return Err(WriteError::new(
            409,
            format!("Мёрж из очереди для продукта «{}» ещё не подключён", row.product),
        ));
    }
    let plan = merge_plan(&data);
    let Some(pr) = plan.pr else {
        return Err(WriteError::new(
            422,
            "В пункте нет номера PR (поле pr или команда gh pr merge N)",
        ));
    };
    if let Some(problem) = &plan.problem {
        let hint = hint(&manual_command(&data, &plan, None));
        return Err(WriteError::new(409, format!("PR #{pr}: {problem}{hint}")));
    }
    let settings = GithubSettings::load(store)?;
    let target = if plan.repo.as_deref().map(|r| same_repo(r, &settings.repo)).unwrap_or(false) {
        settings.repo.clone()
    } else {
        plan.repo.clone().unwrap_or_else(|| settings.repo.clone())
    };
    let path = format!("/repos/{target}/pulls/{pr}");
    let res = call(t, "GET", &path, &settings.token, None)?;
    if res.status == 404 {
        let mut plan2 = plan.clone();
        plan2.repo = Some(target.clone());
        let hint = hint(&manual_command(&data, &plan2, None));
        return Err(WriteError::new(
            404,
            format!("PR #{pr} не найден в {target} (токен мёржа без доступа?){hint}"),
        ));
    }
    if res.status != 200 {
        return Err(WriteError::new(503, format!("GitHub: HTTP {}", res.status)));
    }
    let prd = parse_pr(&res.text)?;
    let deploy = if same_repo(&target, &settings.repo) {
        deploy_running(t, &settings.repo, &settings.workflow, &settings.token)?
    } else {
        false
    };
    let approval = approval_of(&plan, &prd.head_sha, &prd.base_ref);
    let mut out = plan.to_value();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("repo".into(), json!(target));
        obj.insert("itemId".into(), json!(item_id));
        obj.insert("version".into(), json!(row.version));
        obj.insert("title".into(), json!(prd.title));
        obj.insert("url".into(), json!(prd.html_url));
        obj.insert("headSha".into(), json!(prd.head_sha));
        obj.insert("headRef".into(), json!(prd.head_ref));
        obj.insert("baseRef".into(), json!(prd.base_ref));
        obj.insert(
            "state".into(),
            json!(if prd.merged { "merged" } else { prd.state.as_str() }),
        );
        obj.insert("mergeable".into(), json!(prd.mergeable));
        obj.insert("mergeableState".into(), json!(prd.mergeable_state));
        obj.insert("deployRunning".into(), json!(deploy));
        obj.insert("approval".into(), json!(approval));
    }
    Ok(out)
}

fn pr_commits(
    t: &dyn Transport,
    repo: &str,
    pr: i64,
    token: &str,
) -> Result<Option<Vec<String>>, WriteError> {
    let path = format!("/repos/{repo}/pulls/{pr}/commits?per_page=100");
    let res = call(t, "GET", &path, token, None)?;
    if res.status != 200 {
        return Ok(None);
    }
    let Ok(v) = serde_json::from_str::<Value>(&res.text) else {
        return Ok(None);
    };
    let Some(arr) = v.as_array() else {
        return Ok(None);
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(msg) = item
            .get("commit")
            .and_then(|c| c.get("message"))
            .and_then(Value::as_str)
        else {
            return Ok(None);
        };
        out.push(msg.to_string());
    }
    Ok(Some(out))
}

pub fn merge_item(
    store: &Store,
    t: &dyn Transport,
    gate: &MergeGate,
    actor: &Actor,
    item_id: &str,
    sha: &str,
    version: Option<i64>,
) -> Result<Value, WriteError> {
    if !actor.is_owner() {
        return Err(WriteError::new(403, "Вливает только владелец"));
    }
    if !re(FULL_SHA).is_match(sha) {
        return Err(WriteError::new(
            422,
            "Нужен полный SHA, показанный на экране подтверждения",
        ));
    }
    let Some(version) = version else {
        return Err(WriteError::new(
            422,
            "Нужна версия пункта с экрана подтверждения — откройте мёрж заново (на странице — после обновления; в Telegram — после обновления бота очереди)",
        ));
    };
    let _guard = gate.begin()?;
    merge_checked(store, t, gate, actor, item_id, sha, version)
}

fn merge_checked(
    store: &Store,
    t: &dyn Transport,
    gate: &MergeGate,
    actor: &Actor,
    item_id: &str,
    sha: &str,
    version: i64,
) -> Result<Value, WriteError> {
    let info = merge_info(store, t, item_id, Some(version))?;
    let pr = info.get("pr").and_then(Value::as_i64).unwrap_or(0);
    let state = info.get("state").and_then(Value::as_str).unwrap_or("");
    if state != "open" {
        return Err(WriteError::new(
            409,
            if state == "merged" {
                format!("PR #{pr} уже влит")
            } else {
                format!("PR #{pr} закрыт")
            },
        ));
    }
    let approval = info.get("approval").and_then(Value::as_str).unwrap_or("missing");
    let head_sha = info.get("headSha").and_then(Value::as_str).unwrap_or("").to_string();
    let base_ref = info.get("baseRef").and_then(Value::as_str).unwrap_or("").to_string();
    let approved_sha = info.get("approvedSha").and_then(Value::as_str).map(String::from);
    let approved_base = info.get("approvedBase").and_then(Value::as_str).map(String::from);
    match approval {
        "missing" => {
            return Err(WriteError::new(
                409,
                format!(
                    "В пункте нет вердикта «Контроля» по PR #{pr} (поля sha и base) — вливать нельзя до вердикта"
                ),
            ))
        }
        "mismatch" => {
            return Err(WriteError::new(
                409,
                format!(
                    "Голова PR #{pr} — {}, а «Контроль» одобрил {}: после вердикта ветку меняли — нужен новый вердикт",
                    head_sha.chars().take(7).collect::<String>(),
                    approved_sha
                        .as_deref()
                        .unwrap_or("")
                        .chars()
                        .take(7)
                        .collect::<String>()
                ),
            ))
        }
        "base" => {
            return Err(WriteError::new(
                409,
                format!(
                    "«Контроль» одобрил PR #{pr} для базы «{}», а сейчас база «{base_ref}» — нужен новый вердикт",
                    approved_base.as_deref().unwrap_or("")
                ),
            ))
        }
        _ => {}
    }
    if head_sha != sha {
        return Err(WriteError::new(
            409,
            format!(
                "В ветку допушили после показа (было {}, сейчас {}) — откройте пункт заново",
                sha.chars().take(7).collect::<String>(),
                head_sha.chars().take(7).collect::<String>()
            ),
        ));
    }
    if info.get("mergeable").and_then(Value::as_bool) == Some(false) {
        let ms = info.get("mergeableState").and_then(Value::as_str).unwrap_or("");
        return Err(WriteError::new(
            409,
            format!(
                "GitHub не даёт влить: {}",
                if ms.is_empty() { "конфликт" } else { ms }
            ),
        ));
    }
    let settings = GithubSettings::load(store)?;
    let console_repo = settings.repo.clone();
    let token = settings.token.clone();
    let repo = info.get("repo").and_then(Value::as_str).unwrap_or("").to_string();
    let method = info.get("method").and_then(Value::as_str).unwrap_or("merge").to_string();
    let subject = info.get("subject").and_then(Value::as_str).map(String::from);
    let skip_ci = info.get("skipCi").and_then(Value::as_bool).unwrap_or(false);
    let deploys = info.get("deploys").and_then(Value::as_bool).unwrap_or(false);
    let deploy_run = info.get("deployRunning").and_then(Value::as_bool).unwrap_or(false);
    let deploy_main = same_repo(&repo, &console_repo) && base_ref == "main";
    if deploys && !skip_ci && deploy_run && deploy_main {
        return Err(WriteError::new(
            409,
            "Сейчас идёт деплой — дождитесь его окончания, затем вливайте",
        ));
    }
    let target = if same_repo(&repo, &console_repo) { console_repo.clone() } else { repo.clone() };
    // До чтения коммитов: интервал считается от попытки мёржа; отказ до PUT его снимает.
    gate.set_last(millis());
    let commits = if method == "squash" {
        match pr_commits(t, &target, pr, &token) {
            Ok(c) => c,
            Err(e) => {
                gate.set_last(0);
                return Err(e);
            }
        }
    } else {
        None
    };
    let title = info.get("title").and_then(Value::as_str).unwrap_or("");
    let head_ref = info.get("headRef").and_then(Value::as_str).unwrap_or("");
    let body = merge_request_body(
        pr,
        title,
        head_ref,
        skip_ci,
        &method,
        subject.as_deref(),
        &target,
        sha,
        commits.as_deref(),
    );
    let path = format!("/repos/{target}/pulls/{pr}/merge");
    let res = call(t, "PUT", &path, &token, Some(&body))?;
    if res.status != 200 {
        gate.set_last(0);
        let msg = serde_json::from_str::<Value>(&res.text)
            .ok()
            .and_then(|v| v.get("message").and_then(Value::as_str).map(String::from))
            .unwrap_or_default();
        let cmd = gh_merge_command(
            pr,
            &target,
            Some(&head_sha),
            Some(&method),
            subject.as_deref(),
            None,
        );
        return Err(WriteError::new(
            409,
            format!(
                "GitHub не влил PR #{pr}: {} — выполните: {cmd}",
                if msg.is_empty() { format!("HTTP {}", res.status) } else { msg }
            ),
        ));
    }
    let merged_sha = serde_json::from_str::<Value>(&res.text)
        .ok()
        .and_then(|v| v.get("sha").and_then(Value::as_str).map(String::from));
    let consequence = if skip_ci {
        "без деплоя ([skip ci])".to_string()
    } else if deploys && deploy_main {
        "запущен деплой прода".to_string()
    } else if same_repo(&target, &console_repo) {
        "деплой не ожидается".to_string()
    } else {
        "деплой консоли не ожидается".to_string()
    };
    let message = format!(
        "Влит PR #{pr} ({}, {method}), {consequence}",
        sha.chars().take(7).collect::<String>()
    );

    // Заметка в checks поверх сохранённой.
    let mut conn = store.connect_ro()?;
    let prev_note = conn
        .doc("checks", item_id)?
        .and_then(|r| serde_json::from_str::<Value>(&r.data_json).ok())
        .and_then(|v| v.get("note").and_then(Value::as_str).map(String::from))
        .unwrap_or_default();
    let note_full = if prev_note.trim().is_empty() {
        message.clone()
    } else {
        format!("{prev_note}\n{message}")
    };
    let note_chars: Vec<char> = note_full.chars().collect();
    let note: String = if note_chars.len() > 20_000 {
        note_chars[note_chars.len() - 20_000..].iter().collect()
    } else {
        note_full
    };
    let now = millis();
    let owner_actor = Actor { name: actor.name.clone(), scopes: vec!["owner".into()], products: vec!["*".into()] };
    write_doc(
        store,
        &owner_actor,
        "checks",
        item_id,
        &json!({"done": true, "note": note, "at": iso(now)}),
        &WriteOptions { merge: true, ..Default::default() },
    )?;
    let mut wconn = store.connect()?;
    let product = wconn
        .doc("items", item_id)?
        .map(|r| r.product)
        .unwrap_or_else(|| DEFAULT_PRODUCT.to_string());
    let mut after = Map::new();
    after.insert("pr".into(), json!(pr));
    after.insert("sha".into(), json!(sha));
    if let Some(s) = &merged_sha {
        after.insert("mergeSha".into(), json!(s));
    }
    after.insert("skipCi".into(), json!(skip_ci));
    after.insert("method".into(), json!(method));
    after.insert("repo".into(), json!(target));
    let after_json = serde_json::to_string(&Value::Object(after)).unwrap_or_default();
    wconn.begin()?;
    wconn.insert_event(
        now,
        &actor.name,
        "items",
        item_id,
        "merge",
        None,
        Some(&after_json),
        Some(&product),
    )?;
    wconn.commit()?;
    Ok(json!({"sha": merged_sha.unwrap_or_default(), "message": message}))
}

/// Перезапуск деплоя: workflow_dispatch на main.
pub fn redeploy(store: &Store, t: &dyn Transport, actor: &Actor) -> Result<String, WriteError> {
    if !actor.is_owner() {
        return Err(WriteError::new(403, "Деплой запускает только владелец"));
    }
    let settings = GithubSettings::load(store)?;
    if deploy_running(t, &settings.repo, &settings.workflow, &settings.token)? {
        return Err(WriteError::new(409, "Деплой уже идёт"));
    }
    let path = format!(
        "/repos/{}/actions/workflows/{}/dispatches",
        settings.repo, settings.workflow
    );
    let res = call(t, "POST", &path, &settings.token, Some(&json!({"ref": "main"})))?;
    if res.status != 204 {
        return Err(WriteError::new(
            409,
            format!("GitHub не запустил деплой: HTTP {}", res.status),
        ));
    }
    let mut conn = store.connect()?;
    conn.begin()?;
    conn.insert_event(millis(), &actor.name, "deploy", "main", "redeploy", None, None, None)?;
    conn.commit()?;
    Ok("Деплой main запущен".into())
}

/// Чтение GraphQL репозитория консоли токеном мёржей.
pub fn github_graphql(
    t: &dyn Transport,
    settings: &GithubSettings,
    query: &str,
    variables: &Value,
) -> Result<(String, Value), WriteError> {
    let mut split = settings.repo.splitn(2, '/');
    let owner = split.next().unwrap_or("");
    let name = split.next().unwrap_or("");
    let mut vars = variables.as_object().cloned().unwrap_or_default();
    vars.insert("owner".into(), json!(owner));
    vars.insert("name".into(), json!(name));
    let body = json!({"query": query, "variables": Value::Object(vars)});
    let res = call(t, "POST", "/graphql", &settings.token, Some(&body))?;
    if res.status != 200 {
        return Err(WriteError::new(503, format!("GitHub GraphQL ответил {}", res.status)));
    }
    let j: Value = serde_json::from_str(&res.text).unwrap_or(Value::Null);
    if let Some(errors) = j.get("errors").and_then(Value::as_array) {
        if !errors.is_empty() {
            let msg = errors
                .first()
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("ошибка");
            let short: String = msg.chars().take(200).collect();
            return Err(WriteError::new(503, format!("GitHub GraphQL: {short}")));
        }
    }
    Ok((settings.repo.clone(), j.get("data").cloned().unwrap_or(Value::Null)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn plan(item: Value) -> MergePlan {
        merge_plan(&item)
    }

    fn plan_of(cmd: &str, extra: Value) -> MergePlan {
        let mut item = json!({"kind": "merge", "cmd": cmd});
        if let (Some(dst), Some(src)) = (item.as_object_mut(), extra.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        merge_plan(&item)
    }

    #[test]
    fn merge_plan_fields_and_skip_ci() {
        let sha = "a".repeat(40);
        let p = plan(json!({"kind": "merge", "pr": 162, "sha": sha, "base": "main"}));
        assert_eq!(p.pr, Some(162));
        assert_eq!(p.approved_sha.as_deref(), Some(sha.as_str()));
        assert_eq!(p.approved_base.as_deref(), Some("main"));
        assert!(!p.skip_ci);
        assert!(p.deploys);
        assert_eq!(p.method, "merge");
        assert_eq!(p.problem, None);

        let p = plan(json!({"kind": "merge", "cmd": "gh pr merge 162 --merge --subject \"Merge pull request #162 from agolubenk/docs/close-p0 [skip ci]\""}));
        assert_eq!(p.pr, Some(162));
        assert_eq!(p.method, "merge");
        assert!(p.skip_ci);
        assert!(!p.deploys);

        // Короткий sha и кривая база — не вердикт.
        assert_eq!(plan(json!({"kind": "merge", "pr": 162, "sha": "aaaaaaa"})).approved_sha, None);
        assert_eq!(plan(json!({"kind": "merge", "pr": 162, "base": "main; rm -rf"})).approved_base, None);

        // Все метки пропуска CI.
        for m in ["[skip ci]", "[ci skip]", "[no ci]", "[skip actions]", "[actions skip]"] {
            let p = plan_of(&format!("gh pr merge 5 --squash --subject \"docs: x {m}\""), json!({}));
            assert!(p.skip_ci, "{m}");
            assert!(!p.deploys, "{m}");
            let p = plan(json!({"kind": "merge", "pr": 5, "subject": format!("docs: y {m}")}));
            assert!(p.skip_ci, "{m}");
            assert!(!p.deploys, "{m}");
        }
        let p = plan_of("gh pr merge 5 --squash && git commit -m \"x [skip ci]\"", json!({}));
        assert!(!p.skip_ci);
        assert!(p.deploys);
        let p = plan_of("gh pr merge 5 --squash --body \"x\\n\\n\\nskip-checks: true\"", json!({}));
        assert!(p.skip_ci);
        assert!(!p.deploys);
    }

    #[test]
    fn merge_plan_problems_and_repo_resolution() {
        let p = plan_of("cd ~/Desktop/Development/tAIBE && gh pr merge 41", json!({}));
        assert_eq!(p.pr, Some(41));
        assert_eq!(p.repo, None);
        assert!(p.problem.as_deref().unwrap().contains("(cd)"));
        let p = plan_of("cd ~/x && gh pr merge 41", json!({"repo": "agolubenk/HR_Helper-v2"}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/HR_Helper-v2"));
        assert_eq!(p.problem, None);

        let p = plan_of("GH_REPO=agolubenk/tAIBE gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr merge https://github.com/agolubenk/tAIBE/pull/41 --squash", json!({}));
        assert_eq!(p.pr, Some(41));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        assert_eq!(p.method, "squash");

        let p = plan_of("gh pr merge 41 -Ragolubenk/tAIBE", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        let p = plan_of("gh pr merge 41 -R=agolubenk/tAIBE", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        let p = plan_of("gh pr merge 41 -R github.com/agolubenk/HR_Helper-v2", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/HR_Helper-v2"));
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr merge 41 -r", json!({"mergeMethod": "merge"}));
        assert_eq!(p.method, "merge");
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr merge 41 -R agolubenk/tAIBE", json!({"repo": "agolubenk/HR_Helper-v2"}));
        assert!(p.problem.as_deref().unwrap().contains("разные репозитории"));
        let p = plan_of("GH_REPO=a/b gh pr merge 41 -R c/d", json!({}));
        assert!(p.problem.as_deref().unwrap().contains("разные репозитории"));

        let p = plan_of("gh pr merge 41 -b \"see -R other/repo\" --squash", json!({}));
        assert_eq!(p.repo, None);
        assert_eq!(p.method, "squash");
        assert_eq!(p.problem, None);

        // Поле пункта главнее команды.
        let p = plan(json!({"kind": "merge", "mergeMethod": "merge", "subject": "x", "cmd": "gh pr merge 5 --squash --subject \"y\""}));
        assert_eq!(p.method, "merge");
        assert_eq!(p.subject.as_deref(), Some("x"));

        // Поле repo снимает неясность из cd.
        let p = plan_of("gh pr merge feat/x", json!({"pr": 41}));
        assert!(p.problem.as_deref().unwrap().contains("не разбирает"));
        let p = plan_of("gh pr merge feat/x", json!({"pr": 41, "repo": "agolubenk/HR_Helper-v2"}));
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr merge 41 42", json!({}));
        assert!(p.problem.as_deref().unwrap().contains("больше одного аргумента"));

        let p = plan_of("gh pr merge 42", json!({"pr": 41}));
        assert!(p.problem.as_deref().unwrap().contains("разные PR"));

        let p = plan_of("gh api -X PUT repos/agolubenk/tAIBE/pulls/41/merge", json!({"pr": 41}));
        assert!(p.problem.as_deref().unwrap().contains("не разобрала"));

        let p = plan_of("gh pr merge 480 --squash && gh pr merge 481 --squash", json!({"pr": 480, "repo": "agolubenk/HR_Helper-v2", "mergeMethod": "squash"}));
        assert!(p.problem.as_deref().unwrap().contains("2 мёржа"));
    }

    #[test]
    fn merge_plan_loose_repos_in_cmd2_and_line() {
        let p = plan_of("gh pr merge 41 --squash", json!({"cmd2": "gh pr merge 41 -R agolubenk/tAIBE --squash"}));
        assert_eq!(p.pr, Some(41));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr merge 41", json!({"cmd2": "gh pr merge https://github.com/agolubenk/tAIBE/pull/41"}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));

        let p = plan_of("gh pr checks 41 -R agolubenk/tAIBE && gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr view 41 --repo=agolubenk/tAIBE; gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));

        let p = plan_of("export GH_REPO=\"agolubenk/tAIBE\"; gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));

        let p = plan_of("gh pr checks 41 -R agolubenk/tAIBE;gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));

        let p = plan_of("gh pr merge 41 -R agolubenk/tAIBE", json!({"cmd2": "gh pr merge 41 -R AGOLUBENK/taibe"}));
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr merge 41 -R agolubenk/tAIBE", json!({"repo": "agolubenk/HR_Helper-v2"}));
        assert!(!p.problem.as_deref().unwrap_or("").contains("вне команды мёржа"));

        let p = plan_of("gh pr merge 41", json!({"repo": "agolubenk/HR_Helper-v2", "cmd2": "gh pr merge 41 -R agolubenk/tAIBE"}));
        assert!(p.problem.as_deref().unwrap().contains("вне команды мёржа"));
        let p = plan_of("gh pr merge 41 -R agolubenk/HR_Helper-v2", json!({"cmd2": "GH_REPO=agolubenk/tAIBE gh pr merge 41"}));
        assert!(p.problem.as_deref().unwrap().contains("назван agolubenk/tAIBE"));

        let p = plan_of("gh pr view 41 -R a/b && gh pr merge 41", json!({"cmd2": "gh pr merge 41 -R c/d"}));
        assert_eq!(p.repo, None);
        let problem = p.problem.unwrap();
        assert!(problem.contains("вне команды мёржа названы разные репозитории"));
        assert!(problem.contains("a/b"));
        assert!(problem.contains("c/d"));

        let p = plan_of("gh pr merge 41 --squash", json!({"cmd2": "gh pr merge 41 --subject \"see -R other/repo\" --squash"}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);

        let p = plan_of("cp -R src/x dst/ && gh pr merge 41", json!({}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr checks 41 -R && gh pr merge 41", json!({}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr merge 41 --squash --body \"GH_REPO=evil/x\"", json!({}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);
        let p = plan_of("echo GH_REPO=x/y; gh pr merge 41", json!({}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);
        let p = plan_of("echo GH_REPO=x/y && gh pr merge 41 -R agolubenk/tAIBE", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        let p = plan_of("env GH_REPO=agolubenk/tAIBE gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        let p = plan_of("cd ~/x && GH_REPO='agolubenk/tAIBE' gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
    }

    #[test]
    fn merge_plan_next_step_is_not_a_variant() {
        let p = plan_of("gh pr merge 41 --squash", json!({"cmd2": "gh workflow run deploy.yml -R agolubenk/tAIBE"}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr merge 41 --squash", json!({"cmd2": "gh pr view 42 -R agolubenk/tAIBE"}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);
        let p = plan_of("GH_REPO=agolubenk/tAIBE gh workflow run d.yml && gh pr merge 41", json!({}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr list -R agolubenk/tAIBE && gh pr merge 41", json!({}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr view https://github.com/agolubenk/tAIBE/pull/41 && gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        let p = plan_of("gh pr view https://github.com/agolubenk/tAIBE/pull/42 && gh pr merge 41", json!({}));
        assert_eq!(p.repo, None);
        let p = plan_of("gh pr checks 41 -wR agolubenk/tAIBE && gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        let p = plan_of("/usr/local/bin/gh pr checks 41 -R agolubenk/tAIBE && gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        let p = plan_of("git push origin gh-pages -R a/b && gh pr merge 41", json!({}));
        assert_eq!(p.repo, None);
        let p = plan_of("echo \"gh pr view 41 -R a/b\" && gh pr merge 41", json!({}));
        assert_eq!(p.repo, None);

        let p = plan_of("gh pr checks 41 -R \"$REPO\" && gh pr merge 41", json!({}));
        assert_eq!(p.repo, None);
        assert!(p.problem.as_deref().unwrap().contains("подстановка"));
        let p = plan_of("gh pr checks 41 -R \"$REPO\" && gh pr merge 41", json!({"repo": "agolubenk/HR_Helper-v2"}));
        assert_eq!(p.problem, None);
        let p = plan_of("GH_REPO=$REPO gh pr merge 41", json!({}));
        assert!(p.problem.as_deref().unwrap().contains("подстановка"));
        let p = plan_of("export GH_REPO=$R; gh pr merge 41", json!({}));
        assert!(p.problem.as_deref().unwrap().contains("подстановка"));
        let p = plan_of("gh pr checks 41 -R ghe.io/o/r && gh pr merge 41", json!({}));
        assert_eq!(p.repo.as_deref(), Some("ghe.io/o/r"));

        let p = plan_of("gh pr merge 41", json!({"cmd2": "gh pr merge 41 -R a/b https://github.com/c/d/pull/41"}));
        assert_eq!(p.repo, None);
        let problem = p.problem.unwrap();
        assert!(problem.contains("вне команды мёржа названы разные репозитории"));
        assert!(problem.contains("a/b") && problem.contains("c/d"));

        let p = plan_of("gh pr merge 41", json!({"cmd2": "cd ~/x && gh pr merge 41"}));
        assert!(p.problem.as_deref().unwrap().contains("(cd)"));
        let p = plan_of("gh pr merge 41", json!({"cmd2": "cd ~/x && gh pr merge 41", "repo": "agolubenk/HR_Helper-v2"}));
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr merge 41 --squash", json!({"cmd2": "gh pr merge 42 -R agolubenk/tAIBE --squash"}));
        assert_eq!(p.repo, None);
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr merge 41", json!({"cmd2": "cd ~/x && gh pr merge 42"}));
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr merge 41", json!({"repo": "agolubenk/HR_Helper-v2", "cmd2": "gh pr merge 360 -R agolubenk/tAIBE"}));
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr merge 41", json!({"cmd2": "gh pr merge feat/x -R agolubenk/tAIBE"}));
        assert!(p.problem.as_deref().unwrap().contains("вне команды мёржа"));
    }

    #[test]
    fn merge_plan_shell_wrappers_and_continuation() {
        for cmd in [
            "GH_REPO=x/y \\\ngh pr merge 5",
            "GH_REPO=x/y command gh pr merge 5",
            "GH_REPO=x/y nohup gh pr merge 5",
            "GH_REPO=x/y sudo gh pr merge 5",
            "GH_REPO=x/y gh pr merge 5",
        ] {
            let p = plan_of(cmd, json!({}));
            assert_eq!(p.pr, Some(5), "{cmd}");
            assert_eq!(p.repo.as_deref(), Some("x/y"), "{cmd}");
            assert_eq!(p.problem, None, "{cmd}");
        }
        let p = plan_of("GH_REPO=x/y \\\n  gh pr merge 5 -R a/b", json!({}));
        assert!(p.problem.as_deref().unwrap().contains("разные репозитории"));
        for cmd in [
            "(gh pr checks 5 -R x/y) && gh pr merge 5",
            "( gh pr checks 5 -R x/y ) && gh pr merge 5",
            "{ gh pr checks 5 -R x/y; } && gh pr merge 5",
            "if gh pr checks 5 -R x/y; then gh pr merge 5; fi",
            "command gh pr view 5 -R x/y && gh pr merge 5",
            "time gh pr checks 5 -R x/y && gh pr merge 5",
            "! gh pr checks 5 -R x/y || gh pr merge 5",
            "gh pr checks 5 \\\n  -R x/y && gh pr merge 5",
        ] {
            let p = plan_of(cmd, json!({}));
            assert_eq!(p.repo.as_deref(), Some("x/y"), "{cmd}");
            assert_eq!(p.problem, None, "{cmd}");
        }
        let p = plan_of("command git push origin gh-pages -R a/b && gh pr merge 5", json!({}));
        assert_eq!(p.repo, None);
        let p = plan_of("gh pr merge 5 -RRedHat/x", json!({}));
        assert_eq!(p.repo.as_deref(), Some("RedHat/x"));
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr checks 5 -wRRedHat/x && gh pr merge 5", json!({}));
        assert_eq!(p.repo.as_deref(), Some("RedHat/x"));
    }

    #[test]
    fn merge_plan_redirects_and_subject_validation() {
        let sha = "a".repeat(40);
        let p = plan_of(
            &format!("gh pr merge 537 --squash --match-head-commit {sha} --subject \"fix(calendar): IS-221 (#537)\" 2>&1"),
            json!({}),
        );
        assert_eq!(p.pr, Some(537));
        assert_eq!(p.method, "squash");
        assert_eq!(p.subject.as_deref(), Some("fix(calendar): IS-221 (#537)"));
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr merge 5 --squash -t \"x\ny\"", json!({}));
        assert!(p.problem.as_deref().unwrap().contains("одна строка до 300"));
        let p = plan_of("gh pr merge 5 --squash", json!({"subject": "x"})).clone();
        assert_eq!(p.subject.as_deref(), Some("x"));

        let p = plan_of("gh pr merge 5 --squash -t \"ok\"", json!({}));
        assert_eq!(p.subject.as_deref(), Some("ok"));
        assert_eq!(p.problem, None);

        let p = plan_of("gh pr merge 5 --squash", json!({"subject": "a\nb"}));
        assert!(p.problem.as_deref().unwrap().contains("поле subject"));
    }

    #[test]
    fn merge_request_body_always_sets_title_and_message() {
        let sha = "a".repeat(40);
        let b = merge_request_body(7, "feat: x", "feat/x", false, "merge", None, "agolubenk/HR_Helper-v2", &sha, None);
        assert_eq!(b["sha"], sha);
        assert_eq!(b["merge_method"], "merge");
        assert_eq!(b["commit_title"], "Merge pull request #7 from agolubenk/feat/x");
        assert_eq!(b["commit_message"], "feat: x");

        let b = merge_request_body(7, "feat: x", "feat/x", false, "squash", Some("feat: x (#7)"), "agolubenk/HR_Helper-v2", &sha, None);
        assert_eq!(b["merge_method"], "squash");
        assert_eq!(b["commit_title"], "feat: x (#7)");
        assert_eq!(b["commit_message"], "feat: x");

        let commits = vec!["fix: a [skip ci]".to_string(), "docs: b\n\n[ci skip] [no ci] тело".to_string()];
        let b = merge_request_body(7, "feat: x [skip ci]", "feat/x", false, "squash", None, "agolubenk/HR_Helper-v2", &sha, Some(&commits));
        assert_eq!(b["commit_title"], "feat: x (#7)");
        assert_eq!(b["commit_message"], "* fix: a\n\n* docs: b\n\n тело");

        let b = merge_request_body(7, "feat: x [skip actions]", "feat/x", false, "merge", None, "agolubenk/HR_Helper-v2", &sha, None);
        assert_eq!(b["commit_title"], "Merge pull request #7 from agolubenk/feat/x");
        assert_eq!(b["commit_message"], "feat: x");

        let b = merge_request_body(7, "feat: x", "feat/x", true, "squash", None, "agolubenk/HR_Helper-v2", &sha, None);
        assert_eq!(b["commit_title"], "feat: x (#7) [skip ci]");
        let b = merge_request_body(7, "feat: x", "feat/x", true, "merge", None, "agolubenk/HR_Helper-v2", &sha, None);
        assert_eq!(b["commit_title"], "Merge pull request #7 from agolubenk/feat/x [skip ci]");
        let b = merge_request_body(7, "feat: x", "feat/x", true, "merge", Some("docs: y [SKIP CI]"), "agolubenk/HR_Helper-v2", &sha, None);
        assert_eq!(b["commit_title"], "docs: y [SKIP CI]");

        let b = merge_request_body(7, "feat: x", "feat/x", false, "squash", Some("x [sk[skip ci]ip ci]"), "agolubenk/HR_Helper-v2", &sha, Some(&["fix: a [ci [no ci] skip]".to_string()]));
        assert_eq!(b["commit_title"], "x");
        assert_eq!(b["commit_message"], "* fix: a");
        let b = merge_request_body(7, "feat: x [skip [skip ci] actions]", "feat/x", false, "merge", None, "agolubenk/HR_Helper-v2", &sha, None);
        assert_eq!(b["commit_message"], "feat: x");
        let b = merge_request_body(7, "feat: x", "feat/x", false, "squash", None, "agolubenk/HR_Helper-v2", &sha, Some(&["fix: a\n\n\nskip-checks: true".to_string(), "fix: b\n\nSkip-Checks:true".to_string()]));
        let msg = b["commit_message"].as_str().unwrap();
        assert!(!msg.to_lowercase().contains("skip-checks"));
    }

    struct MockTransport {
        calls: Mutex<Vec<String>>,
        last_put: Mutex<Option<(String, Value)>>,
        deploy_running: AtomicBool,
        pr_sha: Mutex<String>,
        pr_base: Mutex<String>,
        fail_put_status: Mutex<u16>,
    }

    impl MockTransport {
        fn new() -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                last_put: Mutex::new(None),
                deploy_running: AtomicBool::new(false),
                pr_sha: Mutex::new("a".repeat(40)),
                pr_base: Mutex::new("main".into()),
                fail_put_status: Mutex::new(0),
            }
        }
        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl Transport for MockTransport {
        fn call(&self, method: &str, path: &str, _token: &str, body: Option<&Value>) -> GithubResponse {
            self.calls.lock().unwrap().push(format!("{method} {path}"));
            let sha = self.pr_sha.lock().unwrap().clone();
            let base = self.pr_base.lock().unwrap().clone();
            if method == "GET" && path.ends_with("/pulls/162") {
                let base_ref = if path.starts_with("/repos/agolubenk/tAIBE/") { "board-agents" } else { base.as_str() };
                return GithubResponse {
                    status: 200,
                    text: json!({
                        "number": 162,
                        "title": "Запись о закрытии",
                        "state": "open",
                        "mergeable": true,
                        "html_url": "https://github.com/x/pull/162",
                        "head": {"sha": sha, "ref": "docs/close-p0"},
                        "base": {"ref": base_ref}
                    })
                    .to_string(),
                };
            }
            if method == "GET" && path.contains("/actions/workflows/") {
                let running = self.deploy_running.load(Ordering::SeqCst);
                return GithubResponse {
                    status: 200,
                    text: json!({"workflow_runs": [{"status": if running { "in_progress" } else { "completed" }}]}).to_string(),
                };
            }
            if method == "GET" && path.ends_with("/pulls/162/commits?per_page=100") {
                return GithubResponse {
                    status: 200,
                    text: json!([
                        {"commit": {"message": "feat(oq): поля мёржа [skip ci]"}},
                        {"commit": {"message": "test: squash\n\n[ci skip] тело"}}
                    ])
                    .to_string(),
                };
            }
            if method == "PUT" && path.ends_with("/pulls/162/merge") {
                let fail = *self.fail_put_status.lock().unwrap();
                if fail != 0 {
                    return GithubResponse { status: fail, text: json!({"message": "Head branch was modified"}).to_string() };
                }
                *self.last_put.lock().unwrap() = Some((path.to_string(), body.cloned().unwrap_or(Value::Null)));
                return GithubResponse { status: 200, text: json!({"sha": "b".repeat(40), "merged": true}).to_string() };
            }
            if method == "POST" && path.contains("/dispatches") {
                return GithubResponse { status: 204, text: String::new() };
            }
            if method == "POST" && path == "/graphql" {
                let data = json!({"repository": {"pullRequests": {"pageInfo": {"hasNextPage": false, "endCursor": null}, "nodes": []}}});
                return GithubResponse { status: 200, text: json!({"data": data}).to_string() };
            }
            GithubResponse { status: 404, text: "{}".into() }
        }
    }

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn token_env() -> std::sync::MutexGuard<'static, ()> {
        let g = ENV_LOCK.lock().unwrap();
        std::env::set_var("OQ_GITHUB_MERGE_TOKEN", "test-token");
        std::env::remove_var("OQ_GITHUB_REPO");
        std::env::remove_var("OQ_GITHUB_WORKFLOW");
        g
    }

    fn owner() -> Actor {
        Actor { name: "console:o@x".into(), scopes: vec!["owner".into()], products: vec!["*".into()] }
    }

    fn agent() -> Actor {
        Actor { name: "token:agent".into(), scopes: vec!["agent".into()], products: vec!["hr-helper".into()] }
    }

    fn put_item(store: &Store, id: &str, data: Value) {
        let item = write_doc(
            store,
            &owner(),
            "items",
            id,
            &data,
            &WriteOptions { merge: false, ..Default::default() },
        )
        .unwrap();
        assert!(item.0.get("id").is_some());
    }

    #[test]
    fn approval_states_and_refusals() {
        let _env = token_env();
        let path = crate::tests::temp_db();
        let store = Store { backend: crate::store::Backend::Sqlite(path.clone()), token_db: path.clone() };
        let sha = "a".repeat(40);
        let t = MockTransport::new();

        put_item(&store, "m-ok", json!({"kind": "merge", "title": "#162", "pr": 162, "sha": sha, "base": "main"}));
        put_item(&store, "m-missing", json!({"kind": "merge", "title": "#162", "pr": 162}));
        put_item(&store, "m-headno-base", json!({"kind": "merge", "title": "#162", "pr": 162, "sha": sha}));
        put_item(&store, "m-mismatch", json!({"kind": "merge", "title": "#162", "pr": 162, "sha": "d".repeat(40), "base": "main"}));
        put_item(&store, "m-base", json!({"kind": "merge", "title": "#162", "pr": 162, "sha": sha, "base": "review/ai-bundle"}));

        let info = merge_info(&store, &t, "m-ok", None).unwrap();
        assert_eq!(info["approval"], "ok");
        assert_eq!(info["approvedSha"], sha);
        assert_eq!(info["approvedBase"], "main");
        assert_eq!(info["headSha"], sha);
        assert_eq!(info["deployRunning"], false);

        let info = merge_info(&store, &t, "m-missing", None).unwrap();
        assert_eq!(info["approval"], "missing");
        assert_eq!(info["approvedSha"], Value::Null);
        let info = merge_info(&store, &t, "m-headno-base", None).unwrap();
        assert_eq!(info["approval"], "missing");
        assert_eq!(info["approvedBase"], Value::Null);
        let info = merge_info(&store, &t, "m-mismatch", None).unwrap();
        assert_eq!(info["approval"], "mismatch");
        let info = merge_info(&store, &t, "m-base", None).unwrap();
        assert_eq!(info["approval"], "base");
        assert_eq!(info["baseRef"], "main");

        let gate = MergeGate::new();
        let err = merge_item(&store, &t, &gate, &owner(), "m-missing", &sha, Some(1)).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.message.contains("нет вердикта «Контроля»"));
        let err = merge_item(&store, &t, &gate, &owner(), "m-headno-base", &sha, Some(1)).unwrap_err();
        assert_eq!(err.status, 409);
        let err = merge_item(&store, &t, &gate, &owner(), "m-mismatch", &sha, Some(1)).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.message.contains("нужен новый вердикт"));
        let err = merge_item(&store, &t, &gate, &owner(), "m-base", &sha, Some(1)).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.message.contains("для базы «review/ai-bundle»"));
        assert!(t.last_put.lock().unwrap().is_none());

        // Агенту и не-владельцу мёрж недоступен; неполный SHA и отсутствие версии — 422.
        let err = merge_item(&store, &t, &gate, &agent(), "m-ok", &sha, Some(1)).unwrap_err();
        assert_eq!(err.status, 403);
        let err = merge_item(&store, &t, &gate, &owner(), "m-ok", "aaaa", Some(1)).unwrap_err();
        assert_eq!(err.status, 422);
        let err = merge_item(&store, &t, &gate, &owner(), "m-ok", &sha, None).unwrap_err();
        assert_eq!(err.status, 422);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn merge_flow_sha_skip_ci_and_gate() {
        let _env = token_env();
        let path = crate::tests::temp_db();
        let store = Store { backend: crate::store::Backend::Sqlite(path.clone()), token_db: path.clone() };
        let sha = "a".repeat(40);
        let t = MockTransport::new();
        put_item(
            &store,
            "m-162",
            json!({"kind": "merge", "title": "#162 — без деплоя", "sha": sha, "base": "main",
                   "cmd": "gh pr merge 162 --merge --subject \"Merge pull request #162 from agolubenk/docs/close-p0 [skip ci]\""}),
        );
        put_item(&store, "m-170", json!({"kind": "merge", "title": "#170 — код", "pr": 162, "sha": sha, "base": "main"}));

        let gate = MergeGate::new();
        let version = {
            let mut conn = store.connect_ro().unwrap();
            conn.doc("items", "m-162").unwrap().unwrap().version
        };
        let res = merge_item(&store, &t, &gate, &owner(), "m-162", &sha, Some(version)).unwrap();
        let put = t.last_put.lock().unwrap().clone().unwrap();
        assert_eq!(put.0, "/repos/agolubenk/HR_Helper-v2/pulls/162/merge");
        assert_eq!(put.1["sha"], sha);
        assert_eq!(put.1["merge_method"], "merge");
        assert_eq!(put.1["commit_title"], "Merge pull request #162 from agolubenk/docs/close-p0 [skip ci]");
        assert!(res["message"].as_str().unwrap().contains("merge"));
        assert!(res["message"].as_str().unwrap().contains("без деплоя"));

        let check = store.connect_ro().unwrap().doc("checks", "m-162").unwrap().unwrap();
        let cdata: Value = serde_json::from_str(&check.data_json).unwrap();
        assert_eq!(cdata["done"], true);

        // Второй сразу — 429 (пауза 30 с).
        let err = merge_item(&store, &t, &gate, &owner(), "m-170", &sha, Some(1)).unwrap_err();
        assert_eq!(err.status, 429);
        assert!(err.message.contains("не чаще раза в 30 секунд"));

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn merge_refuses_deploy_running_dirty_head_and_bad_version() {
        let _env = token_env();
        let path = crate::tests::temp_db();
        let store = Store { backend: crate::store::Backend::Sqlite(path.clone()), token_db: path.clone() };
        let sha = "a".repeat(40);
        let t = MockTransport::new();
        put_item(&store, "m-170", json!({"kind": "merge", "title": "#170 — код", "pr": 162, "sha": sha, "base": "main"}));
        let gate = MergeGate::new();

        // Идёт деплой — мёрж кода запрещён.
        t.deploy_running.store(true, Ordering::SeqCst);
        let err = merge_item(&store, &t, &gate, &owner(), "m-170", &sha, Some(1)).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.message.contains("деплой"));
        t.deploy_running.store(false, Ordering::SeqCst);
        // Отказ до PUT не тратит интервал: следующий мёрж проходит.
        let err = merge_item(&store, &t, &gate, &owner(), "m-170", &"c".repeat(40), Some(1)).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.message.contains("допушили после показа"));
        // Версия экрана устарела — 409 до вызова GitHub.
        let calls_before = t.calls().len();
        let err = merge_item(&store, &t, &gate, &owner(), "m-170", &sha, Some(999)).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.message.contains("изменился после показа"));
        assert_eq!(t.calls().len(), calls_before);

        let ok = merge_item(&store, &t, &gate, &owner(), "m-170", &sha, Some(1));
        assert!(ok.is_ok(), "{:?}", ok.err());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn squash_and_cross_repo_and_failed_put_hint() {
        let _env = token_env();
        let path = crate::tests::temp_db();
        let store = Store { backend: crate::store::Backend::Sqlite(path.clone()), token_db: path.clone() };
        let sha = "a".repeat(40);
        let t = MockTransport::new();

        put_item(&store, "m-177", json!({"kind": "merge", "title": "#162 — squash", "pr": 162, "repo": "AGOLUBENK/hr_helper-v2", "mergeMethod": "squash", "subject": "feat(oq): пункт мёржа (#162)", "sha": sha, "base": "main"}));
        put_item(&store, "m-taibe-163", json!({"kind": "merge", "title": "tAIBE #162", "pr": 162, "repo": "agolubenk/tAIBE", "sha": sha, "base": "board-agents"}));
        put_item(&store, "m-taibe-999", json!({"kind": "merge", "title": "tAIBE #999", "pr": 999, "repo": "agolubenk/tAIBE", "sha": sha, "base": "board-agents", "mergeMethod": "squash", "subject": "feat: x"}));

        let t2 = MockTransport::new();
        let gate = MergeGate::new();
        let res = merge_item(&store, &t2, &gate, &owner(), "m-177", &sha, Some(1)).unwrap();
        assert!(t2.calls().iter().any(|c| c == "GET /repos/agolubenk/HR_Helper-v2/pulls/162/commits?per_page=100"));
        let put = t2.last_put.lock().unwrap().clone().unwrap();
        assert_eq!(put.1["merge_method"], "squash");
        assert_eq!(put.1["commit_title"], "feat(oq): пункт мёржа (#162)");
        assert_eq!(put.1["commit_message"], "* feat(oq): поля мёржа\n\n* test: squash\n\n тело");
        assert!(res["message"].as_str().unwrap().contains("squash"));
        assert!(res["message"].as_str().unwrap().contains("запущен деплой прода"));

        // Чужой репозиторий: чтение и мёрж идут в его репозиторий.
        let t3 = MockTransport::new();
        let gate3 = MergeGate::new();
        let info = merge_info(&store, &t3, "m-taibe-163", None).unwrap();
        assert_eq!(info["repo"], "agolubenk/tAIBE");
        assert_eq!(info["deployRunning"], false);
        assert!(t3.calls().iter().all(|c| !c.contains("HR_Helper-v2")));
        let res = merge_item(&store, &t3, &gate3, &owner(), "m-taibe-163", &sha, Some(1)).unwrap();
        assert!(res["sha"].as_str().unwrap() == "b".repeat(40));
        let put = t3.last_put.lock().unwrap().clone().unwrap();
        assert_eq!(put.0, "/repos/agolubenk/tAIBE/pulls/162/merge");

        // Нет доступа токена к чужому репозиторию — 404 с готовой командой.
        let info = merge_info(&store, &t3, "m-taibe-999", None);
        let err = info.unwrap_err();
        assert_eq!(err.status, 404);
        assert!(!err.message.contains("в терминале"));
        assert!(err.message.contains(&format!(
            "cd ~/Desktop/Development/tAIBE && gh pr merge 999 -R agolubenk/tAIBE --match-head-commit {sha} --squash --subject 'feat: x'"
        )));

        // Failed PUT — 409 с командой; интервал сброшен.
        put_item(&store, "m-170", json!({"kind": "merge", "title": "#170 — код", "pr": 162, "sha": sha, "base": "main"}));
        let t4 = MockTransport::new();
        *t4.fail_put_status.lock().unwrap() = 405;
        let gate4 = MergeGate::new();
        let err = merge_item(&store, &t4, &gate4, &owner(), "m-170", &sha, Some(1)).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.message.contains("Head branch was modified"));
        assert!(err.message.contains("выполните: cd ~/Desktop/Development/HR_Helper-v2 && gh pr merge 162 -R agolubenk/HR_Helper-v2"));
        *t4.fail_put_status.lock().unwrap() = 0;
        assert!(merge_item(&store, &t4, &gate4, &owner(), "m-170", &sha, Some(1)).is_ok());

        let _ = t;
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn redeploy_and_gate_single_flight() {
        let _env = token_env();
        let path = crate::tests::temp_db();
        let store = Store { backend: crate::store::Backend::Sqlite(path.clone()), token_db: path.clone() };
        let t = MockTransport::new();
        let err = redeploy(&store, &t, &agent()).unwrap_err();
        assert_eq!(err.status, 403);
        let msg = redeploy(&store, &t, &owner()).unwrap();
        assert_eq!(msg, "Деплой main запущен");
        t.deploy_running.store(true, Ordering::SeqCst);
        let err = redeploy(&store, &t, &owner()).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.message.contains("уже идёт"));
        t.deploy_running.store(false, Ordering::SeqCst);

        // Занятый слот: второй begin, пока первый держит guard.
        let gate = MergeGate::new();
        let _g = gate.begin().unwrap();
        let err = gate.begin().err().unwrap();
        assert_eq!(err.status, 429);
        assert!(err.message.contains("уже идёт"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn merge_plan_uses_item_repo_over_command_and_respects_item_pr() {
        let p = plan(json!({"kind": "merge", "pr": 162, "repo": "agolubenk/tAIBE", "sha": "a".repeat(40), "base": "board-agents"}));
        assert_eq!(p.repo.as_deref(), Some("agolubenk/tAIBE"));
        assert_eq!(p.pr, Some(162));
        assert_eq!(p.problem, None);
        let p = plan_of("gh pr merge 41 -R agolubenk/tAIBE", json!({"repo": "agolubenk/HR_Helper-v2", "mergeMethod": "merge"}));
        assert!(p.problem.as_deref().unwrap().contains("разные репозитории"));
        assert!(!p.problem.as_deref().unwrap_or("").contains("вне команды мёржа"));
        let _ = HashMap::<String, String>::new();
    }
}
