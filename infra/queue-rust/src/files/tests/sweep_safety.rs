//! OPS-166: уборка не удаляет живое, когда база читается с ошибкой, не пишется или отвечает неправдоподобно.

use super::*;

const DAY_MS: i64 = 86_400_000;

fn old_file(dir: &std::path::Path, id: &str) {
    let path = dir.join(id);
    std::fs::write(&path, b"x").unwrap();
    let f = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
    f.set_modified(SystemTime::now() - Duration::from_secs(3 * 86_400)).unwrap();
}

fn fid(n: usize) -> String {
    format!("{n:032x}")
}

fn exec(db: &str, sql: &str) {
    Connection::open(db).unwrap().execute_batch(sql).unwrap();
}

/// Строка вложения возрастом `age_days`; файл на диске всегда старше суток.
fn add_file(db: &str, dir: &std::path::Path, n: usize, item: &str, age_days: i64) -> String {
    let id = fid(n);
    Connection::open(db)
        .unwrap()
        .execute(
            "insert into oq_files(id, item_id, name, kind, mime, size, sha256, created_at, created_by) values (?1, ?2, 'a.png', 'image', 'image/png', 1, ?1, ?3, 'test')",
            rusqlite::params![id, item, now_ms() - age_days * DAY_MS],
        )
        .unwrap();
    old_file(dir, &id);
    id
}

fn row_ids(db: &str) -> Vec<String> {
    let conn = Connection::open(db).unwrap();
    let mut stmt = conn.prepare("select id from oq_files where deleted_at is null order by id").unwrap();
    let ids = stmt.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    ids
}

fn on_disk(dir: &std::path::Path, ids: &[String]) -> usize {
    ids.iter().filter(|id| dir.join(id).exists()).count()
}

#[test]
fn failed_first_page_of_rows_deletes_nothing() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    let ids: Vec<String> = (1..=3).map(|n| add_file(&db, &env.dir, n, "i-open", 3)).collect();
    exec(&db, "alter table oq_files rename to oq_files_away");
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(on_disk(&env.dir, &ids), 3, "файлы удалены при сбое чтения строк");
    exec(&db, "alter table oq_files_away rename to oq_files");
    assert_eq!(row_ids(&db), ids);
}

#[test]
fn failed_second_page_of_rows_deletes_nothing() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    let ids: Vec<String> = (1..=502).map(|n| add_file(&db, &env.dir, n, "i-open", 3)).collect();
    // строка второй страницы не читается: в числовом поле текст
    exec(&db, &format!("update oq_files set created_at = 'x' where id = '{}'", ids[501]));
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(on_disk(&env.dir, &ids), 502, "файл нечитаемой строки удалён");
    assert_eq!(row_ids(&db).len(), 502);
}

#[test]
fn failed_read_of_items_deletes_nothing() {
    for breakage in [
        "alter table oq_docs rename to oq_docs_away",
        "update oq_docs set updated_at = 'x' where collection = 'items' and id = 'i-2'",
    ] {
        let env = setup_env(&[]);
        let db = temp_db();
        add_item(&db, "i-1", true, false);
        add_item(&db, "i-2", true, false);
        let ids = vec![add_file(&db, &env.dir, 1, "i-1", 3), add_file(&db, &env.dir, 2, "i-2", 3)];
        exec(&db, breakage);
        sweep::sweep_files(&store_of(&db), now_ms());
        assert_eq!(on_disk(&env.dir, &ids), 2, "{breakage}");
        assert_eq!(row_ids(&db), ids, "{breakage}");
    }
}

#[test]
fn failed_read_of_checks_deletes_nothing() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    let live = add_file(&db, &env.dir, 1, "i-open", 3);
    let orphan = fid(9);
    old_file(&env.dir, &orphan);
    exec(
        &db,
        "insert into oq_docs(collection, id, data_json, created_at, updated_at) values ('checks', 'i-open', '{}', 1000, 'x')",
    );
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(on_disk(&env.dir, &[live, orphan]), 2, "при сбое чтения ответов уборка не остановлена");
}

#[test]
fn failed_write_keeps_the_files() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    add_item(&db, "i-closed", true, true);
    let live = add_file(&db, &env.dir, 1, "i-open", 3);
    let gone = add_file(&db, &env.dir, 2, "i-gone", 3);
    exec(&db, "create trigger no_delete before delete on oq_files begin select raise(abort, 'нет'); end");
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(on_disk(&env.dir, &[live.clone(), gone.clone()]), 2, "файл удалён без удаления строки");

    exec(&db, "drop trigger no_delete; create trigger no_update before update on oq_files begin select raise(abort, 'нет'); end");
    let expired = add_file(&db, &env.dir, 3, "i-closed", 95);
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(on_disk(&env.dir, &[live, expired]), 2, "файл удалён без отметки о сроке");
}

