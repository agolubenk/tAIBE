/**
 * Сырой доступ к хранилищам очереди по обе стороны (SQLite консоли и Postgres досок) для зеркала, сверки и копии
 * (TB-28, §5.3–5.4). Обычные чтения и записи идут через drizzle (qstore.ts); здесь — строки как есть, с одинаковыми
 * именами колонок: время в мс, data_json — сырые байты.
 */
import { getRawClient } from '../db/client'
import { getPgPool } from '../db/pg-client'
import { OQ_LOCK_KEY } from './qstore'

export type Side = 'sqlite' | 'pg'

export interface RawDoc {
  collection: string
  id: string
  dataJson: string
  version: number
  createdAt: number
  updatedAt: number
  updatedBy: string
  product: string
}

export interface RawEvent {
  id: number
  at: number
  actor: string
  collection: string
  docId: string
  action: string
  beforeJson: string | null
  afterJson: string | null
  product: string | null
}

export interface RawFile {
  id: string
  itemId: string
  name: string
  kind: string
  mime: string
  size: number
  sha256: string
  createdAt: number
  createdBy: string
  deletedAt: number | null
  deletedReason: string | null
}

export type RawRow = Record<string, unknown>

export function tableName(side: Side, table: 'docs' | 'events' | 'files'): string {
  return side === 'pg' ? `oq.${table}` : `oq_${table}`
}

const placeholders = (side: Side, n: number): string =>
  Array.from({ length: n }, (_, i) => (side === 'pg' ? `$${i + 1}` : '?')).join(', ')

export async function rawQuery(side: Side, text: string, args: unknown[] = []): Promise<RawRow[]> {
  if (side === 'pg') {
    const res = await getPgPool().query(text, args)
    return res.rows as RawRow[]
  }
  const res = await getRawClient().execute({ sql: text, args: args as never[] })
  return res.rows.map((r) => ({ ...r })) as RawRow[]
}

export async function rawExec(side: Side, text: string, args: unknown[] = []): Promise<number> {
  if (side === 'pg') {
    const res = await getPgPool().query(text, args)
    return res.rowCount ?? 0
  }
  const res = await getRawClient().execute({ sql: text, args: args as never[] })
  return Number(res.rowsAffected ?? 0)
}

function toDoc(r: RawRow): RawDoc {
  return {
    collection: String(r.collection),
    id: String(r.id),
    dataJson: String(r.data_json),
    version: Number(r.version),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    updatedBy: String(r.updated_by),
    product: String(r.product),
  }
}

function toEvent(r: RawRow): RawEvent {
  return {
    id: Number(r.id),
    at: Number(r.at),
    actor: String(r.actor),
    collection: String(r.collection),
    docId: String(r.doc_id),
    action: String(r.action),
    beforeJson: r.before_json === null || r.before_json === undefined ? null : String(r.before_json),
    afterJson: r.after_json === null || r.after_json === undefined ? null : String(r.after_json),
    product: r.product === null || r.product === undefined ? null : String(r.product),
  }
}

function toFile(r: RawRow): RawFile {
  return {
    id: String(r.id),
    itemId: String(r.item_id),
    name: String(r.name),
    kind: String(r.kind),
    mime: String(r.mime),
    size: Number(r.size),
    sha256: String(r.sha256),
    createdAt: Number(r.created_at),
    createdBy: String(r.created_by),
    deletedAt: r.deleted_at === null || r.deleted_at === undefined ? null : Number(r.deleted_at),
    deletedReason: r.deleted_reason === null || r.deleted_reason === undefined ? null : String(r.deleted_reason),
  }
}

export async function readDoc(side: Side, collection: string, id: string): Promise<RawDoc | null> {
  const rows = await rawQuery(side, `SELECT * FROM ${tableName(side, 'docs')} WHERE collection = ${placeholders(side, 1)} AND id = ${side === 'pg' ? '$2' : '?'}`, [collection, id])
  return rows[0] ? toDoc(rows[0]) : null
}

export async function readDocs(side: Side): Promise<RawDoc[]> {
  return (await rawQuery(side, `SELECT * FROM ${tableName(side, 'docs')}`)).map(toDoc)
}

export async function readEventsAfter(side: Side, afterId: number, limit: number): Promise<RawEvent[]> {
  return (
    await rawQuery(side, `SELECT * FROM ${tableName(side, 'events')} WHERE id > ${placeholders(side, 1)} ORDER BY id ASC LIMIT ${side === 'pg' ? '$2' : '?'}`, [afterId, limit])
  ).map(toEvent)
}

export async function readAllEvents(side: Side): Promise<RawEvent[]> {
  return (await rawQuery(side, `SELECT * FROM ${tableName(side, 'events')} ORDER BY id ASC`)).map(toEvent)
}

export async function eventRange(side: Side): Promise<{ count: number; max: number }> {
  const rows = await rawQuery(side, `SELECT count(*) AS n, coalesce(max(id), 0) AS max FROM ${tableName(side, 'events')}`)
  return { count: Number(rows[0]?.n ?? 0), max: Number(rows[0]?.max ?? 0) }
}

export async function readFiles(side: Side, ids?: string[]): Promise<RawFile[]> {
  if (ids && !ids.length) return []
  if (ids) {
    const ph = placeholders(side, ids.length)
    return (await rawQuery(side, `SELECT * FROM ${tableName(side, 'files')} WHERE id IN (${ph})`, ids)).map(toFile)
  }
  return (await rawQuery(side, `SELECT * FROM ${tableName(side, 'files')}`)).map(toFile)
}

