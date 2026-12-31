//! Вложения входящих очереди задач: метаданные (`files/store.rs`), sniff типа (`sniff.rs`), имена и
//! Content-Disposition (`names.rs`), диск (`storage.rs`), уборка (`sweep.rs`) и HTTP-маршруты
//! `/api/oq/v1/files/...` по контракту Node (`infra/ops-console/server/routes/queue-files.ts`).

mod names;
mod sniff;
mod storage;
mod store;
mod sweep;

use crate::{blocking, store::Store, AppState, Actor};
use axum::{
    body::Body,
    extract::{Path, Query, Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use futures_util::StreamExt;
use names::{content_disposition, decode_name, display_name, ext_of};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use storage::{ensure_dirs, file_id_ok, final_path, free_bytes, new_file_id, remove_quiet, tmp_path};
use store::{FileRow, InsertResult, NewFile};

const MB: u64 = 1024 * 1024;

const MAX_IN_FLIGHT: usize = 4;
const HEAD_BYTES: usize = sniff::HEAD_BYTES;

#[derive(Clone, Debug)]
pub struct FileCfg {
    pub dir: PathBuf,
    pub max_bytes: u64,
    pub max_per_item: i64,
    pub retention_days: i64,
    pub total_cap_bytes: u64,
    pub free_reserve_bytes: u64,
    pub kinds: Vec<String>,
}

fn env_int(name: &str, fallback: u64, min: u64, max: u64) -> u64 {
    match env::var(name).ok().and_then(|v| v.trim().parse::<i64>().ok()) {
        Some(n) if n >= 0 => (n as u64).clamp(min, max),
        _ => fallback.clamp(min, max),
    }
}

/// Каталог файлов: OQ_FILES_DIR, иначе рядом с файловой базой (OQ_DB_PATH), как в Node.
fn files_dir() -> PathBuf {
    if let Ok(explicit) = env::var("OQ_FILES_DIR") {
        let t = explicit.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    let db = env::var("OQ_DB_PATH").unwrap_or_else(|_| "data/ops.db".into());
    PathBuf::from(&db).parent().unwrap_or_else(|| std::path::Path::new(".")).join("oq-files")
}

pub fn config() -> FileCfg {
    let kinds = env::var("OQ_FILES_KINDS")
        .unwrap_or_else(|_| "image,pdf,doc,sheet,text".into())
        .split(',')
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .collect();
    FileCfg {
        dir: files_dir(),
        max_bytes: env_int("OQ_FILES_MAX_MB", 20, 1, 20) * MB,
        max_per_item: env_int("OQ_FILES_MAX_PER_ITEM", 10, 1, 20) as i64,
        retention_days: env_int("OQ_FILES_RETENTION_DAYS", 90, 1, 3650) as i64,
        total_cap_bytes: env_int("OQ_FILES_TOTAL_CAP_MB", 4096, 100, 1_000_000) * MB,
        free_reserve_bytes: env_int("OQ_FILES_FREE_RESERVE_MB", 1024, 0, 1_000_000) * MB,
        kinds,
    }
}

struct Inflight {
    count: usize,
    bytes: u64,
}

static INFLIGHT: LazyLock<Mutex<Inflight>> = LazyLock::new(|| Mutex::new(Inflight { count: 0, bytes: 0 }));

fn inflight_bytes() -> u64 {
    INFLIGHT.lock().map(|s| s.bytes).unwrap_or(0)
}

struct InflightGuard {
    bytes: u64,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if let Ok(mut st) = INFLIGHT.lock() {
            st.count = st.count.saturating_sub(1);
            st.bytes = st.bytes.saturating_sub(self.bytes);
        }
    }
}

/// Резерв байт идущей загрузки: не больше 4 сразу и место на томе (с запасом reserve).
fn reserve_inflight(dir: &std::path::Path, declared: u64, reserve: u64) -> Result<InflightGuard, (StatusCode, String)> {
    let mut st = INFLIGHT.lock().map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Сбой счётчика загрузок".to_string()))?;
    if st.count >= MAX_IN_FLIGHT {
        return Err((StatusCode::TOO_MANY_REQUESTS, "Слишком много загрузок сразу — повторите через минуту".into()));
    }
    let free = free_bytes(dir).unwrap_or(u64::MAX);
    let need = declared.saturating_add(reserve).saturating_add(st.bytes);
    if free < need {
        return Err((StatusCode::INSUFFICIENT_STORAGE, "На сервере мало места — файл не принят".into()));
    }
    st.count += 1;
    st.bytes = st.bytes.saturating_add(declared);
    Ok(InflightGuard { bytes: declared })
}

static THROTTLES: LazyLock<Mutex<HashMap<(&'static str, String), Vec<i64>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn throttle(kind: &'static str, actor: &str, max: usize, message: &str) -> Result<(), String> {
    let now = now_ms();
    let mut map = THROTTLES.lock().map_err(|_| "throttle".to_string())?;
    let list = map.entry((kind, actor.to_string())).or_default();
    list.retain(|t| now - *t < 60_000);
    if list.len() >= max {
        return Err(message.to_string());
    }
    list.push(now);
    Ok(())
}

fn err_json(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({"error": msg}))).into_response()
}

fn auth(state: &AppState, headers: &HeaderMap) -> Result<Actor, Response> {
    match crate::actor_for(headers, &state.store) {
        Ok(a) => Ok(a),
        Err(e) => {
            let msg = if e == "unauthorized" { "Нужен токен очереди или вход владельца консоли".to_string() } else { e };
            Err(err_json(StatusCode::UNAUTHORIZED, &msg))
        }
    }
}

fn can_agent(actor: &Actor) -> bool {
    actor.is_owner() || actor.scopes.iter().any(|s| s == "agent")
}

fn doc_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '~' | ':' | '@' | '+' | '-'))
}

fn query_raw(parts: &axum::http::request::Parts, key: &str) -> Option<String> {
    let q = parts.uri.query()?;
    for pair in q.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return Some(percent_query(v));
        }
    }
    None
}

