//! Уборка вложений (раз в сутки; tmp — раз в час): срок хранения после закрытия пункта, сироты на диске и в базе,
//! оборванные загрузки, фактический объём каталога против потолка и свободного места.

use super::storage::{final_path, free_bytes, is_absent, list_disk, remove_quiet, tmp_path, try_list_disk, DiskFile};
use super::store::{all_file_rows, delete_rows, load_docs, mark_expired, FileRow};
use super::config;
use crate::settings;
use crate::store::Store;
use crate::write::WriteError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const TOMBSTONE_KEEP_DAYS: i64 = 365;
/// Итог последней уборки вложений для консоли (OPS-172): время, отказ, причина, счётчики.
pub const SWEEP_LAST_KEY: &str = "oq-files-sweep-last";

#[derive(Default, Debug)]
pub struct SweepReport {
    pub expired: usize,
    pub orphan_rows: usize,
    pub orphan_files: usize,
    pub tmp_removed: usize,
    pub used_bytes: u64,
    pub warn: bool,
    pub suspicious: Option<usize>,
    /// Причина остановки уборки; в отчёт консоли уходит как есть, без имён файлов и текста пунктов.
    pub refusal: Option<String>,
}

/// Итог последней уборки для консоли: время, признак отказа, причина и счётчики.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SweepLast {
    pub at: i64,
    pub refused: bool,
    pub reason: Option<String>,
    pub suspicious: Option<usize>,
    pub expired: usize,
    pub orphan_rows: usize,
    pub orphan_files: usize,
    pub tmp_removed: usize,
}

/// Запомнить итог последней уборки вложений в настройках (SQLite консоли) для чтения по внутреннему RPC.
pub fn record_last_sweep(store: &Store, now: i64, report: &SweepReport) {
    let last = SweepLast {
        at: now,
        refused: report.refusal.is_some(),
        reason: report.refusal.clone(),
        suspicious: report.suspicious,
        expired: report.expired,
        orphan_rows: report.orphan_rows,
        orphan_files: report.orphan_files,
        tmp_removed: report.tmp_removed,
    };
    let Ok(value) = serde_json::to_value(&last) else { return };
    if let Err(e) = settings::write_setting(store, SWEEP_LAST_KEY, &value) {
        eprintln!("[queue-rust][files] итог уборки не сохранён: {}", e.message);
    }
}

