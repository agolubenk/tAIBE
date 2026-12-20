"""Модуль `mem` (C-3): `~/.claude-mem/claude-mem.db` только на чтение — как прокси TB-113
(`boards/deploy/vps/mac/card-memory-db.mjs`). URI `file:…?mode=ro` без `immutable=1`: при живом писателе он даёт
несогласованное чтение. Соединение — `PRAGMA query_only=1`, тайм-аут блокировки 0,5 с (`sqlite3.connect(timeout=0.5)`;
это ожидание блокировки, а не длительность запроса — длительность держат окно `LIMIT` и дедлайн R-7). Перед первым
запросом сверяются колонки, как `schemaFits` прокси. Поиск FTS5 — только по формам ключей TB-113
(`memory-keys.ts`: id карточки, ключ доски, id пункта очереди), фраза в кавычках. Запись невозможна на обоих
уровнях: `mode=ro` и `query_only` (AC-4).

Второе чтение — список work state (`work_state_entries`): рецепт `brief` читает его сам, и агенту не нужен
полный `work_state_read` (спека, «Не входит»)."""
import json
import os
import re
import sqlite3
import urllib.parse

from . import SourceDown

DEFAULT_DB = os.path.join(os.path.expanduser("~"), ".claude-mem", "claude-mem.db")
LOCK_TIMEOUT = 0.5
WINDOW = 501          # на одну больше, чем показываем: 501 совпадение значит «больше 500» (как прокси)
COUNT_CAP = WINDOW - 1
LATEST = 5
TITLE_MAX = 120
FTS_COLUMNS = ["title", "subtitle", "narrative", "text", "facts", "concepts"]
OBSERVATION_COLUMNS = ["id", "title", "project", "created_at", "created_at_epoch"]
WORK_STATE_COLUMNS = ["project", "list_name", "fields", "created_at", "created_at_epoch"]
KEY_FORMS = [
    ("id", re.compile(r"^[a-z0-9]{24}$")),
    ("key", re.compile(r"^[A-Z][A-Z0-9]{0,9}-[0-9]{1,6}$")),
    ("queue", re.compile(r"^(?=.{3,64}$)[a-z][a-z0-9]*(?:-[a-z0-9]+){1,7}$")),
]


def key_form(key):
    """Форма ключа TB-113 или None: другой текст не ищется — поиск не превращается в свободный по памяти."""
    for form, rx in KEY_FORMS:
        if rx.fullmatch(key or ""):
            return form
    return None


def connect(path=DEFAULT_DB, timeout=LOCK_TIMEOUT):
    """Соединение только на чтение. Нет файла — SourceDown одной строкой (R-7)."""
    p = os.path.abspath(os.path.expanduser(path))
    uri = "file:" + urllib.parse.quote(p) + "?mode=ro"
    try:
        db = sqlite3.connect(uri, uri=True, timeout=timeout)
        db.execute("PRAGMA query_only=1")
        return db
    except sqlite3.Error as e:
        raise _down(e) from None


def _down(e):
    """Ошибка SQLite → SourceDown одной строкой: блокировка / нет базы / схема (R-7)."""
    msg = str(e)
    if "unable to open" in msg:
        return SourceDown("mem", "нет базы claude-mem")
    if "locked" in msg or "busy" in msg:
        return SourceDown("mem", "блокировка базы (0,5 с)")
    return SourceDown("mem", "схема изменилась")


def _columns(db, table):
    return [r[0] for r in db.execute("SELECT name FROM pragma_table_info(?)", (table,)).fetchall()]


def _fits(db, table, columns):
    """Нужные колонки на месте (дополнительные — совместимы; исчезнувшие — «схема изменилась»)."""
    got = _columns(db, table)
    return all(c in got for c in columns)


def schema_fits(db):
    """Сверка перед первым запросом, как `schemaFits` прокси: claude-mem меняет схему между версиями — неожиданное
    это «схема изменилась», а не неверный ответ. False — не исключение: вызывающий решает."""
    try:
        mode = db.execute("PRAGMA journal_mode").fetchone()
        if not mode or str(mode[0]).lower() != "wal":
            return False
        if not _fits(db, "observations_fts", FTS_COLUMNS) or not _fits(db, "observations", OBSERVATION_COLUMNS):
            return False
        db.execute('SELECT rowid FROM observations_fts WHERE observations_fts MATCH \'"probe"\' LIMIT 1')
        db.execute("SELECT %s FROM observations LIMIT 1" % ", ".join(OBSERVATION_COLUMNS))
        return True
    except sqlite3.Error:
        return False


