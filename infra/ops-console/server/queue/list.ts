/**
 * Списки очереди и их ETag — по видимости актора (продукты, queue/products.ts): токен продукта A не получает документы
 * продукта B ни в списке, ни в ?open=1, а тег не меняется от записей в чужом продукте.
 */
import { createHash } from 'node:crypto'
import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import { dataBytes, qDocs, queueDb } from './qstore'
import { oqItemState } from './open-rule'
import { productWhere, visibilityKey, type Visibility } from './products'
import { parseDoc, type Collection, type Doc } from './store'

/**
 * Потолок списка коллекции — по числу документов и по объёму, видимый: `capped` → в ответе API `truncated`, `total`,
 * `limit` (прежний limit(2000) обрезал молча, и обрезанные checks сделали бы отвеченные пункты снова открытыми).
 * Объём — сумма data_json самых свежих: документ до 48 КБ, и 10 000 таких — около 470 МБ JSON на сборку, а сборка
 * занимает в памяти ещё в несколько раз больше (лимит консоли 512 МБ). Убирает потолок /changes.
 */
const LIST_LIMITS_DEFAULT = { max: 10_000, bytes: 16 * 1024 * 1024 }
let listLimits = LIST_LIMITS_DEFAULT

/** Только для тестов: маленький потолок вместо 10 000 документов в фикстуре. null — вернуть обычный. */
export function setListLimitsForTests(v: Partial<typeof LIST_LIMITS_DEFAULT> | null): void {
  listLimits = { ...LIST_LIMITS_DEFAULT, ...v }
}

/** Текущий потолок списка: постраничный /changes (queue/changes-pages.ts) режет коллекцию на том же документе. */
export const listLimitsNow = (): Readonly<typeof LIST_LIMITS_DEFAULT> => listLimits

/**
 * capped — список обрезан потолком: total — сколько видимых документов в коллекции, limit — сколько самых свежих
 * прочитано. У listOpenItems docs — открытые среди этих limit, поэтому docs.length может быть меньше limit.
 */
export type DocList = { docs: Doc[]; capped?: { total: number; limit: number } }

const visible = (collection: Collection, products: Visibility) => {
  const docs = qDocs()
  return and(eq(docs.collection, collection), productWhere(products, docs.product))
}

export async function listDocs(collection: Collection, products: Visibility, since?: number): Promise<DocList> {
  const { max, bytes } = listLimits
  // Накопленный объём от самых свежих и размер коллекции — окном по узкому подзапросу (id и числа, без тел), одним
  // запросом: тела читаются только у документов в пределах потолка, total согласован с выборкой. Порядок — updated_at,
  // при равенстве id: иначе порядок документов с одним временем решало бы хранилище (SQLite и Postgres — по-разному,
  // TB-153), и потолок и страницы /changes резали бы коллекцию на разных документах.
  const docsTable = qDocs()
  const db = queueDb()
  const w = db
    .select({
      id: docsTable.id,
      run: sql<number>`sum(${dataBytes(docsTable.dataJson)}) over (order by ${docsTable.updatedAt} desc, ${docsTable.id} desc rows unbounded preceding)`.mapWith(Number).as('run'),
      total: sql<number>`count(*) over ()`.mapWith(Number).as('total'),
    })
    .from(docsTable)
    .where(and(visible(collection, products), since === undefined ? undefined : gte(docsTable.updatedAt, new Date(since))))
    .as('w')
  const rows = await db
    .select({ doc: docsTable, total: w.total })
    .from(docsTable)
    .innerJoin(w, and(eq(docsTable.collection, collection), eq(docsTable.id, w.id)))
    .where(lte(w.run, bytes))
    .orderBy(desc(docsTable.updatedAt), desc(docsTable.id))
    .limit(max)
  const docs = rows.map((r) => parseDoc(r.doc))
  // Пусто, а коллекция нет — самый свежий документ больше потолка объёма: total — отдельным count.
  const total = rows.length ? Number(rows[0]!.total) : await collectionCount(collection, products, since)
  return total > docs.length ? { docs, capped: { total, limit: docs.length } } : { docs }
}

/** Сколько документов коллекции видно актору — total обрезанного списка. */
export async function collectionCount(collection: Collection, products: Visibility, since?: number): Promise<number> {
  return Number((await collectionStats(collection, products, since)).n)
}

async function collectionStats(collection: Collection, products: Visibility, since?: number) {
  const docsTable = qDocs()
  const [row] = await queueDb()
    .select({ n: sql<number>`count(*)`, last: sql<number>`coalesce(max(${docsTable.updatedAt}), 0)`, v: sql<number>`coalesce(sum(${docsTable.version}), 0)` })
    .from(docsTable)
    .where(and(visible(collection, products), since === undefined ? undefined : gte(docsTable.updatedAt, new Date(since))))
  return { n: Number(row?.n ?? 0), last: Number(row?.last ?? 0), v: Number(row?.v ?? 0) }
}

/**
 * ETag коллекции в видимости актора: меняется при любой записи в видимые продукты. Слабый — один у gzip и несжатого
 * ответа. Потолок и видимость — в теге: после смены потолка клиент со списком, обрезанным прежним, получит 200, а не 304.
 */
export async function collectionTag(collection: Collection, products: Visibility): Promise<string> {
  const { n, last, v } = await collectionStats(collection, products)
  const key = `${collection}:${visibilityKey(products)}:${listLimits.max}:${listLimits.bytes}:${n}:${last}:${v}`
  return `W/"${createHash('sha1').update(key).digest('hex').slice(0, 20)}"`
}

/** ETag ответа ?open=1: открытость пункта зависит от items и checks — тег меняется при записи в любую из них. */
export async function openItemsTag(products: Visibility): Promise<string> {
  const [items, checks] = await Promise.all([collectionTag('items', products), collectionTag('checks', products)])
  return `W/"${createHash('sha1').update(`open:${items}:${checks}`).digest('hex').slice(0, 20)}"`
}

/** Пункты, открытые владельцу, — не archived и не закрытые по правилу страницы (open-rule.ts, «ждёт вас снова» — открыт). */
export async function listOpenItems(products: Visibility): Promise<DocList> {
  const { docs, capped } = await listDocs('items', products)
  const items = docs.filter((d) => d.data.archived !== true)
  // Ответы — по id этих пунктов, а не последние 2000 checks: при большем числе ответов старые выпадали, и отвеченный
  // пункт снова считался открытым (ревью «Контроля» #324, п. 9). Порциями по 500 id. checks/<id> — продукта items/<id>.
  const answers = new Map<string, Record<string, unknown>>()
  for (let i = 0; i < items.length; i += 500) {
    const ids = items.slice(i, i + 500).map((d) => d.id)
    const docsTable = qDocs()
    const rows = await queueDb().select().from(docsTable).where(and(eq(docsTable.collection, 'checks'), inArray(docsTable.id, ids)))
    for (const r of rows) answers.set(r.id, JSON.parse(r.dataJson) as Record<string, unknown>)
  }
  // Пункт, у которого пары checks/<id> нет (агент создал check прямо в items), свой ответ держит в самом items:
  // без этого ответ владельца такому пункту не засчитывался, и он оставался открытым (30.12: три «Влит PR…» и сводки).
  const open = items.filter((d) => oqItemState(d.data.kind, answers.get(d.id) ?? (d.data as Record<string, unknown>)) !== 'done')
  return capped ? { docs: open, capped } : { docs: open }
}
