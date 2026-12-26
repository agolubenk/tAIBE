/**
 * Дельта очереди (OPS-50; план — docs/plans/roadmap/owner-queue-multi-product.md, «Дельта вместо полной коллекции»):
 * опросчик (Нерв) получает только изменённые документы, а не всю коллекцию на каждую запись. Курсор — id журнала
 * oq_events: каждая запись документа пишет событие в той же транзакции (queue/store.ts, queue/product-change.ts),
 * журнал не чистится. Прежний список GET /db/:col не меняется.
 *
 * Порядок чтения: сначала курсор, потом документы. Запись между ними попадёт и в этот ответ, и в следующую дельту —
 * повтор идемпотентен (документ заменяется целиком, удалённый id удаляется ещё раз). SQLite пишет одной транзакцией за
 * раз, поэтому событие с меньшим id не появится в журнале позже события с большим.
 */
import { createHash } from 'node:crypto'
import { and, eq, gt, inArray, lte, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { isPgPrimary, qDocs, qEvents, queueDb } from './qstore'
import { rawQuery } from './oq-raw'
import { listDocs, type DocList } from './list'
import { DEFAULT_PRODUCT, productWhere, type Visibility } from './products'
import { parseDoc, type Collection, type Doc } from './store'

/**
 * Курсор — «<поколение базы>.<id события>»; клиент его не разбирает, а только возвращает. Поколение — короткий хэш
 * набора применённых миграций консоли (__drizzle_migrations) и, когда очередь в Postgres (TB-28, OQ_STORE=pg/dual-pg),
 * ещё и колонок схемы oq: миграции меняют oq_docs без событий журнала (0014, 0016), поэтому новая миграция меняет
 * метку и старый курсор один раз получает 410 (клиент берёт полный список). Схему oq в Postgres ведут миграции
 * досок, их меток в SQLite нет — их ловит отпечаток колонок; бэкфилл строк без смены схемы в метку не входит —
 * такая миграция досок пишет события oq.events сама. Деплой консоли без новых миграций метку не меняет —
 * курсор переживает перезапуск (OPS-70). Метка читается из базы, а не запоминается процессом: миграцию может
 * применить и другой процесс (CLI, сборка). Восстановление базы из бэкапа ловится проверкой «курсор новее журнала».
 */
export const CURSOR = /^[0-9a-z]{1,12}\.\d{1,15}$/
export async function cursorEpoch(): Promise<string> {
  const row = await getDb().get<{ h: string | null }>(sql`select group_concat(hash, '') as h from (select hash from __drizzle_migrations order by hash)`)
  const h = createHash('sha1').update(row?.h ?? '')
  if (isPgPrimary()) {
    const [pg] = await rawQuery(
      'pg',
      `select coalesce(string_agg(c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' order by c.relname, a.attname), '') as h
       from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'oq' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped`,
    )
    h.update(`|pg:${String(pg?.h ?? '')}`)
  }
  return h.digest('hex').slice(0, 10)
}
export const cursorOf = (id: number, epoch: string) => `${epoch}.${id}`

/**
 * Потолки дельты: изменённых документов (по всем запрошенным коллекциям) и событий журнала после курсора. Больше —
 * 410, клиент берёт полный список: он дешевле дельты почти на всю коллекцию, а сервер не сканирует журнал целиком.
 */
const CHANGES_LIMITS_DEFAULT = { docs: 500, events: 20_000 }
let changesLimits = CHANGES_LIMITS_DEFAULT

/** Только для тестов: маленькие потолки. null — вернуть обычные. */
export function setChangesLimitsForTests(v: Partial<typeof CHANGES_LIMITS_DEFAULT> | null): void {
  changesLimits = { ...CHANGES_LIMITS_DEFAULT, ...v }
}

export type CollectionChanges = { docs: Doc[]; removed: string[] }
export type Changes = { cursor: string; changes: Partial<Record<Collection, CollectionChanges>> }
/** Курсор не годится — причина для ответа 410. */
export type Resync = { resync: string }

/**
 * Последнее событие журнала (все коллекции и продукты); пустой журнал — 0. Входит и в тег кэша полного списка
 * (routes/queue.ts): иначе после 20 000 событий чужих продуктов кэш отдавал бы прежний курсор, а дельта от него — 410
 * по кругу (линза Контроля #623).
 */
export async function eventCursor(): Promise<number> {
  const events = qEvents()
  const [row] = await queueDb().select({ id: sql<number>`coalesce(max(${events.id}), 0)` }).from(events)
  return Number(row?.id ?? 0)
}

/** Полные списки коллекций с курсором, с которого клиент начнёт дельты. Курсор — до документов (см. шапку). */
export async function listsWithCursor(cols: readonly Collection[], products: Visibility): Promise<{ cursor: string; lists: Partial<Record<Collection, DocList>> }> {
  const cursor = cursorOf(await eventCursor(), await cursorEpoch())
  const lists: Partial<Record<Collection, DocList>> = {}
  for (const col of cols) lists[col] = await listDocs(col, products)
  return { cursor, lists }
}

/**
 * Изменения коллекций после курсора в видимости актора: docs — изменённые и новые документы целиком, removed — id
 * удалённых и ушедших в невидимый продукт. События берутся только видимых продуктов (у события старого образа продукта
 * нет — это HR): id документа чужого продукта в ответ не попадает. Смена продукта пишет событие в обоих продуктах,
 * поэтому прежний продукт видит уход пункта как removed, новый — как новый документ.
 */
export async function changesSince(cols: readonly Collection[], products: Visibility, cursor: string): Promise<Changes | Resync> {
  const [epoch, raw] = cursor.split('.')
  if (epoch !== (await cursorEpoch())) return { resync: 'база обновлена миграцией после курсора — нужен полный список' }
  const since = Number(raw)
  const cur = await eventCursor()
  if (since > cur) return { resync: 'курсор новее журнала — база сменилась, нужен полный список' }
  if (cur - since > changesLimits.events) return { resync: `после курсора больше ${changesLimits.events} событий журнала` }
  const changes: Changes['changes'] = {}
  for (const col of cols) changes[col] = { docs: [], removed: [] }
  if (products !== '*' && products.length === 0) return { cursor: cursorOf(cur, epoch), changes }
  const events = qEvents()
  const docsTable = qDocs()
  const own = products === '*' ? undefined : inArray(sql`coalesce(${events.product}, ${DEFAULT_PRODUCT})`, [...products])
  const rows = await queueDb()
    .selectDistinct({ col: events.collection, id: events.docId })
    .from(events)
    .where(and(gt(events.id, since), lte(events.id, cur), inArray(events.collection, [...cols]), own))
    .limit(changesLimits.docs + 1)
  if (rows.length > changesLimits.docs) return { resync: `после курсора изменено больше ${changesLimits.docs} документов` }
  for (const col of cols) {
    const ids = rows.filter((r) => r.col === col).map((r) => r.id)
    if (!ids.length) continue
    const docs = (await queueDb().select().from(docsTable).where(and(eq(docsTable.collection, col), inArray(docsTable.id, ids), productWhere(products, docsTable.product)))).map(parseDoc)
    const present = new Set(docs.map((d) => d.id))
    changes[col] = { docs, removed: ids.filter((id) => !present.has(id)) }
  }
  return { cursor: cursorOf(cur, epoch), changes }
}
