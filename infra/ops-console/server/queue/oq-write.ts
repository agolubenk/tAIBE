/**
 * Один путь записи очереди задач (TB-153, docs/specs/owner-queue-move.md §5.3 п. 1): всё, что пишет в oq_docs,
 * oq_events и oq_files, идёт через oqWrite — одна транзакция и одно время на неё. Время и все значения, которые схема
 * держит как DEFAULT, ставит этот модуль: после переезда в Postgres (шаги 2–4 спеки) два хранилища должны получить
 * одинаковые строки, а DEFAULT каждой БД дал бы своё время. Сюда же встанут блокировка Postgres и зеркало.
 * Запись в эти таблицы мимо модуля ловит tests/queue-one-writer.test.ts.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { OpsDb } from '../db/client'
import { oqDocs, oqFiles } from '../db/schema'
import { advisoryLock, hasMirror, isPgPrimary, qDocs, qEvents, qFiles, qTable, queueDb } from './qstore'
import { kickMirror, mirrorFiles } from './oq-mirror'
import { publishQueueChanged, type QueueChanged } from './events'

export type OqTx = Parameters<Parameters<OpsDb['transaction']>[0]>[0]
export type OqDocRow = typeof oqDocs.$inferSelect
/** Строка документа без времени: createdAt и updatedAt ставит путь записи. */
export type NewOqDoc = Pick<OqDocRow, 'collection' | 'id' | 'dataJson' | 'version' | 'updatedBy' | 'product'>
export type DocUpdate = Pick<OqDocRow, 'version' | 'updatedBy'> & Partial<Pick<OqDocRow, 'dataJson' | 'product'>>
export interface OqEvent {
  actor: string
  collection: string
  docId: string
  action: string
  beforeJson?: string | null
  afterJson?: string | null
  /** null — событие не документа (деплой); история читает NULL как продукт по умолчанию. */
  product: string | null
}
/** Строка вложения без времени и надгробия: created_at ставит путь записи. */
export type NewOqFile = Omit<typeof oqFiles.$inferInsert, 'createdAt' | 'deletedAt' | 'deletedReason'>