/// Итог последней уборки для консоли; нет записи — None.
pub fn last_sweep(store: &Store) -> Option<Value> {
    settings::read_raw(store, SWEEP_LAST_KEY)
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

/// Больше половины проверенного: вероятнее неверная база или каталог, чем настоящие сироты. `checked` — только то, что
/// могло попасть в `count` (старше суток), иначе одна новая загрузка снимает защиту. Лишний файл лучше потерянного.
fn is_mass(count: usize, checked: usize) -> bool {
    count * 2 > checked
}

/// Полная уборка. Сначала всё читается и планируется, потом удаляется; любая ошибка чтения или неправдоподобный
/// план завершает уборку без единого удаления (кроме tmp), файл удаляется только после успешной записи в базу (OPS-166).
pub fn sweep_files(store: &Store, now: i64) -> SweepReport {
    let dir = config().dir;
    let mut report = SweepReport { tmp_removed: sweep_tmp(&dir, now), ..Default::default() };
    if let Err(reason) = remove_stale(store, &dir, now, &mut report) {
        eprintln!("[queue-rust][files] уборка вложений остановлена: {reason}");
        report.refusal = Some(reason);
    }
    measure(&dir, &mut report);
    report
}

fn remove_stale(store: &Store, dir: &Path, now: i64, report: &mut SweepReport) -> Result<(), String> {
    let retention_ms = config().retention_days * DAY;
    let read_err = |what: &'static str| move |e: WriteError| format!("не прочитаны {what} ({}), ничего не удалено", e.message);

    let mut rows: Vec<FileRow> = Vec::new();
    loop {
        let after = rows.last().map(|r| r.id.clone()).unwrap_or_default();
        let page = all_file_rows(store, &after).map_err(read_err("строки вложений"))?;
        if page.is_empty() {
            break;
        }
        rows.extend(page);
    }
    let item_ids: Vec<String> = rows.iter().map(|r| r.item_id.clone()).collect::<HashSet<_>>().into_iter().collect();
    let items = load_docs(store, "items", &item_ids).map_err(read_err("пункты"))?;
    let checks = load_docs(store, "checks", &item_ids).map_err(read_err("ответы"))?;
    let disk_err = |e: std::io::Error| format!("не прочитан каталог {} ({e}), ничего не удалено", dir.display());
    let disk = try_list_disk(dir, "").map_err(disk_err)?;
    let on_disk: HashSet<&str> = disk.iter().map(|f| f.name.as_str()).collect();

    let mut drop_ids: Vec<String> = Vec::new();
    let mut expire_ids: Vec<String> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    let mut no_item = 0;
    let mut checked = 0;
    for r in &rows {
        let old = now - r.created_at > DAY;
        let Some(item) = items.get(&r.item_id) else {
            // Пункт свежей загрузки мог ещё не появиться — ждём сутки.
            if old {
                drop_ids.push(r.id.clone());
                no_item += 1;
            }
            continue;
        };
        if let Some(deleted_at) = r.deleted_at {
            if now - deleted_at > TOMBSTONE_KEEP_DAYS * DAY {
                drop_ids.push(r.id.clone());
            }
        } else if let Some(closed_at_ms) = closed_at(item, checks.get(&r.item_id)) {
            if now - closed_at_ms.max(r.created_at) > retention_ms {
                expire_ids.push(r.id.clone());
            }
        } else if old {
            checked += 1;
            if !on_disk.contains(r.id.as_str()) && is_absent(&final_path(dir, &r.id)).map_err(disk_err)? {
                missing.push(r.id.clone());
            }
        }
    }
    let live: HashSet<&str> = rows.iter().filter(|r| r.deleted_at.is_none()).map(|r| r.id.as_str()).collect();
    let planned: HashSet<&str> = drop_ids.iter().map(String::as_str).collect();
    let orphans: Vec<&DiskFile> = disk
        .iter()
        .filter(|f| !live.contains(f.name.as_str()) && !planned.contains(f.name.as_str()) && now - f.mtime_ms > DAY)
        .collect();

    // Доля — только от проверенного (старше суток): свежая загрузка её бы разбавила.
    let old_rows = rows.iter().filter(|r| now - r.created_at > DAY).count();
    if is_mass(no_item, old_rows) {
        report.suspicious = Some(no_item);
        return Err(format!("у {no_item} из {old_rows} строк старше суток нет пункта — та ли база? Ничего не удалено"));
    }
    let old_files = disk.iter().filter(|f| now - f.mtime_ms > DAY).count();
    if is_mass(orphans.len(), old_files) {
        report.suspicious = Some(orphans.len());
        return Err(format!(
            "{} из {old_files} файлов каталога {} старше суток без строки в базе — та ли база, тот ли каталог? Ничего не удалено",
            orphans.len(),
            dir.display()
        ));
    }
    if is_mass(missing.len(), checked) {
        report.suspicious = Some(missing.len());
        return Err(format!(
            "у {} из {checked} вложений нет файла на диске — каталог {} пуст или подменён? Ничего не удалено, проверьте OQ_FILES_DIR",
            missing.len(),
            dir.display()
        ));
    }
    // У `missing` файла нет по условию — удаляется только строка.
    let gone_rows: Vec<String> = drop_ids.iter().chain(missing.iter()).cloned().collect();
    delete_rows(store, &gone_rows).map_err(|e| format!("строки не удалены ({}), файлы оставлены", e.message))?;
    report.orphan_rows = no_item + missing.len();
    remove_files(dir, &drop_ids);
    mark_expired(store, &expire_ids, now).map_err(|e| format!("срок не отмечен ({}), файлы оставлены", e.message))?;
    report.expired = expire_ids.len();
    remove_files(dir, &expire_ids);
    for f in orphans {
        eprintln!("[queue-rust][files] файл без строки в oq_files удалён: {} ({} байт)", f.name, f.size);
        remove_quiet(&final_path(dir, &f.name));
        report.orphan_files += 1;
    }
    Ok(())
}

fn remove_files(dir: &Path, ids: &[String]) {
    for id in ids {
        remove_quiet(&final_path(dir, id));
    }
}

/// Объём каталога и предупреждение о месте.
fn measure(dir: &Path, report: &mut SweepReport) {
    let main_bytes: u64 = list_disk(dir, "").iter().map(|f| f.size).sum();
    let tmp_bytes: u64 = list_disk(dir, "tmp").iter().map(|f| f.size).sum();
    let left = main_bytes + tmp_bytes;
    report.used_bytes = left;
    let free = free_bytes(dir).unwrap_or(u64::MAX);
    let limit = config().total_cap_bytes.min(left.saturating_add(free));
    report.warn = (left as f64) >= (limit as f64) * 0.8;
    if report.warn {
        eprintln!(
            "[queue-rust][files] вложения занимают {} МБ — больше 80 % доступного",
            left / 1024 / 1024
        );
    }
}
