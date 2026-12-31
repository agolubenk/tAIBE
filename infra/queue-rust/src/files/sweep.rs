//! Уборка вложений (раз в сутки; tmp — раз в час): срок хранения после закрытия пункта, сироты на диске и в базе,
//! оборванные загрузки, фактический объём каталога против потолка и свободного места.

use super::storage::{final_path, free_bytes, list_disk, remove_quiet, tmp_path};
use super::store::{all_file_rows, delete_rows, load_docs, mark_expired, FileRow};
use super::config;
use crate::store::Store;
use crate::write::WriteError;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const TOMBSTONE_KEEP_DAYS: i64 = 365;

#[derive(Default, Debug)]
pub struct SweepReport {
    pub expired: usize,
    pub orphan_rows: usize,
    pub orphan_files: usize,
    pub tmp_removed: usize,
    pub used_bytes: u64,
    pub warn: bool,
    pub suspicious: Option<usize>,
}

/// Оборванные загрузки старше часа.
pub fn sweep_tmp(dir: &Path, now: i64) -> usize {
    let mut removed = 0;
    for f in list_disk(dir, "tmp") {
        if now - f.mtime_ms > HOUR {
            remove_quiet(&tmp_path(dir, &f.name));
            removed += 1;
        }
    }
    removed
}

fn closed_at(item: &(i64, Value), check: Option<&(i64, Value)>) -> Option<i64> {
    let archived = item.1.get("archived").and_then(Value::as_bool) == Some(true);
    let check_done = check
        .map(|c| c.1.get("done").and_then(Value::as_bool) == Some(true) || c.1.get("agentStatus").and_then(Value::as_str) == Some("done"))
        .unwrap_or(false);
    if !(archived || check_done) {
        return None;
    }
    Some(item.0.max(check.map(|c| c.0).unwrap_or(0)))
}

pub fn sweep_files(store: &Store, now: i64) -> SweepReport {
    let cfg = config();
    let mut report = SweepReport { tmp_removed: sweep_tmp(&cfg.dir, now), ..Default::default() };
    if let Err(e) = sweep_rows(store, now, &cfg, &mut report) {
        eprintln!(
            "[queue-rust][files] уборка остановлена на чтении базы, строки и файлы не тронуты: {}",
            e.message
        );
    }
    let main_bytes: u64 = list_disk(&cfg.dir, "").iter().map(|f| f.size).sum();
    let tmp_bytes: u64 = list_disk(&cfg.dir, "tmp").iter().map(|f| f.size).sum();
    let left = main_bytes + tmp_bytes;
    report.used_bytes = left;
    let free = free_bytes(&cfg.dir).unwrap_or(u64::MAX);
    let limit = cfg.total_cap_bytes.min(left.saturating_add(free));
    report.warn = (left as f64) >= (limit as f64) * 0.8;
    if report.warn {
        eprintln!(
            "[queue-rust][files] вложения занимают {} МБ — больше 80 % доступного",
            left / 1024 / 1024
        );
    }
    report
}

fn load_all_rows(store: &Store) -> Result<Vec<FileRow>, WriteError> {
    let mut rows: Vec<FileRow> = Vec::new();
    let mut after = String::new();
    loop {
        let page = all_file_rows(store, &after)?;
        if page.is_empty() {
            break;
        }
        after = page.last().map(|r| r.id.clone()).unwrap_or_default();
        rows.extend(page);
    }
    Ok(rows)
}

fn sweep_rows(store: &Store, now: i64, cfg: &super::FileCfg, report: &mut SweepReport) -> Result<(), WriteError> {
    let dir = cfg.dir.clone();
    let rows = load_all_rows(store)?;
    let mut item_ids: Vec<String> = Vec::new();
    let mut seen_items: HashSet<String> = HashSet::new();
    for r in &rows {
        if seen_items.insert(r.item_id.clone()) {
            item_ids.push(r.item_id.clone());
        }
    }
    let items = load_docs(store, "items", &item_ids)?;
    let checks = load_docs(store, "checks", &item_ids)?;
    let disk_map: HashMap<String, super::storage::DiskFile> = list_disk(&dir, "").into_iter().map(|f| (f.name.clone(), f)).collect();

    let mut drop_rows: Vec<FileRow> = Vec::new();
    let mut expire: Vec<FileRow> = Vec::new();
    let mut missing: Vec<FileRow> = Vec::new();
    for r in &rows {
        let item = items.get(&r.item_id);
        let closed = item.map(|it| closed_at(it, checks.get(&r.item_id))).unwrap_or(None);
        let on_disk = disk_map.contains_key(&r.id);
        if item.is_none() {
            drop_rows.push(r.clone());
            report.orphan_rows += 1;
        } else if let Some(deleted_at) = r.deleted_at {
            if now - deleted_at > TOMBSTONE_KEEP_DAYS * DAY {
                drop_rows.push(r.clone());
            }
        } else if let Some(closed_at_ms) = closed {
            if now - closed_at_ms.max(r.created_at) > cfg.retention_days * DAY {
                expire.push(r.clone());
                report.expired += 1;
            }
        } else if !on_disk && now - r.created_at > DAY {
            missing.push(r.clone());
        }
    }
    let live_old = rows
        .iter()
        .filter(|r| r.deleted_at.is_none() && items.contains_key(&r.item_id) && now - r.created_at > DAY)
        .count();
    if missing.len() > 5 && missing.len() * 2 > live_old {
        report.suspicious = Some(missing.len());
        eprintln!(
            "[queue-rust][files] у {} из {} файлов нет файла на диске — каталог {} пуст или подменён? Строки не удалены, проверьте OQ_FILES_DIR",
            missing.len(),
            live_old,
            dir.display()
        );
    } else {
        for r in &missing {
            drop_rows.push(r.clone());
            report.orphan_rows += 1;
        }
    }

    let drop_ids: Vec<String> = drop_rows.iter().map(|r| r.id.clone()).collect();
    let expire_ids: Vec<String> = expire.iter().map(|r| r.id.clone()).collect();
    let mut gone: HashSet<String> = HashSet::new();
    if !drop_ids.is_empty() {
        match delete_rows(store, &drop_ids) {
            Ok(ids) => gone.extend(ids),
            Err(e) => eprintln!("[queue-rust][files] строки-сироты не удалены, файлы оставлены: {}", e.message),
        }
    }
    if !expire_ids.is_empty() {
        match mark_expired(store, &expire_ids, now) {
            Ok(()) => gone.extend(expire_ids.iter().cloned()),
            Err(e) => eprintln!("[queue-rust][files] просроченные строки не отмечены, файлы оставлены: {}", e.message),
        }
    }
    for r in drop_rows.iter().chain(expire.iter()) {
        if gone.contains(&r.id) {
            remove_quiet(&final_path(&dir, &r.id));
        }
    }

    let known: HashSet<String> = rows
        .iter()
        .filter(|r| r.deleted_at.is_none() && !gone.contains(&r.id))
        .map(|r| r.id.clone())
        .collect();
    for f in disk_map.values() {
        if !known.contains(&f.name) && now - f.mtime_ms > DAY {
            eprintln!("[queue-rust][files] файл без строки в oq_files удалён: {} ({} байт)", f.name, f.size);
            remove_quiet(&final_path(&dir, &f.name));
            report.orphan_files += 1;
        }
    }
    Ok(())
}