#[test]
fn mass_removal_is_refused() {
    // файлы без строк: 6 из 7 на диске
    {
        let env = setup_env(&[]);
        let db = temp_db();
        add_item(&db, "i-open", true, false);
        let mut ids = vec![add_file(&db, &env.dir, 1, "i-open", 3)];
        for n in 2..=7 {
            old_file(&env.dir, &fid(n));
            ids.push(fid(n));
        }
        sweep::sweep_files(&store_of(&db), now_ms());
        assert_eq!(on_disk(&env.dir, &ids), 7, "файлы без строк");
    }
    // строки без пункта: 6 из 7
    {
        let env = setup_env(&[]);
        let db = temp_db();
        add_item(&db, "i-open", true, false);
        let mut ids = vec![add_file(&db, &env.dir, 1, "i-open", 3)];
        ids.extend((2..=7).map(|n| add_file(&db, &env.dir, n, "i-gone", 3)));
        sweep::sweep_files(&store_of(&db), now_ms());
        assert_eq!(on_disk(&env.dir, &ids), 7, "строки без пункта");
        assert_eq!(row_ids(&db), ids);
    }
}

#[test]
fn empty_database_does_not_wipe_a_small_directory() {
    // чтение без ошибок, но база пустая (не тот файл): порог «больше пяти» здесь не помогает
    let env = setup_env(&[]);
    let db = temp_db();
    let ids: Vec<String> = (1..=3).map(fid).collect();
    ids.iter().for_each(|id| old_file(&env.dir, id));
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(on_disk(&env.dir, &ids), 3, "нет строк");

    let row = add_file(&db, &env.dir, 4, "i-unknown", 3);
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(on_disk(&env.dir, &[row.clone()]), 1, "нет ни одного пункта");
    assert_eq!(row_ids(&db), vec![row]);
}

#[test]
fn unreadable_file_state_deletes_nothing() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    let live = add_file(&db, &env.dir, 1, "i-open", 3);
    let gone = add_file(&db, &env.dir, 2, "i-gone", 3);
    let odd = add_file(&db, &env.dir, 3, "i-open", 3);
    // имя длиннее предела ФС: свойства файла возвращают ошибку, а не «нет такого файла»
    exec(&db, &format!("update oq_files set id = '{}' where id = '{odd}'", "a".repeat(300)));
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(row_ids(&db).len(), 3, "строка удалена, хотя состояние файла неизвестно");
    assert_eq!(on_disk(&env.dir, &[live, gone]), 2);
}

#[test]
fn empty_directory_keeps_a_few_live_rows() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    let ids: Vec<String> = (1..=3).map(|n| add_file(&db, &env.dir, n, "i-open", 3)).collect();
    ids.iter().for_each(|id| std::fs::remove_file(env.dir.join(id)).unwrap());
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(row_ids(&db), ids, "каталог пуст, строки живых вложений удалены");
}

#[test]
fn closed_items_do_not_dilute_the_missing_limit() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    add_item(&db, "i-closed", true, true);
    let ids: Vec<String> = (1..=4)
        .map(|n| add_file(&db, &env.dir, n, if n == 4 { "i-closed" } else { "i-open" }, 3))
        .collect();
    ids.iter().for_each(|id| std::fs::remove_file(env.dir.join(id)).unwrap());
    let report = sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(row_ids(&db), ids, "каталог пуст, строки живых вложений удалены");
    assert_eq!((report.expired, report.suspicious), (0, Some(3)), "report: {report:?}");
}

#[test]
fn new_upload_does_not_open_the_orphan_file_limit() {
    for age in [0, 3] {
        let env = setup_env(&[]);
        let db = temp_db();
        add_item(&db, "i-open", true, false);
        let mut ids: Vec<String> = (1..=3).map(fid).collect();
        ids.iter().for_each(|id| old_file(&env.dir, id));
        ids.push(add_file(&db, &env.dir, 4, "i-open", age));
        if age == 0 {
            std::fs::write(env.dir.join(&ids[3]), b"x").unwrap();
        }
        sweep::sweep_files(&store_of(&db), now_ms());
        assert_eq!(on_disk(&env.dir, &ids), 4, "возраст загрузки {age} сут.: файлы чужой базы удалены");
    }
}

