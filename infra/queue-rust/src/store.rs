//! Хранилище очереди: SQLite (как раньше) или Postgres схемы `oq` по `OQ_STORE=pg|dual-pg`.
//! Токены и справочник продуктов всегда читаются из SQLite консоли (`OQ_DB_PATH`), как в qstore.ts.

use crate::write::WriteError;
use postgres::{Client, NoTls};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::time::Duration;

pub const OQ_LOCK_KEY: i64 = 73728000000028;

#[derive(Clone, Debug)]
pub enum Backend {
    Sqlite(String),
    Pg(String),
}

#[derive(Clone, Debug)]
pub struct Store {
    pub backend: Backend,
    pub token_db: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Vis {
    All,
    Of(Vec<String>),
}

impl Vis {
    pub fn can_see(&self, product: &str) -> bool {
        match self {
            Vis::All => true,
            Vis::Of(list) => list.iter().any(|p| p == product),
        }
    }
    pub fn key(&self) -> String {
        match self {
            Vis::All => "*".into(),
            Vis::Of(list) => {
                let mut v = list.clone();
                v.sort();
                v.join(",")
            }
        }
    }
    pub fn is_empty(&self) -> bool {
        matches!(self, Vis::Of(l) if l.is_empty())
    }
}

impl Store {
    pub fn from_env() -> Result<Store, String> {
        let db = std::env::var("OQ_DB_PATH").unwrap_or_else(|_| "data/ops.db".into());
        let mode = std::env::var("OQ_STORE").unwrap_or_else(|_| "sqlite".into());
        let backend = match mode.as_str() {
            "pg" | "dual-pg" => {
                let url = std::env::var("OQ_PG_URL")
                    .ok()
                    .filter(|u| !u.trim().is_empty())
                    .ok_or_else(|| format!("OQ_STORE={mode}, но OQ_PG_URL не задан"))?;
                Backend::Pg(url)
            }
            "sqlite" | "dual-sqlite" => Backend::Sqlite(db.clone()),
            other => return Err(format!("OQ_STORE={other}: допустимо sqlite, dual-sqlite, dual-pg, pg")),
        };
        Ok(Store { backend, token_db: db })
    }

    pub fn is_pg(&self) -> bool {
        matches!(self.backend, Backend::Pg(_))
    }

    pub fn sqlite_path(&self) -> Option<&str> {
        match &self.backend {
            Backend::Sqlite(p) => Some(p),
            Backend::Pg(_) => None,
        }
    }

    pub fn connect(&self) -> Result<Conn, WriteError> {
        match &self.backend {
            Backend::Sqlite(p) => Conn::sqlite(p, false),
            Backend::Pg(url) => Conn::pg(url),
        }
    }

    pub fn connect_ro(&self) -> Result<Conn, WriteError> {
        match &self.backend {
            Backend::Sqlite(p) => Conn::sqlite(p, true),
            Backend::Pg(url) => Conn::pg(url),
        }
    }

    pub fn sqlite_token_conn(&self) -> Result<Connection, String> {
        Connection::open_with_flags(
            &self.token_db,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
        )
        .map_err(|e| format!("db: {e}"))
    }