fn percent_query(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok());
                match hex {
                    Some(b) => {
                        out.push(b);
                        i += 3;
                    }
                    None => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

/// POST /api/oq/v1/files?item=<id> — загрузка: только владелец; тело — сам файл, имя — X-File-Name.
pub async fn upload(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let headers = parts.headers.clone();
    let st = state.clone();
    let hd = headers.clone();
    let actor = match blocking(move || auth(&st, &hd)).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if !actor.is_owner() {
        return err_json(StatusCode::FORBIDDEN, "Нужна область owner");
    }
    if let Err(m) = throttle("write", &actor.name, 120, "Слишком много записей — не больше 120 в минуту") {
        return err_json(StatusCode::TOO_MANY_REQUESTS, &m);
    }
    let cfg = config();
    let item_id = query_raw(&parts, "item").unwrap_or_default();
    if !doc_id_ok(&item_id) {
        return err_json(StatusCode::UNPROCESSABLE_ENTITY, "Нужен id входящего: ?item=i-…");
    }
    let Some(length_header) = headers.get("content-length").and_then(|v| v.to_str().ok()) else {
        return err_json(StatusCode::LENGTH_REQUIRED, "Нужен заголовок Content-Length");
    };
    let declared: i64 = length_header.trim().parse().unwrap_or(-1);
    if declared <= 0 {
        return err_json(StatusCode::BAD_REQUEST, "Пустой файл");
    }
    let declared = declared as u64;
    if declared > cfg.max_bytes {
        return err_json(
            StatusCode::PAYLOAD_TOO_LARGE,
            &format!("Файл больше {} МБ", cfg.max_bytes / MB),
        );
    }
    let st2 = state.clone();
    let vis = actor.vis();
    let item = item_id.clone();
    let inbox = match blocking(move || store::is_inbox_item(&st2.store, &vis, &item)).await {
        Ok(v) => v,
        Err(e) => return err_json(StatusCode::INTERNAL_SERVER_ERROR, &e.message),
    };
    if !inbox {
        return err_json(StatusCode::NOT_FOUND, "Нет такого входящего");
    }
    if let Err(e) = ensure_dirs(&cfg.dir) {
        return err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Каталог вложений недоступен: {e}"));
    }
    let guard = match reserve_inflight(&cfg.dir, declared, cfg.free_reserve_bytes) {
        Ok(g) => g,
        Err((status, msg)) => return err_json(status, &msg),
    };
    let id = new_file_id();
    let tmp = tmp_path(&cfg.dir, &id);
    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let mut file = match opts.open(&tmp).await {
        Ok(f) => f,
        Err(e) => {
            drop(guard);
            return err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Не открылся временный файл: {e}"));
        }
    };
    let mut hasher = Sha256::new();
    let mut size: u64 = 0;
    let mut head: Vec<u8> = Vec::with_capacity(HEAD_BYTES);
    let mut stream = body.into_data_stream();
    let mut too_big = false;
    let mut read_err = false;
    loop {
        match stream.next().await {
            None => break,
            Some(Err(_)) => {
                read_err = true;
                break;
            }
            Some(Ok(chunk)) => {
                size += chunk.len() as u64;
                if size > cfg.max_bytes {
                    too_big = true;
                    break;
                }
                hasher.update(&chunk);
                if head.len() < HEAD_BYTES {
                    let take = (HEAD_BYTES - head.len()).min(chunk.len());
                    head.extend_from_slice(&chunk[..take]);
                }
                if tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await.is_err() {
                    read_err = true;
                    break;
                }
            }
        }
    }
    let _ = tokio::io::AsyncWriteExt::flush(&mut file).await;
    drop(file);
    if too_big {
        remove_quiet(&tmp);
        drop(guard);
        return err_json(
            StatusCode::PAYLOAD_TOO_LARGE,
            &format!("Файл больше {} МБ", cfg.max_bytes / MB),
        );
    }
    if read_err {
        remove_quiet(&tmp);
        drop(guard);
        return err_json(StatusCode::BAD_REQUEST, "Загрузка прервана");
    }
    if size != declared {
        remove_quiet(&tmp);
        drop(guard);
        return err_json(StatusCode::BAD_REQUEST, "Файл пришёл не целиком — повторите");
    }
    let sha256 = hex::encode(hasher.finalize());
    let sniffed = {
        let p = tmp.clone();
        let h = head.clone();
        blocking(move || sniff::sniff_file(&p, &h)).await
    };
    let sniffed = match sniffed {
        Ok(s) => s,
        Err(sniff::Unsupported(msg)) => {
            remove_quiet(&tmp);
            drop(guard);
            return err_json(StatusCode::UNSUPPORTED_MEDIA_TYPE, &format!("Файл не принят: {msg}"));
        }
    };
    if !cfg.kinds.iter().any(|k| k == &sniffed.kind) {
        remove_quiet(&tmp);
        drop(guard);
        return err_json(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Этот тип файлов отключён");
    }
    let raw_name = decode_name(headers.get("x-file-name").and_then(|v| v.to_str().ok()));
    let display = display_name(&raw_name, &sniffed);
    let st3 = state.clone();
    let item_for_name = item_id.clone();
    let name = match blocking(move || store::unique_name_in_item(&st3.store, &item_for_name, &display)).await {
        Ok(n) => n,
        Err(e) => {
            remove_quiet(&tmp);
            drop(guard);
            return err_json(StatusCode::INTERNAL_SERVER_ERROR, &e.message);
        }
    };
    let path = final_path(&cfg.dir, &id);
    if let Err(e) = std::fs::rename(&tmp, &path) {
        remove_quiet(&tmp);
        drop(guard);
        return err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Не удалось сохранить файл: {e}"));
    }
    let st4 = state.clone();
    let new_row = NewFile {
        id: id.clone(),
        item_id: item_id.clone(),
        name,
        kind: sniffed.kind.clone(),
        mime: sniffed.mime.clone(),
        size: size as i64,
        sha256,
        created_by: actor.name.clone(),
    };
    let max_per_item = cfg.max_per_item;
    let cap_bytes = cfg.total_cap_bytes as i64;
    let res = blocking(move || store::insert_file(&st4.store, new_row, max_per_item, cap_bytes)).await;
    let res = match res {
        Ok(r) => r,
        Err(e) => {
            remove_quiet(&path);
            drop(guard);
            return err_json(StatusCode::INTERNAL_SERVER_ERROR, &e.message);
        }
    };
    match res {
        InsertResult::Created(row) => {
            let st5 = state.clone();
            let vis = actor.vis();
            let item_check = item_id.clone();
            let still = blocking(move || store::is_inbox_item(&st5.store, &vis, &item_check)).await.unwrap_or(false);
            if !still {
                let st6 = state.clone();
                let id_check = id.clone();
                let _ = blocking(move || store::delete_file_row(&st6.store, &id_check)).await;
                remove_quiet(&path);
                drop(guard);
                return err_json(StatusCode::NOT_FOUND, "Входящее удалено, пока шла загрузка");
            }
            drop(guard);
            let body = json!({"file": store::to_public(&row), "duplicate": false});
            (StatusCode::CREATED, Json(body)).into_response()
        }
        InsertResult::Duplicate(row) => {
            let existing_path = final_path(&cfg.dir, &row.id);
            if !existing_path.exists() {
                let _ = std::fs::rename(&path, &existing_path);
            } else {
                remove_quiet(&path);
            }
            drop(guard);
            let body = json!({"file": store::to_public(&row), "duplicate": true});
            (StatusCode::OK, Json(body)).into_response()
        }
        InsertResult::Limit => {
            remove_quiet(&path);
            drop(guard);
            err_json(
                StatusCode::CONFLICT,
                &format!("У входящего уже {} файлов — больше нельзя", cfg.max_per_item),
            )
        }
        InsertResult::Cap => {
            remove_quiet(&path);
            drop(guard);
            err_json(StatusCode::INSUFFICIENT_STORAGE, "Хранилище вложений заполнено — файл не принят")
        }
    }
}

/// GET /api/oq/v1/files?item=<id> — список вложений пункта.
pub async fn list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(qs): Query<HashMap<String, String>>,
) -> Response {
    blocking(move || -> Response {
        let actor = match auth(&state, &headers) {
            Ok(a) => a,
            Err(r) => return r,
        };
        if !actor.can_read() {
            return err_json(StatusCode::FORBIDDEN, "Нужна область read или agent");
        }
        let item_id = qs.get("item").cloned().unwrap_or_default();
        if !doc_id_ok(&item_id) {
            return err_json(StatusCode::UNPROCESSABLE_ENTITY, "Нужен id входящего: ?item=i-…");
        }
        let vis = actor.vis();
        let item_for_info = item_id.clone();
        let info = match store::item_info(&state.store, &item_for_info) {
            Ok(v) => v,
            Err(e) => return err_json(StatusCode::INTERNAL_SERVER_ERROR, &e.message),
        };
        if let Some(info) = info {
            if !vis.can_see(&info.product) {
                return Json(json!({"files": [], "expired": 0})).into_response();
            }
        }
        match store::list_item_files(&state.store, &item_id) {
            Ok((files, expired)) => {
                let rows: Vec<Value> = files.iter().map(store::to_public).collect();
                Json(json!({"files": rows, "expired": expired})).into_response()
            }
            Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &e.message),
        }
    })
    .await
}

