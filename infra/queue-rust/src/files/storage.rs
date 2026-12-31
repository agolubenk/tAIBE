//! Диск вложений: `<dir>/<id>` — файлы, `<dir>/tmp/<id>` — идущие загрузки. Каталоги 700, файлы 600.

use std::{
    fs,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub fn new_file_id() -> String {
    let mut bytes = [0u8; 16];
    let ok = fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes).map(|_| ()))
        .is_ok();
    if !ok {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let a = nanos as u64;
        let b = (nanos >> 64) as u64 ^ (std::process::id() as u64) << 32;
        bytes[..8].copy_from_slice(&a.to_le_bytes());
        bytes[8..].copy_from_slice(&b.to_le_bytes());
    }
    hex::encode(bytes)
}

pub fn file_id_ok(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub fn final_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(id)
}

pub fn tmp_path(dir: &Path, id: &str) -> PathBuf {
    dir.join("tmp").join(id)
}

pub fn ensure_dirs(dir: &Path) -> std::io::Result<()> {
    let tmp = dir.join("tmp");
    fs::create_dir_all(&tmp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

pub fn remove_quiet(path: &Path) {
    let _ = fs::remove_file(path);
}

#[derive(Clone, Debug)]
pub struct DiskFile {
    pub name: String,
    pub size: u64,
    pub mtime_ms: i64,
}

fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Файлы каталога (без tmp) и их возраст — для фактического объёма и tmp; нечитаемый каталог — пустой список.
pub fn list_disk(dir: &Path, sub: &str) -> Vec<DiskFile> {
    try_list_disk(dir, sub).unwrap_or_default()
}

/// То же, но сбой чтения каталога или свойств файла — ошибка: пропустить файл молча значит объявить его пропавшим и
/// удалить живую строку (OPS-166). Файл, удалённый между чтениями, пропускается.
pub fn try_list_disk(dir: &Path, sub: &str) -> std::io::Result<Vec<DiskFile>> {
    let base = if sub.is_empty() { dir.to_path_buf() } else { dir.join(sub) };
    let mut out = Vec::new();
    for ent in fs::read_dir(&base)? {
        let ent = ent?;
        let name = ent.file_name().to_string_lossy().to_string();
        if sub.is_empty() && name == "tmp" {
            continue;
        }
        match ent.metadata() {
            Ok(meta) if meta.is_file() => out.push(DiskFile { name, size: meta.len(), mtime_ms: mtime_ms(&meta) }),
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(out)
}

/// Точно ли файла нет: «нет» — только ответ NotFound, любой другой сбой — ошибка.
pub fn is_absent(path: &Path) -> std::io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(false),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(true),
        Err(e) => Err(e),
    }
}

/// Свободное место на томе каталога (statvfs); ошибка — None.
pub fn free_bytes(dir: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        extern "C" {
            fn statvfs(path: *const i8, buf: *mut u64) -> i32;
        }
        let c = CString::new(dir.as_os_str().as_bytes()).ok()?;
        // Буфер с запасом: начальные поля Linux statvfs — unsigned long, дальше идут флаги и spare.
        let mut raw = [0u64; 32];
        let rc = unsafe { statvfs(c.as_ptr() as *const i8, raw.as_mut_ptr()) };
        if rc != 0 {
            return None;
        }
        let bsize = raw[0];
        let frsize = if raw[1] != 0 { raw[1] } else { bsize };
        let bavail = raw[4];
        Some(bavail.saturating_mul(frsize))
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        None
    }
}