    pub fn list_products(&self) -> Vec<String> {
        match self.sqlite_token_conn() {
            Ok(conn) => conn
                .prepare("select slug from oq_products order by slug")
                .ok()
                .and_then(|mut stmt| {
                    stmt.query_map([], |r| r.get::<_, String>(0))
                        .ok()
                        .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct DocRow {
    pub data_json: String,
    pub version: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub product: String,
}

pub enum Conn {
    Sqlite { conn: Connection, tx: bool },
    Pg { client: Client, tx: bool },
}

impl Conn {
    pub fn sqlite(path: &str, read_only: bool) -> Result<Conn, WriteError> {
        let conn = if read_only {
            Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
            )
        } else {
            Connection::open(path)
        }
        .map_err(|e| WriteError::internal(format!("db: {e}")))?;
        if !read_only {
            conn.busy_timeout(Duration::from_millis(5000))
                .map_err(|e| WriteError::internal(format!("db: {e}")))?;
        }
        Ok(Conn::Sqlite { conn, tx: false })
    }

    pub fn pg(url: &str) -> Result<Conn, WriteError> {
        let client = Client::connect(url, NoTls)
            .map_err(|e| WriteError::internal(format!("pg: {e}")))?;
        Ok(Conn::Pg { client, tx: false })
    }

    pub fn is_pg(&self) -> bool {
        matches!(self, Conn::Pg { .. })
    }

    pub fn begin(&mut self) -> Result<(), WriteError> {
        match self {
            Conn::Sqlite { conn, tx } => {
                conn.execute_batch("BEGIN IMMEDIATE")
                    .map_err(|e| WriteError::internal(format!("db: {e}")))?;
                *tx = true;
                Ok(())
            }
            Conn::Pg { client, tx } => {
                client
                    .batch_execute("BEGIN")
                    .map_err(|e| WriteError::internal(format!("pg: {e}")))?;
                // Одна запись за раз в Postgres — как шлюз SQLite (qstore.ts: OQ_LOCK_KEY).
                client
                    .execute("SELECT pg_advisory_xact_lock($1)", &[&OQ_LOCK_KEY])
                    .map_err(|e| WriteError::internal(format!("pg: {e}")))?;
                *tx = true;
                Ok(())
            }
        }
    }

    pub fn commit(&mut self) -> Result<(), WriteError> {
        match self {
            Conn::Sqlite { conn, tx } => {
                conn.execute_batch("COMMIT")
                    .map_err(|e| WriteError::internal(format!("db: {e}")))?;
                *tx = false;
                Ok(())
            }
            Conn::Pg { client, tx } => {
                client
                    .batch_execute("COMMIT")
                    .map_err(|e| WriteError::internal(format!("pg: {e}")))?;
                *tx = false;
                Ok(())
            }
        }
    }

    pub fn rollback(&mut self) {
        match self {
            Conn::Sqlite { conn, tx } => {
                let _ = conn.execute_batch("ROLLBACK");
                *tx = false;
            }
            Conn::Pg { client, tx } => {
                let _ = client.batch_execute("ROLLBACK");
                *tx = false;
            }
        }
    }

    pub fn doc(&mut self, collection: &str, id: &str) -> Result<Option<DocRow>, WriteError> {
        match self {
            Conn::Sqlite { conn, .. } => {
                let mut stmt = conn
                    .prepare("select data_json, version, created_at, updated_at, product from oq_docs where collection = ?1 and id = ?2 limit 1")
                    .map_err(|e| WriteError::internal(format!("db: {e}")))?;
                let row = stmt
                    .query_row([collection, id], |r| {
                        Ok(DocRow {
                            data_json: r.get(0)?,
                            version: r.get(1)?,
                            created_at: r.get(2)?,
                            updated_at: r.get(3)?,
                            product: r.get(4)?,
                        })
                    })
                    .ok();
                Ok(row)
            }
            Conn::Pg { client, .. } => {
                let rows = client
                    .query(
                        "select data_json, version, created_at, updated_at, product from oq.docs where collection = $1 and id = $2 limit 1",
                        &[&collection, &id],
                    )
                    .map_err(|e| WriteError::internal(format!("pg: {e}")))?;
                Ok(rows.first().map(|r| DocRow {
                    data_json: r.get(0),
                    version: r.get::<_, i32>(1) as i64,
                    created_at: r.get(2),
                    updated_at: r.get(3),
                    product: r.get(4),
                }))
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn insert_doc(
        &mut self,
        collection: &str,
        id: &str,
        data_json: &str,
        version: i64,
        created_at: i64,
        now: i64,
        updated_by: &str,
        product: &str,
    ) -> Result<(), WriteError> {
        let err = |e: String| WriteError::internal(format!("db: {e}"));
        match self {
            Conn::Sqlite { conn, .. } => conn
                .execute(
                    "insert into oq_docs(collection, id, data_json, version, created_at, updated_at, updated_by, product) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    rusqlite::params![collection, id, data_json, version, created_at, now, updated_by, product],
                )
                .map(|_| ())
                .map_err(|e| err(e.to_string())),
            Conn::Pg { client, .. } => {
                let version = version as i32;
                client
                    .execute(
                        "insert into oq.docs(collection, id, data_json, version, created_at, updated_at, updated_by, product) values ($1, $2, $3, $4, $5, $6, $7, $8)",
                        &[&collection, &id, &data_json, &version, &created_at, &now, &updated_by, &product],
                    )
            }
                .map(|_| ())
                .map_err(|e| err(e.to_string())),
        }
    }

    pub fn update_doc(
        &mut self,
        collection: &str,
        id: &str,
        data_json: &str,
        version: i64,
        now: i64,
        updated_by: &str,
        product: Option<&str>,
    ) -> Result<(), WriteError> {
        let err = |e: String| WriteError::internal(format!("db: {e}"));
        match self {
            Conn::Sqlite { conn, .. } => {
                if let Some(prod) = product {
                    conn.execute(
                        "update oq_docs set data_json = ?1, version = ?2, updated_at = ?3, updated_by = ?4, product = ?5 where collection = ?6 and id = ?7",
                        rusqlite::params![data_json, version, now, updated_by, prod, collection, id],
                    )
                } else {
                    conn.execute(
                        "update oq_docs set data_json = ?1, version = ?2, updated_at = ?3, updated_by = ?4 where collection = ?5 and id = ?6",
                        rusqlite::params![data_json, version, now, updated_by, collection, id],
                    )
                }
                .map(|_| ())
                .map_err(|e| err(e.to_string()))
            }
            Conn::Pg { client, .. } => {
                let version = version as i32;
                if let Some(prod) = product {
                    client.execute(
                        "update oq.docs set data_json = $1, version = $2, updated_at = $3, updated_by = $4, product = $5 where collection = $6 and id = $7",
                        &[&data_json, &version, &now, &updated_by, &prod, &collection, &id],
                    )
                } else {
                    client.execute(
                        "update oq.docs set data_json = $1, version = $2, updated_at = $3, updated_by = $4 where collection = $5 and id = $6",
                        &[&data_json, &version, &now, &updated_by, &collection, &id],
                    )
                }
                .map(|_| ())
                .map_err(|e| err(e.to_string()))
            }
        }
    }

    pub fn delete_doc_row(&mut self, collection: &str, id: &str) -> Result<(), WriteError> {
        let err = |e: String| WriteError::internal(format!("db: {e}"));
        match self {
            Conn::Sqlite { conn, .. } => conn
                .execute(
                    "delete from oq_docs where collection = ?1 and id = ?2",
                    rusqlite::params![collection, id],
                )
                .map(|_| ())
                .map_err(|e| err(e.to_string())),
            Conn::Pg { client, .. } => client
                .execute(
                    "delete from oq.docs where collection = $1 and id = $2",
                    &[&collection, &id],
                )
                .map(|_| ())
                .map_err(|e| err(e.to_string())),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn insert_event(
        &mut self,
        now: i64,
        actor: &str,
        collection: &str,
        doc_id: &str,
        action: &str,
        before_json: Option<&str>,
        after_json: Option<&str>,
        product: Option<&str>,
    ) -> Result<(), WriteError> {
        let err = |e: String| WriteError::internal(format!("db: {e}"));
        match self {
            Conn::Sqlite { conn, .. } => conn
                .execute(
                    "insert into oq_events(at, actor, collection, doc_id, action, before_json, after_json, product) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    rusqlite::params![now, actor, collection, doc_id, action, before_json, after_json, product],
                )
                .map(|_| ())
                .map_err(|e| err(e.to_string())),
            Conn::Pg { client, .. } => client
                .execute(
                    "insert into oq.events(at, actor, collection, doc_id, action, before_json, after_json, product) values ($1, $2, $3, $4, $5, $6, $7, $8)",
                    &[&now, &actor, &collection, &doc_id, &action, &before_json, &after_json, &product],
                )
                .map(|_| ())
                .map_err(|e| err(e.to_string())),
        }
    }

    pub fn max_event_id(&mut self) -> Result<i64, WriteError> {
        match self {
            Conn::Sqlite { conn, .. } => conn
                .query_row("select coalesce(max(id), 0) from oq_events", [], |r| r.get(0))
                .map_err(|e| WriteError::internal(format!("db: {e}"))),
            Conn::Pg { client, .. } => {
                let row = client
                    .query_one("select coalesce(max(id), 0) from oq.events", &[])
                    .map_err(|e| WriteError::internal(format!("pg: {e}")))?;
                Ok(row.get(0))
            }
        }
    }
}

/// Документ в формате API: `data` — объект, продукт и версия рядом.
pub fn doc_json(id: &str, row: &DocRow) -> Value {
    let data: Value = serde_json::from_str(&row.data_json).unwrap_or(Value::Null);
    serde_json::json!({
        "id": id,
        "data": data,
        "version": row.version,
        "updatedAt": row.updated_at,
        "createdAt": row.created_at,
        "product": row.product,
    })
}