/// GET /api/oq/v1/files/summary — сводка вложений для страницы /queue одним запросом, с ETag.
pub async fn summary(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let st = state.clone();
    let hd = headers.clone();
    let actor = match blocking(move || auth(&st, &hd)).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if !actor.can_read() {
        return err_json(StatusCode::FORBIDDEN, "Нужна область read или agent");
    }
    if let Err(m) = throttle("summary", &actor.name, 120, "Слишком частые запросы сводки — не больше 120 в минуту") {
        return err_json(StatusCode::TOO_MANY_REQUESTS, &m);
    }
    let cfg = config();
    if let Err(e) = ensure_dirs(&cfg.dir) {
        return err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Каталог вложений недоступен: {e}"));
    }
    let vis = actor.vis();
    let inflight = inflight_bytes();
    let st2 = state.clone();
    let vis2 = vis.clone();
    let data = blocking(move || -> Result<(Vec<FileRow>, Vec<(String, i64)>, Vec<(String, i64)>, bool, bool, (i64, i64, i64, i64), i64, u64), crate::write::WriteError> {
        let used_db = store::used_bytes(&st2.store)?;
        let fp = store::files_fingerprint(&st2.store)?;
        let sum = store::list_all_files(&st2.store, &vis2, 300)?;
        Ok((
            sum.files,
            sum.counts,
            sum.expired,
            sum.truncated_files,
            sum.truncated_groups,
            fp,
            used_db,
            store::files_epoch(),
        ))
    })
    .await;
    let (files, counts, expired, trunc_files, trunc_groups, fp, used_db, epoch) = match data {
        Ok(v) => v,
        Err(e) => return err_json(StatusCode::INTERNAL_SERVER_ERROR, &e.message),
    };
    let _ = epoch;
    let used = used_db as u64 + inflight;
    let free = free_bytes(&cfg.dir).unwrap_or(0);
    let limit = cfg.total_cap_bytes.min(used.saturating_add(free));
    let warn = (used as f64) >= (limit as f64) * 0.95;
    let vis_key = vis.key();
    let fp_value = json!([fp.0, fp.1, fp.2, fp.3]);
    let tag_input = json!([
        vis_key,
        fp_value,
        store::files_epoch(),
        inflight,
        warn,
        cfg.max_bytes,
        cfg.max_per_item,
        cfg.kinds,
        cfg.retention_days,
        cfg.total_cap_bytes
    ]);
    let digest = Sha256::digest(tag_input.to_string().as_bytes());
    let etag = format!("W/\"{}\"", URL_SAFE_NO_PAD.encode(digest).chars().take(22).collect::<String>());
    if crate::etag_matches(headers.get("if-none-match").and_then(|v| v.to_str().ok()), &etag) {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::NOT_MODIFIED.into_response());
    }
    #[derive(Default)]
    struct Slot {
        files: Vec<Value>,
        count: i64,
        expired: i64,
    }
    let mut slots: HashMap<String, Slot> = HashMap::new();
    for r in files.iter().rev() {
        slots.entry(r.item_id.clone()).or_default().files.push(store::to_public(r));
    }
    for (id, n) in &counts {
        slots.entry(id.clone()).or_default().count = *n;
    }
    for (id, n) in &expired {
        slots.entry(id.clone()).or_default().expired = *n;
    }
    let mut items = Map::new();
    for (id, slot) in slots {
        items.insert(
            id,
            json!({"files": slot.files, "count": slot.count, "expired": slot.expired}),
        );
    }
    let mut body = Map::new();
    body.insert("enabled".into(), Value::Bool(true));
    body.insert(
        "limits".into(),
        json!({
            "maxBytes": cfg.max_bytes,
            "maxPerItem": cfg.max_per_item,
            "kinds": cfg.kinds,
            "retentionDays": cfg.retention_days,
        }),
    );
    if matches!(vis, crate::store::Vis::All) {
        body.insert(
            "usage".into(),
            json!({"usedBytes": used, "capBytes": cfg.total_cap_bytes, "warn": warn}),
        );
    }
    body.insert("items".into(), Value::Object(items));
    if trunc_files || trunc_groups {
        body.insert("truncated".into(), json!({"files": trunc_files, "groups": trunc_groups}));
    }
    let text = Value::Object(body).to_string();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::ETAG, etag)
        .body(Body::from(text))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// GET /api/oq/v1/files/:id — скачивание: всегда attachment + nosniff + CSP sandbox.