#[test]
fn new_upload_does_not_open_the_rows_without_item_limit() {
    for age in [0, 3] {
        let env = setup_env(&[]);
        let db = temp_db();
        add_item(&db, "i-open", true, false);
        let mut ids: Vec<String> = (1..=3).map(|n| add_file(&db, &env.dir, n, "i-gone", 3)).collect();
        ids.push(add_file(&db, &env.dir, 4, "i-open", age));
        sweep::sweep_files(&store_of(&db), now_ms());
        assert_eq!(row_ids(&db), ids, "возраст загрузки {age} сут.: строки удалены");
        assert_eq!(on_disk(&env.dir, &ids), 4);
    }
}

#[test]
fn single_missing_file_drops_only_its_row() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    let ids: Vec<String> = (1..=2).map(|n| add_file(&db, &env.dir, n, "i-open", 3)).collect();
    std::fs::remove_file(env.dir.join(&ids[1])).unwrap();
    let report = sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(report.orphan_rows, 1, "report: {report:?}");
    assert_eq!(row_ids(&db), ids[..1].to_vec());
    assert_eq!(on_disk(&env.dir, &ids[..1]), 1);
}

#[test]
fn fresh_row_without_item_waits_a_day() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    add_file(&db, &env.dir, 1, "i-open", 3);
    let fresh = add_file(&db, &env.dir, 2, "i-later", 0);
    sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!(on_disk(&env.dir, &[fresh]), 1, "свежая загрузка удалена раньше пункта");
}

#[test]
fn usual_orphans_are_still_removed() {
    let env = setup_env(&[]);
    let db = temp_db();
    add_item(&db, "i-open", true, false);
    let live = add_file(&db, &env.dir, 1, "i-open", 3);
    let gone = add_file(&db, &env.dir, 2, "i-gone", 3);
    let orphan = fid(9);
    old_file(&env.dir, &orphan);
    let report = sweep::sweep_files(&store_of(&db), now_ms());
    assert_eq!((report.orphan_rows, report.orphan_files), (1, 1), "report: {report:?}");
    assert_eq!(on_disk(&env.dir, &[gone, orphan]), 0);
    assert_eq!(on_disk(&env.dir, std::slice::from_ref(&live)), 1);
    assert_eq!(row_ids(&db), vec![live]);
}

#[test]
fn last_sweep_records_refusal_without_file_names() {
    let env = setup_env(&[]);
    let db = temp_db();
    exec(&db, "create table settings (key text primary key, value text not null, updated_at integer not null default 0);");
    add_item(&db, "i-open", true, false);
    let ids: Vec<String> = (1..=3).map(|n| add_file(&db, &env.dir, n, "i-open", 3)).collect();
    for id in &ids {
        std::fs::remove_file(env.dir.join(id)).unwrap();
    }
    let store = store_of(&db);
    let now = now_ms();
    let report = sweep::sweep_files(&store, now);
    assert_eq!(report.suspicious, Some(3));
    assert!(report.refusal.as_deref().unwrap_or_default().contains("нет файла на диске"));
    sweep::record_last_sweep(&store, now, &report);
    let last = sweep::last_sweep(&store).unwrap();
    assert_eq!(last["refused"], true);
    assert_eq!(last["at"], now);
    assert_eq!(last["suspicious"], 3);
    let text = last.to_string();
    for id in &ids {
        assert!(!text.contains(id), "имя файла в итоге уборки: {text}");
    }
    assert!(!text.contains("a.png"), "имя файла в итоге уборки: {text}");
    assert!(!text.contains("Задача"), "текст пункта в итоге уборки: {text}");
}

#[test]
fn last_sweep_marks_usual_sweep_as_not_refused() {
    let env = setup_env(&[]);
    let db = temp_db();
    exec(&db, "create table settings (key text primary key, value text not null, updated_at integer not null default 0);");
    add_item(&db, "i-open", true, false);
    add_file(&db, &env.dir, 1, "i-open", 3);
    let orphan = fid(9);
    old_file(&env.dir, &orphan);
    let store = store_of(&db);
    let report = sweep::sweep_files(&store, now_ms());
    assert!(report.refusal.is_none());
    assert_eq!(report.orphan_files, 1);
    sweep::record_last_sweep(&store, now_ms(), &report);
    let last = sweep::last_sweep(&store).unwrap();
    assert_eq!(last["refused"], false);
    assert_eq!(last["orphanFiles"], 1);
    assert!(last["reason"].is_null());
}