def _clip(title):
    """Обрезка целыми словами (как `clip` прокси): половина токена прошла бы маскировку секретов API."""
    if title is None:
        return None
    title = str(title)
    if len(title) <= TITLE_MAX:
        return title
    head = title[:TITLE_MAX - 1]
    whole = head[:-1] if head and head[-1].isspace() else re.sub(r"\S+$", "", head)
    return whole.rstrip() + "…"


# Кандидаты — свежие 501 совпадение по rowid (как CANDIDATES прокси); показ — 5 новых по created_at_epoch.
_CANDIDATES = f"SELECT rowid AS id FROM observations_fts WHERE observations_fts MATCH ? ORDER BY rowid DESC LIMIT {WINDOW}"
_LATEST = (f"SELECT o.id, o.title, o.project, o.created_at FROM observations o JOIN ({_CANDIDATES}) c "
           f"ON o.id = c.id ORDER BY o.created_at_epoch DESC LIMIT {LATEST}")


def search(keys_, path=DEFAULT_DB, timeout=LOCK_TIMEOUT):
    """По одному точному ключу за раз: `{key, matchedOn, count (≤ 500), capped, latest}` — счёт и только заголовки,
    никогда тела наблюдений. Ключ не формы TB-113 — ValueError (ошибка вызывающего, не источника)."""
    parsed = []
    for k in keys_ if isinstance(keys_, (list, tuple)) else [keys_]:
        form = key_form(k)
        if form is None:
            raise ValueError(f"mem: не ключ TB-113 (id карточки, ключ доски, id пункта): {str(k)[:40]!r}")
        parsed.append((str(k), form))
    db = connect(path, timeout)
    try:
        if not schema_fits(db):
            raise SourceDown("mem", "схема изменилась")
        out = []
        for k, form in parsed:
            phrase = '"' + k + '"'   # формы ключей — только буквы, цифры и дефис: кавычку вставить нельзя
            n = db.execute(f"SELECT count(*) FROM ({_CANDIDATES})", (phrase,)).fetchone()[0]
            latest = [{"id": r[0], "title": _clip(r[1]), "project": r[2], "createdAt": r[3]}
                      for r in db.execute(_LATEST, (phrase,)).fetchall()]
            out.append({"key": k, "matchedOn": form, "count": min(n, COUNT_CAP), "capped": n > COUNT_CAP,
                        "latest": latest})
        return out
    except sqlite3.Error as e:
        raise _down(e) from None
    finally:
        db.close()


def _fields(raw):
    """Поля записи work state: JSON-объект строк; что-то другое — ключ `_text` с началом сырого текста."""
    try:
        got = json.loads(raw) if isinstance(raw, str) else None
        if isinstance(got, dict):
            return {str(k): v if isinstance(v, (str, int, float, bool)) else json.dumps(v, ensure_ascii=False)
                    for k, v in got.items()}
    except ValueError:
        pass
    return {"_text": str(raw or "")[:200]}


def work_state(list_name, *, path=DEFAULT_DB, timeout=LOCK_TIMEOUT, limit=6):
    """Последние записи списка work state, новые сверху: `[{project, createdAt, fields}]`. Эхо `work_state_write`,
    прочитанное напрямую — вместо полного `work_state_read`."""
    if not isinstance(list_name, str) or not 1 <= len(list_name) <= 200:
        raise ValueError(f"mem: имя списка work state 1–200 знаков: {str(list_name)[:40]!r}")
    db = connect(path, timeout)
    try:
        if not _fits(db, "work_state_entries", WORK_STATE_COLUMNS):
            raise SourceDown("mem", "схема изменилась")
        rows = db.execute(
            "SELECT project, fields, created_at FROM work_state_entries WHERE list_name = ? "
            "ORDER BY created_at_epoch DESC, rowid DESC LIMIT ?", (list_name, limit)).fetchall()
        return [{"project": r[0], "createdAt": r[2], "fields": _fields(r[1])} for r in rows]
    except sqlite3.Error as e:
        raise _down(e) from None
    finally:
        db.close()