pub async fn download(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let st = state.clone();
    let hd = headers.clone();
    let actor = match blocking(move || auth(&st, &hd)).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if !can_agent(&actor) {
        return err_json(StatusCode::FORBIDDEN, "Нужна область agent");
    }
    if let Err(m) = throttle("read", &actor.name, 60, "Слишком много скачиваний — не больше 60 в минуту") {
        return err_json(StatusCode::TOO_MANY_REQUESTS, &m);
    }
    if !file_id_ok(&id) {
        return err_json(StatusCode::NOT_FOUND, "Нет такого файла");
    }
    let cfg = config();
    let vis = actor.vis();
    let st2 = state.clone();
    let id2 = id.clone();
    let dir = cfg.dir.clone();
    let res = blocking(move || -> Result<(FileRow, Vec<u8>), (StatusCode, String)> {
        let row = store::get_file(&st2.store, &id2).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.message))?;
        let Some(row) = row else {
            return Err((StatusCode::NOT_FOUND, "Нет такого файла".into()));
        };
        if !store::is_inbox_item(&st2.store, &vis, &row.item_id).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.message))? {
            return Err((StatusCode::NOT_FOUND, "Нет такого файла".into()));
        }
        if row.deleted_at.is_some() {
            return Err((StatusCode::GONE, "Файл удалён по сроку хранения".into()));
        }
        let path = final_path(&dir, &id2);
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(_) => return Err((StatusCode::GONE, "Файл удалён с диска".into())),
        };
        Ok((row, bytes))
    })
    .await;
    let (row, bytes) = match res {
        Ok(v) => v,
        Err((status, msg)) => return err_json(status, &msg),
    };
    let ext = ext_of(&row.name);
    let disposition = content_disposition(&row.name, &ext);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, row.mime)
        .header(header::CONTENT_LENGTH, row.size.to_string())
        .header(header::CONTENT_DISPOSITION, disposition)
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "sandbox; default-src 'none'")
        .header(header::CACHE_CONTROL, "private, no-store")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// DELETE /api/oq/v1/files/:id — удаление владельцем, без следа.
pub async fn delete_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    blocking(move || -> Response {
        let actor = match auth(&state, &headers) {
            Ok(a) => a,
            Err(r) => return r,
        };
        if !actor.is_owner() {
            return err_json(StatusCode::FORBIDDEN, "Нужна область owner");
        }
        if let Err(m) = throttle("write", &actor.name, 120, "Слишком много записей — не больше 120 в минуту") {
            return err_json(StatusCode::TOO_MANY_REQUESTS, &m);
        }
        if !file_id_ok(&id) {
            return err_json(StatusCode::NOT_FOUND, "Нет такого файла");
        }
        match store::delete_file_row(&state.store, &id) {
            Ok(true) => {}
            Ok(false) => return err_json(StatusCode::NOT_FOUND, "Нет такого файла"),
            Err(e) => return err_json(StatusCode::INTERNAL_SERVER_ERROR, &e.message),
        }
        let cfg = config();
        remove_quiet(&final_path(&cfg.dir, &id));
        Json(json!({"ok": true})).into_response()
    })
    .await
}

/// Удаление вложений пункта: строки, затем файлы с диска (вызывается после удаления документа items).
pub fn remove_item_files(store: &Store, item_id: &str) {
    let ids = match store::delete_item_file_rows(store, item_id) {
        Ok(ids) => ids,
        Err(e) => {
            eprintln!("[queue-rust][files] строки вложений удалённого пункта {item_id} не убраны: {}", e.message);
            return;
        }
    };
    if ids.is_empty() {
        return;
    }
    let cfg = config();
    for id in ids {
        remove_quiet(&final_path(&cfg.dir, &id));
    }
}