export interface OqWriter {
  /** Одно время на транзакцию: документ, его событие и вложение получают одну метку. */
  readonly now: Date
  /** Чтения внутри транзакции (снаружи они не видят её записей). Запись — только методами ниже. */
  readonly tx: OqTx
  doc(collection: string, id: string): Promise<OqDocRow | undefined>
  insertDoc(row: NewOqDoc): Promise<void>
  updateDoc(collection: string, id: string, set: DocUpdate): Promise<void>
  deleteDoc(collection: string, id: string): Promise<void>
  event(...events: OqEvent[]): Promise<void>
  /** Вставка вложения, если пункт и общий потолок вмещают его, и такого файла в пункте ещё нет; true — вставлено. */
  insertFileIfRoom(row: NewOqFile, limits: { maxPerItem: number; capBytes: number }): Promise<boolean>
  /** Надгробие по сроку хранения. Время — у уборки: она решает, когда истёк срок (тесты подставляют своё). */
  expireFiles(ids: string[], at: Date): Promise<void>
  /** Удаляет строки вложений; возвращает их id — файлы на диске удаляет вызывающий после коммита. */
  deleteFiles(where: { ids: string[] } | { itemId: string }): Promise<string[]>
  /** Строки вложений, изменённые этой транзакцией: после коммита их копирует зеркало (§5.3). */
  readonly touchedFiles: Set<string>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const docKey = (t: any, collection: string, id: string) => and(eq(t.collection, collection), eq(t.id, id))

function writer(tx: OqTx, now: Date, onDoc: (collection: string, id: string) => void): OqWriter {
  const docs = qDocs()
  const events = qEvents()
  const files = qFiles()
  const touchedFiles = new Set<string>()
  const table = sql.raw(qTable('files'))
  const pg = isPgPrimary()
  return {
    now,
    tx,
    touchedFiles,
    doc: (collection, id) => (tx as { query: { oqDocs: { findFirst: (a: unknown) => Promise<OqDocRow | undefined> } } }).query.oqDocs.findFirst({ where: docKey(docs, collection, id) }),
    async insertDoc(row) {
      await tx.insert(docs).values({ ...row, createdAt: now, updatedAt: now })
      onDoc(row.collection, row.id)
    },
    async updateDoc(collection, id, set) {
      await tx
        .update(docs)
        .set({ ...set, updatedAt: now })
        .where(docKey(docs, collection, id))
      onDoc(collection, id)
    },
    async deleteDoc(collection, id) {
      await tx.delete(docs).where(docKey(docs, collection, id))
      onDoc(collection, id)
    },
    async event(...list) {
      if (!list.length) return
      await tx
        .insert(events)
        .values(list.map((e) => ({ ...e, at: now, beforeJson: e.beforeJson ?? null, afterJson: e.afterJson ?? null })))
    },
    async insertFileIfRoom(row, limits) {
      // Лимит на пункт и общий потолок — в том же INSERT … SELECT, что и вставка (линза GLM #313): проверка и запись не
      // расходятся. Тот же файл в том же пункте — DO NOTHING, вызывающий вернёт прежнюю строку.
      const stmt = sql`
        INSERT INTO ${table} (id, item_id, name, kind, mime, size, sha256, created_at, created_by)
        SELECT ${row.id}, ${row.itemId}, ${row.name}, ${row.kind}, ${row.mime}, ${row.size}, ${row.sha256}, ${now.getTime()}, ${row.createdBy}
        WHERE (SELECT count(*) FROM ${table} WHERE item_id = ${row.itemId} AND deleted_at IS NULL) < ${limits.maxPerItem}
          AND (SELECT coalesce(sum(size), 0) FROM ${table} WHERE deleted_at IS NULL) + ${row.size} <= ${limits.capBytes}
        ON CONFLICT (item_id, sha256) WHERE deleted_at IS NULL DO NOTHING`
      const res = pg
        ? ((await (tx as unknown as { execute: (q: typeof stmt) => Promise<{ rowCount: number | null }> }).execute(stmt)).rowCount ?? 0)
        : ((await tx.run(stmt)).rowsAffected ?? 0)
      if (res > 0) touchedFiles.add(row.id)
      return res > 0
    },
    async expireFiles(ids, at) {
      if (!ids.length) return
      for (const id of ids) touchedFiles.add(id)
      await tx.update(files).set({ deletedAt: at, deletedReason: 'retention' }).where(inArray(files.id, ids))
    },
    async deleteFiles(where) {
      if ('ids' in where && !where.ids.length) return []
      const cond = 'ids' in where ? inArray(files.id, where.ids) : eq(files.itemId, where.itemId)
      const res = await tx.delete(files).where(cond).returning({ id: files.id })
      for (const r of res) touchedFiles.add(r.id)
      return res.map((r) => r.id)
    },
  }
}

/**
 * Единственная пишущая транзакция очереди. Время берётся уже внутри транзакции, то есть после шлюза записи
 * (db/write-gate.ts), а не до ожидания в нём. Внутри fn читать через w.tx или w.doc: чтение через getDb() не видит
 * записей этой транзакции, а запись через getDb() ждала бы шлюз, занятый ею же.
 */
export async function oqWrite<T>(fn: (w: OqWriter) => Promise<T>): Promise<T> {
  let touched: Set<string> = new Set()
  const changed = new Map<string, QueueChanged>()
  const result = await queueDb().transaction(async (tx) => {
    // Postgres: одна запись за раз, как шлюз SQLite (§5.3 п. 2). Блокировка — первый оператор транзакции.
    if (isPgPrimary()) await advisoryLock(tx as unknown as { execute: (q: ReturnType<typeof sql>) => Promise<unknown> })
    const w = writer(tx, new Date(), (collection, id) => changed.set(`${collection}\u0000${id}`, { collection, id }))
    touched = w.touchedFiles
    return fn(w)
  })
  if (changed.size) publishQueueChanged([...changed.values()])
  if (touched.size) await mirrorFiles([...touched])
  if (hasMirror()) void kickMirror()
  return result
}
