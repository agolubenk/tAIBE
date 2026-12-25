/**
 * Выбор хранилища очереди владельца по режиму `OQ_STORE` (TB-28, docs/specs/owner-queue-move.md §5.3):
 *   sqlite       — SQLite консоли, как до переезда
 *   dual-sqlite  — первичное SQLite, зеркало Postgres
 *   dual-pg      — первичное Postgres, зеркало SQLite
 *   pg           — первичное Postgres, файл SQLite только для чтения
 * Чтения и записи документов, журнала и вложений идут в первичное хранилище; зеркало ведёт oq-mirror.ts.
 * Остальные таблицы консоли (токены, продукты, пользователи) всегда остаются в SQLite.
 */
import { sql, type SQL } from 'drizzle-orm'
import { getEnv, type OqStoreMode } from '../env'
import { getDb, type OpsDb } from '../db/client'
import { getPgDb } from '../db/pg-client'
import { oqDocs, oqEvents, oqFiles } from '../db/schema'
import { oqPgDocs, oqPgEvents, oqPgFiles } from '../db/schema-queue-pg'

/** Константа advisory-блокировки очереди: одна запись за раз в Postgres (как шлюз SQLite). */
export const OQ_LOCK_KEY = 73728000000028

export function oqStoreMode(): OqStoreMode {
  return getEnv().oqStore
}

/** Первичное хранилище — Postgres (dual-pg, pg). */
export function isPgPrimary(): boolean {
  const m = oqStoreMode()
  return m === 'dual-pg' || m === 'pg'
}

/** Второе хранилище для зеркала: 'pg' в dual-sqlite, 'sqlite' в dual-pg; null — зеркала нет. */
export function mirrorSide(): 'pg' | 'sqlite' | null {
  const m = oqStoreMode()
  if (m === 'dual-sqlite') return 'pg'
  if (m === 'dual-pg') return 'sqlite'
  return null
}

export function hasMirror(): boolean {
  return mirrorSide() !== null
}

/** Drizzle первичного хранилища очереди. Тип — тип SQLite-схемы: диалект задаёт сам объект базы, таблицы — ниже. */
export function queueDb(): OpsDb {
  return isPgPrimary() ? (getPgDb() as unknown as OpsDb) : getDb()
}

export function qDocs(): typeof oqDocs {
  return (isPgPrimary() ? oqPgDocs : oqDocs) as unknown as typeof oqDocs
}

export function qEvents(): typeof oqEvents {
  return (isPgPrimary() ? oqPgEvents : oqEvents) as unknown as typeof oqEvents
}

export function qFiles(): typeof oqFiles {
  return (isPgPrimary() ? oqPgFiles : oqFiles) as unknown as typeof oqFiles
}

/** Имя таблицы очереди в родном диалекте: oq_docs (SQLite) или oq.docs (Postgres). */
export function qTable(name: 'docs' | 'events' | 'files', side: 'sqlite' | 'pg' = isPgPrimary() ? 'pg' : 'sqlite'): string {
  return side === 'pg' ? `oq.${name}` : `oq_${name}`
}

/** Длина строки в байтах: SQLite — blob, Postgres — octet_length (спека §5.3, N2). */
export function dataBytes(column: typeof oqDocs.dataJson | typeof oqPgDocs.dataJson): SQL {
  return isPgPrimary() ? sql`octet_length(${column})` : sql`length(cast(${column} as blob))`
}

/** Второй ключ порядка вложений: в SQLite порядок вставки — rowid, в Postgres — id. */
export function fileTieBreaker(direction: 'asc' | 'desc' = 'asc'): SQL {
  if (isPgPrimary()) return sql`${qFiles().id} ${sql.raw(direction)}`
  return sql.raw(`rowid ${direction}`)
}

/** Advisory-блокировка записи в Postgres: первый оператор каждой транзакции (спека §5.3 п. 2). */
export function advisoryLock(tx: { execute: (q: SQL) => Promise<unknown> }): Promise<unknown> {
  return tx.execute(sql`SELECT pg_advisory_xact_lock(${OQ_LOCK_KEY})`)
}

/** Колонки схемы `oq` по миграции досок 0085 (контракт двух репозиториев, §5.2). */
export const OQ_COLUMNS: Record<'docs' | 'events' | 'files', string[]> = {
  docs: ['collection', 'id', 'data_json', 'version', 'created_at', 'updated_at', 'updated_by', 'product'],
  events: ['id', 'at', 'actor', 'collection', 'doc_id', 'action', 'before_json', 'after_json', 'product'],
  files: ['id', 'item_id', 'name', 'kind', 'mime', 'size', 'sha256', 'created_at', 'created_by', 'deleted_at', 'deleted_reason'],
}

/** Сверка колонок `oq.*` с миграцией досок: расхождение — список сообщений (пусто — совпало). */
export async function checkOqColumns(query: (text: string) => Promise<{ rows: Array<{ table_name: string; column_name: string }> }>): Promise<string[]> {
  const res = await query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'oq' AND table_name IN ('docs','events','files')",
  )
  const got: Record<string, Set<string>> = { docs: new Set(), events: new Set(), files: new Set() }
  for (const r of res.rows) got[r.table_name]?.add(r.column_name)
  const problems: string[] = []
  for (const table of ['docs', 'events', 'files'] as const) {
    const have = got[table]!
    if (have.size === 0) {
      problems.push(`oq.${table}: таблицы нет`)
      continue
    }
    const missing = OQ_COLUMNS[table].filter((c) => !have.has(c))
    const extra = [...have].filter((c) => !OQ_COLUMNS[table].includes(c))
    if (missing.length) problems.push(`oq.${table}: нет колонок ${missing.join(', ')}`)
    if (extra.length) problems.push(`oq.${table}: лишние колонки ${extra.join(', ')}`)
  }
  return problems
}