/// Периодическая уборка: tmp — раз в час, файлы — раз в сутки; цикл просыпается раз в 30 минут.
pub async fn sweep_loop(store: Store) {
    let mut last_files_sweep: i64 = 0;
    loop {
        let now = now_ms();
        let st = store.clone();
        let do_files = now - last_files_sweep >= 24 * 3_600_000;
        let report = blocking(move || {
            let dir = config().dir;
            if do_files {
                (sweep::sweep_files(&st, now), 0)
            } else {
                (sweep::SweepReport::default(), sweep::sweep_tmp(&dir, now))
            }
        })
        .await;
        if do_files {
            last_files_sweep = now;
            let r = report.0;
            if r.expired + r.orphan_rows + r.orphan_files + r.tmp_removed > 0 {
                eprintln!(
                    "[queue-rust][files] уборка: истекло {}, сирот-строк {}, сирот-файлов {}, tmp {}, занято {} байт",
                    r.expired, r.orphan_rows, r.orphan_files, r.tmp_removed, r.used_bytes
                );
            }
        } else if report.1 > 0 {
            eprintln!("[queue-rust][files] уборка tmp: удалено {}", report.1);
        }
        tokio::time::sleep(std::time::Duration::from_secs(1800)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Backend, Store};
    use axum::body::to_bytes;
    use axum::http::Request;
    use rusqlite::Connection;
    use std::sync::Mutex;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use tokio::sync::broadcast;

    static LOCK: Mutex<()> = Mutex::new(());

    fn temp_dir() -> PathBuf {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let p = std::env::temp_dir().join(format!("queue-rust-files-{n}"));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn temp_db() -> String {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("queue-rust-files-{n}.db"));
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "create table oq_docs (collection text not null, id text not null, data_json text not null, version integer not null default 1, created_at integer not null, updated_at integer not null, updated_by text not null default '', product text not null default 'hr-helper', primary key(collection,id));
             create table oq_tokens (id integer primary key autoincrement, name text not null, hash text not null unique, scopes text not null, products text not null default '[\"hr-helper\"]', created_at integer, last_used_at integer, revoked_at integer, expires_at integer);
             create table oq_events (id integer primary key autoincrement, at integer not null, actor text not null, collection text not null, doc_id text not null, action text not null, before_json text, after_json text, product text);
             create table oq_products (slug text primary key, name text not null);
             create table oq_files (id text primary key not null, item_id text not null, name text not null, kind text not null, mime text not null, size integer not null, sha256 text not null, created_at integer not null, created_by text not null, deleted_at integer, deleted_reason text);
             create unique index idx_oq_files_item_sha on oq_files(item_id, sha256) where deleted_at is null;",
        )
        .unwrap();
        conn.execute("insert into oq_products(slug, name) values ('hr-helper', 'HR Helper')", []).unwrap();
        path.to_string_lossy().to_string()
    }

    fn store_of(path: &str) -> Store {
        Store { backend: Backend::Sqlite(path.into()), token_db: path.into() }
    }

    fn state_of(path: &str) -> Arc<AppState> {
        let (tx, _rx) = broadcast::channel(16);
        Arc::new(AppState { store: store_of(path), tx })
    }

    fn add_token(path: &str, name: &str, token: &str, scopes: &str, products: &str) {
        let conn = Connection::open(path).unwrap();
        let hash = hex::encode(Sha256::digest(token.as_bytes()));
        conn.execute(
            "insert into oq_tokens(name, hash, scopes, products, created_at) values (?1, ?2, ?3, ?4, 1)",
            rusqlite::params![name, hash, scopes, products],
        )
        .unwrap();
    }

    fn add_item(path: &str, id: &str, inbox: bool, archived: bool) {
        let data = if inbox {
            json!({"kind": "inbox", "title": "Задача", "archived": archived}).to_string()
        } else {
            json!({"kind": "decision", "title": "Решение"}).to_string()
        };
        let conn = Connection::open(path).unwrap();
        conn.execute(
            "insert into oq_docs(collection, id, data_json, version, created_at, updated_at, updated_by, product) values ('items', ?1, ?2, 1, 1000, 1000, 'test', 'hr-helper')",
            rusqlite::params![id, data],
        )
        .unwrap();
    }

    struct Env<'a> {
        _guard: std::sync::MutexGuard<'a, ()>,
        dir: PathBuf,
    }
    impl Drop for Env<'_> {
        fn drop(&mut self) {
            for k in [
                "OQ_FILES_DIR",
                "OQ_FILES_MAX_MB",
                "OQ_FILES_MAX_PER_ITEM",
                "OQ_FILES_TOTAL_CAP_MB",
                "OQ_FILES_FREE_RESERVE_MB",
                "OQ_FILES_RETENTION_DAYS",
                "OQ_FILES_KINDS",
            ] {
                std::env::remove_var(k);
            }
        }
    }

    fn setup_env(overrides: &[(&str, &str)]) -> Env<'static> {
        let guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir();
        std::env::set_var("OQ_FILES_DIR", &dir);
        std::env::set_var("OQ_FILES_MAX_MB", "1");
        std::env::set_var("OQ_FILES_MAX_PER_ITEM", "3");
        std::env::set_var("OQ_FILES_FREE_RESERVE_MB", "0");
        std::env::set_var("OQ_FILES_RETENTION_DAYS", "90");
        std::env::set_var("OQ_FILES_KINDS", "image,pdf,doc,sheet,text");
        for (k, v) in overrides {
            std::env::set_var(k, v);
        }
        Env { _guard: guard, dir }
    }

    const PNG: &[u8] = &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, b'f', b'a', b'k', b'e'];
    const PDF: &[u8] = b"%PDF-1.7\n%fake\n";

    fn upload_req(token: &str, item: &str, body: &[u8], name: &str) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri(format!("/api/oq/v1/files?item={item}"))
            .header("authorization", format!("Bearer {token}"))
            .header("content-length", body.len().to_string())
            .header("x-file-name", name)
            .body(Body::from(body.to_vec()))
            .unwrap()
    }

    async fn body_json(resp: Response) -> (StatusCode, Value) {
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    fn zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut locals: Vec<u8> = Vec::new();
        let mut centrals: Vec<u8> = Vec::new();
        let mut offset: u32 = 0;
        for (name, data) in entries {
            let nb = name.as_bytes();
            let at = offset;
            let mut lh = vec![0u8; 30];
            lh[0..4].copy_from_slice(&0x04034b50u32.to_le_bytes());
            lh[4..6].copy_from_slice(&20u16.to_le_bytes());
            lh[14..18].copy_from_slice(&0x1234u32.to_le_bytes());
            lh[18..22].copy_from_slice(&(data.len() as u32).to_le_bytes());
            lh[22..26].copy_from_slice(&(data.len() as u32).to_le_bytes());
            lh[26..28].copy_from_slice(&(nb.len() as u16).to_le_bytes());
            locals.extend_from_slice(&lh);
            locals.extend_from_slice(nb);
            locals.extend_from_slice(data);
            offset += 30 + nb.len() as u32 + data.len() as u32;
            let mut ch = vec![0u8; 46];
            ch[0..4].copy_from_slice(&0x02014b50u32.to_le_bytes());
            ch[4..6].copy_from_slice(&20u16.to_le_bytes());
            ch[6..8].copy_from_slice(&20u16.to_le_bytes());
            ch[16..20].copy_from_slice(&0x1234u32.to_le_bytes());
            ch[20..24].copy_from_slice(&(data.len() as u32).to_le_bytes());
            ch[24..28].copy_from_slice(&(data.len() as u32).to_le_bytes());
            ch[28..30].copy_from_slice(&(nb.len() as u16).to_le_bytes());
            ch[42..46].copy_from_slice(&at.to_le_bytes());
            centrals.extend_from_slice(&ch);
            centrals.extend_from_slice(nb);
        }
        let cd_size = centrals.len() as u32;
        let mut out = locals;
        out.extend_from_slice(&centrals);
        let mut eocd = vec![0u8; 22];
        eocd[0..4].copy_from_slice(&0x06054b50u32.to_le_bytes());
        eocd[8..10].copy_from_slice(&(entries.len() as u16).to_le_bytes());
        eocd[10..12].copy_from_slice(&(entries.len() as u16).to_le_bytes());
        eocd[12..16].copy_from_slice(&cd_size.to_le_bytes());
        eocd[16..20].copy_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(&eocd);
        out
    }

    const TYPES_XML: &[u8] = b"<?xml version=\"1.0\"?><Types><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/></Types>";

    #[test]
    fn sniff_accepts_known_kinds_and_rejects_markup_and_binary() {
        let dir = temp_dir();
        let sniff_bytes = |name: &str, bytes: &[u8]| -> Result<sniff::Sniffed, String> {
            let p = dir.join(name);
            std::fs::write(&p, bytes).unwrap();
            sniff::sniff_file(&p, &bytes[..bytes.len().min(HEAD_BYTES)]).map_err(|e| e.0)
        };
        assert_eq!(sniff_bytes("a.png", PNG).unwrap().mime, "image/png");
        assert_eq!(sniff_bytes("a.pdf", PDF).unwrap().kind, "pdf");
        assert_eq!(sniff_bytes("a.log", b"ERROR at line 1\n").unwrap().kind, "text");
        assert!(sniff_bytes("a.svg", b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>").is_err());
        assert!(sniff_bytes("a.txt", "\u{feff} \n\t<html><body>x</body></html>".as_bytes()).is_err());
        assert!(sniff_bytes("a.log", b"<!-- x --> hello").is_err());
        assert!(sniff_bytes("a.bin", &[0, 1, 2, 3]).is_err());
        assert!(sniff_bytes("a.txt", &[0xc3, 0x28, 0x41]).is_err());
    }

    #[test]
    fn sniff_docx_and_macros() {
        let dir = temp_dir();
        let check = |name: &str, bytes: &[u8]| -> Result<sniff::Sniffed, String> {
            let p = dir.join(name);
            std::fs::write(&p, bytes).unwrap();
            sniff::sniff_file(&p, &bytes[..bytes.len().min(HEAD_BYTES)]).map_err(|e| e.0)
        };
        let ok = zip(&[
            ("[Content_Types].xml", TYPES_XML),
            ("word/document.xml", b"<w:document/>"),
        ]);
        let s = check("ok.docx", &ok).unwrap();
        assert_eq!(s.kind, "doc");
        assert_eq!(s.ext, "docx");
        let macro_file = zip(&[
            ("[Content_Types].xml", TYPES_XML),
            ("word/document.xml", b"<w:document/>"),
            ("word/vbaProject.bin", b"macro"),
        ]);
        assert!(check("macro.docx", &macro_file).is_err());
        let macro_types = String::from_utf8(TYPES_XML.to_vec()).unwrap().replace("main+xml", "macroEnabled.main+xml");
        let macro_xml = zip(&[
            ("[Content_Types].xml", macro_types.as_bytes()),
            ("word/document.xml", b"<w:document/>"),
        ]);
        assert!(check("macro2.docx", &macro_xml).is_err());
    }

    #[tokio::test]
    async fn upload_list_download_dedupe_delete() {
        let env = setup_env(&[]);
        let db = temp_db();
        let state = state_of(&db);
        add_token(&db, "owner", "oq_owner", "owner", "[\"hr-helper\"]");
        add_token(&db, "agent", "oq_agent", "read,agent", "[\"hr-helper\"]");
        add_token(&db, "reader", "oq_reader", "read", "[\"hr-helper\"]");
        add_item(&db, "i-1", true, false);
        add_item(&db, "d-not-inbox", false, false);

        let resp = upload(State(state.clone()), upload_req("oq_owner", "i-1", PNG, "skrin.png")).await;
        let (status, body) = body_json(resp).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let file_id = body["file"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["file"]["name"], "skrin.png");
        assert_eq!(body["file"]["kind"], "image");
        assert_eq!(body["duplicate"], false);
        assert_eq!(body["file"]["size"], PNG.len());

        let again = upload(State(state.clone()), upload_req("oq_owner", "i-1", PNG, "copy.png")).await;
        let (status, body) = body_json(again).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["duplicate"], true);
        assert_eq!(body["file"]["id"], file_id.as_str());

        let forbidden = upload(State(state.clone()), upload_req("oq_agent", "i-1", PNG, "x.png")).await;
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        let not_inbox = upload(State(state.clone()), upload_req("oq_owner", "d-not-inbox", PNG, "x.png")).await;
        assert_eq!(not_inbox.status(), StatusCode::NOT_FOUND);

        let list = files_list(&state, "oq_agent", "i-1").await;
        let (status, body) = body_json(list).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["files"].as_array().unwrap().len(), 1);
        assert_eq!(body["files"][0]["id"], file_id.as_str());
        assert_eq!(body["files"][0]["sha256"], hex::encode(Sha256::digest(PNG)));

        let hdr = HeaderMap::from_iter([("authorization".parse().unwrap(), "Bearer oq_agent".parse().unwrap())]);
        let dl = download(State(state.clone()), hdr, Path(file_id.clone())).await;
        assert_eq!(dl.status(), StatusCode::OK);
        assert_eq!(dl.headers().get("content-type").unwrap(), "image/png");
        assert_eq!(dl.headers().get("x-content-type-options").unwrap(), "nosniff");
        assert_eq!(dl.headers().get("content-security-policy").unwrap(), "sandbox; default-src 'none'");
        assert!(dl.headers().get("content-disposition").unwrap().to_str().unwrap().starts_with("attachment; filename=\"file.png\"; filename*=UTF-8''"));
        let bytes = to_bytes(dl.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&bytes[..], PNG);

        let reader_hdr = HeaderMap::from_iter([("authorization".parse().unwrap(), "Bearer oq_reader".parse().unwrap())]);
        let denied = download(State(state.clone()), reader_hdr, Path(file_id.clone())).await;
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);

        let owner_hdr = HeaderMap::from_iter([("authorization".parse().unwrap(), "Bearer oq_owner".parse().unwrap())]);
        let del = delete_file(State(state.clone()), owner_hdr, Path(file_id.clone())).await;
        assert_eq!(del.status(), StatusCode::OK);
        assert!(!env.dir.join(&file_id).exists());
        let list = files_list(&state, "oq_agent", "i-1").await;
        let (_, body) = body_json(list).await;
        assert_eq!(body["files"].as_array().unwrap().len(), 0);
    }

    async fn files_list(state: &Arc<AppState>, token: &str, item: &str) -> Response {
        let hdr = HeaderMap::from_iter([("authorization".parse().unwrap(), format!("Bearer {token}").parse().unwrap())]);
        let mut qs = HashMap::new();
        qs.insert("item".to_string(), item.to_string());
        list(State(state.clone()), hdr, Query(qs)).await
    }

    #[tokio::test]
    async fn upload_limits_validation_and_unique_names() {
        let env = setup_env(&[]);
        let db = temp_db();
        let state = state_of(&db);
        add_token(&db, "owner", "oq_owner", "owner", "[\"hr-helper\"]");
        add_item(&db, "i-1", true, false);

        let no_len = Request::builder()
            .method("POST")
            .uri("/api/oq/v1/files?item=i-1")
            .header("authorization", "Bearer oq_owner")
            .header("x-file-name", "a.pdf")
            .body(Body::from(PDF.to_vec()))
            .unwrap();
        assert_eq!(upload(State(state.clone()), no_len).await.status(), StatusCode::LENGTH_REQUIRED);

        let big = vec![b'a'; 1024 * 1024 + 1];
        let resp = upload(State(state.clone()), upload_req("oq_owner", "i-1", &big, "big.txt")).await;
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

        let bad_type = upload(State(state.clone()), upload_req("oq_owner", "i-1", b"<svg><script>1</script></svg>", "evil.svg")).await;
        assert_eq!(bad_type.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let mut names = Vec::new();
        for (i, body) in [PDF.to_vec(), b"one\n".to_vec(), b"two\n".to_vec()].iter().enumerate() {
            let resp = upload(State(state.clone()), upload_req("oq_owner", "i-1", body, if i == 0 { "skrin.png" } else { "file.txt" })).await;
            let (status, j) = body_json(resp).await;
            assert_eq!(status, StatusCode::CREATED, "{j}");
            names.push(j["file"]["name"].as_str().unwrap().to_string());
        }
        // одна PDF с именем .png получит расширение по содержимому
        assert_eq!(names[0], "skrin.pdf");
        assert_eq!(names[1], "file.txt");
        assert_eq!(names[2], "file (2).txt");
        let fourth = upload(State(state.clone()), upload_req("oq_owner", "i-1", b"three\n", "file.txt")).await;
        assert_eq!(fourth.status(), StatusCode::CONFLICT);

        // Глобальный потолок проверяет вставка в базу.
        let long = "x".repeat(20);
        let res = store::insert_file(
            &state.store,
            NewFile {
                id: "a".repeat(32),
                item_id: "i-1".into(),
                name: "cap.txt".into(),
                kind: "text".into(),
                mime: "text/plain".into(),
                size: 20,
                sha256: long,
                created_by: "test".into(),
            },
            100,
            10,
        )
        .unwrap();
        assert!(matches!(res, InsertResult::Cap));
        let _ = env;
    }

    #[tokio::test]
    async fn summary_etag_usage_and_visibility() {
        let _env = setup_env(&[]);
        let db = temp_db();
        let state = state_of(&db);
        add_token(&db, "owner", "oq_owner", "owner", "[\"hr-helper\"]");
        add_token(&db, "agent", "oq_agent", "read,agent", "[\"hr-helper\"]");
        add_item(&db, "i-1", true, false);
        let a = upload(State(state.clone()), upload_req("oq_owner", "i-1", PNG, "first.png")).await;
        let _ = body_json(a).await;
        let b = upload(State(state.clone()), upload_req("oq_owner", "i-1", PDF, "second.pdf")).await;
        let _ = body_json(b).await;

        let agent_hdr = HeaderMap::from_iter([("authorization".parse().unwrap(), "Bearer oq_agent".parse().unwrap())]);
        let resp = summary(State(state.clone()), agent_hdr.clone()).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let etag = resp.headers().get("etag").unwrap().to_str().unwrap().to_string();
        let (_, body) = body_json(resp).await;
        assert_eq!(body["enabled"], true);
        assert!(body.get("usage").is_none());
        assert_eq!(body["limits"]["maxPerItem"], 3);
        assert_eq!(body["items"]["i-1"]["count"], 2);
        assert_eq!(body["items"]["i-1"]["files"].as_array().unwrap().len(), 2);
        assert_eq!(body["items"]["i-1"]["files"][0]["name"], "first.png");

        let mut with_inm = agent_hdr.clone();
        with_inm.insert("if-none-match", etag.parse().unwrap());
        let cached = summary(State(state.clone()), with_inm).await;
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);

        let owner_hdr = HeaderMap::from_iter([("authorization".parse().unwrap(), "Bearer oq_owner".parse().unwrap())]);
        let resp = summary(State(state.clone()), owner_hdr).await;
        let (_, body) = body_json(resp).await;
        assert!(body["usage"]["usedBytes"].as_u64().unwrap() > 0);
        assert_eq!(body["usage"]["warn"], false);
    }

    #[tokio::test]
    async fn sweep_stops_on_db_read_error_and_keeps_live_files() {
        let env = setup_env(&[]);
        let db = temp_db();
        let state = state_of(&db);
        add_token(&db, "owner", "oq_owner", "owner", "[\"hr-helper\"]");
        add_item(&db, "i-open", true, false);
        let r = upload(State(state.clone()), upload_req("oq_owner", "i-open", PNG, "keep.png")).await;
        let (_, j) = body_json(r).await;
        let keep_id = j["file"]["id"].as_str().unwrap().to_string();
        let old_time = SystemTime::now() - Duration::from_secs(2 * 86_400);
        let f = std::fs::OpenOptions::new().write(true).open(env.dir.join(&keep_id)).unwrap();
        f.set_modified(old_time).unwrap();
        {
            let conn = Connection::open(&db).unwrap();
            let old_created = now_ms() - 95 * 86_400_000;
            conn.execute("update oq_files set created_at = ?1", rusqlite::params![old_created]).unwrap();
            conn.execute("alter table oq_files rename to oq_files_gone", []).unwrap();
        }
        let report = sweep::sweep_files(&state.store, now_ms());
        assert_eq!(report.expired + report.orphan_rows + report.orphan_files, 0, "report: {report:?}");
        assert!(env.dir.join(&keep_id).exists(), "файл удалён, когда строки oq_files не прочитались");

        {
            let conn = Connection::open(&db).unwrap();
            conn.execute("alter table oq_files_gone rename to oq_files", []).unwrap();
            conn.execute("alter table oq_docs rename to oq_docs_gone", []).unwrap();
        }
        let report = sweep::sweep_files(&state.store, now_ms());
        assert_eq!(report.expired + report.orphan_rows + report.orphan_files, 0, "report: {report:?}");
        assert!(env.dir.join(&keep_id).exists(), "файл удалён, когда документы oq_docs не прочитались");
        let conn = Connection::open(&db).unwrap();
        let deleted_at: Option<i64> = conn
            .query_row("select deleted_at from oq_files where id = ?1", [&keep_id], |r| r.get(0))
            .unwrap();
        assert!(deleted_at.is_none());
    }

    #[tokio::test]
    async fn sweep_expires_old_closed_cleans_tmp_and_orphans_and_delete_item_hook() {
        let env = setup_env(&[]);
        let db = temp_db();
        let state = state_of(&db);
        add_token(&db, "owner", "oq_owner", "owner", "[\"hr-helper\"]");
        add_item(&db, "i-open", true, false);
        add_item(&db, "i-closed", true, false);
        {
            let conn = Connection::open(&db).unwrap();
            let archived = json!({"kind": "inbox", "archived": true}).to_string();
            let old = now_ms() - 91 * 86_400_000;
            conn.execute("update oq_docs set data_json = ?1, updated_at = ?2 where id = 'i-closed'", rusqlite::params![archived, old]).unwrap();
        }
        let r = upload(State(state.clone()), upload_req("oq_owner", "i-closed", PNG, "old.png")).await;
        let (_, j) = body_json(r).await;
        let old_id = j["file"]["id"].as_str().unwrap().to_string();
        let r = upload(State(state.clone()), upload_req("oq_owner", "i-open", PDF, "keep.pdf")).await;
        let (_, j) = body_json(r).await;
        let keep_id = j["file"]["id"].as_str().unwrap().to_string();

        // файл приложен к уже закрытому пункту: живёт свой срок, а не исчезает на следующей уборке
        let immediate = sweep::sweep_files(&state.store, now_ms());
        assert_eq!(immediate.expired, 0);
        assert!(env.dir.join(&old_id).exists());

        let orphan = env.dir.join("f".repeat(32));
        std::fs::write(&orphan, b"x").unwrap();
        let old_time = SystemTime::now() - Duration::from_secs(2 * 86_400);
        let f = std::fs::OpenOptions::new().write(true).open(&orphan).unwrap();
        f.set_modified(old_time).unwrap();
        let stale_tmp = env.dir.join("tmp").join("a".repeat(32));
        std::fs::write(&stale_tmp, b"x").unwrap();
        let f = std::fs::OpenOptions::new().write(true).open(&stale_tmp).unwrap();
        f.set_modified(old_time).unwrap();

        {
            let conn = Connection::open(&db).unwrap();
            let old_created = now_ms() - 95 * 86_400_000;
            conn.execute("update oq_files set created_at = ?1 where id = ?2", rusqlite::params![old_created, old_id]).unwrap();
        }
        let report = sweep::sweep_files(&state.store, now_ms());
        assert_eq!(report.expired, 1, "report: {report:?}");
        assert_eq!(report.orphan_files, 1);
        assert_eq!(report.tmp_removed, 1);
        assert!(!env.dir.join(&old_id).exists());
        assert!(env.dir.join(&keep_id).exists());
        let conn = Connection::open(&db).unwrap();
        let deleted_at: Option<i64> = conn
            .query_row("select deleted_at from oq_files where id = ?1", [&old_id], |r| r.get(0))
            .unwrap();
        assert!(deleted_at.is_some());
        let reason: Option<String> = conn
            .query_row("select deleted_reason from oq_files where id = ?1", [&old_id], |r| r.get(0))
            .unwrap();
        assert_eq!(reason.as_deref(), Some("retention"));

        // удаление пункта убирает строки и файлы
        let owner = crate::Actor { name: "token:owner".into(), scopes: vec!["owner".into()], products: vec!["hr-helper".into()] };
        crate::write::delete_doc(&state.store, &owner, "items", "i-open").unwrap();
        assert!(!env.dir.join(&keep_id).exists());
    }
}