export async function upsertDoc(side: Side, doc: RawDoc): Promise<void> {
  const t = tableName(side, 'docs')
  const ph = placeholders(side, 8)
  await rawExec(
    side,
    `INSERT INTO ${t} (collection, id, data_json, version, created_at, updated_at, updated_by, product) VALUES (${ph}) ` +
      'ON CONFLICT (collection, id) DO UPDATE SET data_json = EXCLUDED.data_json, version = EXCLUDED.version, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by, product = EXCLUDED.product',
    [doc.collection, doc.id, doc.dataJson, doc.version, doc.createdAt, doc.updatedAt, doc.updatedBy, doc.product],
  )
}

export async function deleteDocRow(side: Side, collection: string, id: string): Promise<void> {
  await rawExec(side, `DELETE FROM ${tableName(side, 'docs')} WHERE collection = ${placeholders(side, 1)} AND id = ${side === 'pg' ? '$2' : '?'}`, [collection, id])
}

export async function upsertEvent(side: Side, e: RawEvent): Promise<void> {
  const t = tableName(side, 'events')
  const ph = placeholders(side, 9)
  // Расхождение по тому же id — тоже приводим к источнику: иначе в цели навсегда останется старая строка журнала, и
  // дельта /changes пропустит изменение (адверсариальная проверка TB-28, находка 6).
  await rawExec(
    side,
    `INSERT INTO ${t} (id, at, actor, collection, doc_id, action, before_json, after_json, product) VALUES (${ph}) ` +
      'ON CONFLICT (id) DO UPDATE SET at = EXCLUDED.at, actor = EXCLUDED.actor, collection = EXCLUDED.collection, doc_id = EXCLUDED.doc_id, action = EXCLUDED.action, before_json = EXCLUDED.before_json, after_json = EXCLUDED.after_json, product = EXCLUDED.product',
    [e.id, e.at, e.actor, e.collection, e.docId, e.action, e.beforeJson, e.afterJson, e.product],
  )
}

export async function upsertFileRow(side: Side, f: RawFile): Promise<void> {
  const t = tableName(side, 'files')
  const ph = placeholders(side, 11)
  // Живой файл с той же парой (item_id, sha256) под другим id — снимаем его, а не пропускаем вставку молча: иначе
  // сверка/зеркало удалят конфликтующую строку и оставят цель без файла (адверсариальная проверка, находка 2).
  if (f.deletedAt === null) {
    await rawExec(
      side,
      `DELETE FROM ${t} WHERE item_id = ${placeholders(side, 1)} AND sha256 = ${side === 'pg' ? '$2' : '?'} AND deleted_at IS NULL AND id <> ${side === 'pg' ? '$3' : '?'}`,
      [f.itemId, f.sha256, f.id],
    )
  }
  await rawExec(
    side,
    `INSERT INTO ${t} (id, item_id, name, kind, mime, size, sha256, created_at, created_by, deleted_at, deleted_reason) VALUES (${ph}) ` +
      `ON CONFLICT (id) DO UPDATE SET item_id = EXCLUDED.item_id, name = EXCLUDED.name, kind = EXCLUDED.kind, mime = EXCLUDED.mime, size = EXCLUDED.size, sha256 = EXCLUDED.sha256, created_at = EXCLUDED.created_at, created_by = EXCLUDED.created_by, deleted_at = EXCLUDED.deleted_at, deleted_reason = EXCLUDED.deleted_reason`,
    [f.id, f.itemId, f.name, f.kind, f.mime, f.size, f.sha256, f.createdAt, f.createdBy, f.deletedAt, f.deletedReason],
  )
}

export async function deleteFileRow(side: Side, id: string): Promise<void> {
  await rawExec(side, `DELETE FROM ${tableName(side, 'files')} WHERE id = ${placeholders(side, 1)}`, [id])
}

/**
 * После копии или зеркала: последовательность событий Postgres — на max(id), иначе первая вставка даст 23505.
 * Под той же advisory-блокировкой, что и запись очереди (ревью TB-28): setval не должен пересечься с чужим INSERT.
 */
export async function setPgEventSequence(): Promise<void> {
  const client = await getPgPool().connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock($1)', [OQ_LOCK_KEY])
    // max(id) читаем уже под блокировкой: иначе между чтением и setval чужая запись успеет занять id, и setval
    // откатит последовательность назад (ревью субагента, medium).
    const range = await client.query(`SELECT count(*) AS n, coalesce(max(id), 0) AS max FROM ${tableName('pg', 'events')}`)
    const max = Number(range.rows[0]?.max ?? 0)
    const count = Number(range.rows[0]?.n ?? 0)
    await client.query(`SELECT setval('oq.events_id_seq', GREATEST($1, 1), $2)`, [max, count > 0])
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}

/** Удаляет из цели строки, которых нет в источнике (документы, события, вложения) — для полной копии. */
export async function deleteRowsNotIn(side: Side, what: 'docs' | 'events' | 'files', keep: Set<string>): Promise<number> {
  const rows =
    what === 'docs'
      ? (await readDocs(side)).map((d) => ({ key: `${d.collection}\0${d.id}`, del: () => deleteDocRow(side, d.collection, d.id) }))
      : what === 'files'
        ? (await readFiles(side)).map((f) => ({ key: f.id, del: () => deleteFileRow(side, f.id) }))
        : (await readAllEvents(side)).map((e) => ({
            key: String(e.id),
            del: () => rawExec(side, `DELETE FROM ${tableName(side, 'events')} WHERE id = ${placeholders(side, 1)}`, [e.id]),
          }))
  let removed = 0
  for (const r of rows) {
    if (keep.has(r.key)) continue
    await r.del()
    removed++
  }
  return removed
}
