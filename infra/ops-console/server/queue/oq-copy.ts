/**
 * Копия хранилища очереди и отчёт (TB-28, docs/specs/owner-queue-move.md §5.4): SQLite → Postgres и обратно для
 * отката. Повторный запуск безопасен. Отчёт: число документов по коллекции и продукту, sha256 сырых байтов
 * data_json, диапазон id событий, строки вложений (id, deleted_at, sha256); цель — 0 расхождений.
 */
import { createHash } from 'node:crypto'
import { writeMarker } from '../settings/store'
import * as raw from './oq-raw'
import { rawExec } from './oq-raw'

export interface DocsPart {
  count: number
  byCollection: Record<string, number>
  byProduct: Record<string, number>
  sha256: string
}

export interface StoreReport {
  side: raw.Side
  docs: DocsPart
  events: { count: number; max: number; sha256: string }
  files: { count: number; sha256: string }
}

const sha = (lines: string[]): string => createHash('sha256').update(lines.join('\n')).digest('hex')

export async function reportStore(side: raw.Side): Promise<StoreReport> {
  const docs = (await raw.readDocs(side)).sort((a, b) => `${a.collection}\0${a.id}`.localeCompare(`${b.collection}\0${b.id}`))
  const byCollection: Record<string, number> = {}
  const byProduct: Record<string, number> = {}
  for (const d of docs) {
    byCollection[d.collection] = (byCollection[d.collection] ?? 0) + 1
    byProduct[d.product] = (byProduct[d.product] ?? 0) + 1
  }
  const files = await raw.readFiles(side)
  // Журнал читается порциями: на проде 20+ тыс. событий с телами целиком в память не влезают (OOM на 512 МБ).
  const eventHash = createHash('sha256')
  let eventCount = 0
  let eventMax = 0
  for (let after = 0; ; ) {
    const chunk = await raw.readEventsAfter(side, after, 1000)
    if (!chunk.length) break
    for (const e of chunk) {
      const line = `${e.id}\0${e.at}\0${e.actor}\0${e.collection}\0${e.docId}\0${e.action}\0${e.beforeJson ?? ''}\0${e.afterJson ?? ''}\0${e.product ?? ''}`
      eventHash.update((eventCount ? '\n' : '') + line)
      eventCount++
      eventMax = e.id
    }
    after = chunk[chunk.length - 1]!.id
  }
  return {
    side,
    docs: { count: docs.length, byCollection, byProduct, sha256: sha(docs.map((d) => `${d.collection}\0${d.id}\0${d.dataJson}`)) },
    events: { count: eventCount, max: eventMax, sha256: eventHash.digest('hex') },
    files: {
      count: files.length,
      sha256: sha(
        files
          .map((f) => ({ ...f }))
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((f) => `${f.id}\0${f.deletedAt ?? ''}\0${f.sha256}`),
      ),
    },
  }
}

export interface DiffReport {
  docsMissing: string[]
  docsDiffer: string[]
  events: { count: [number, number]; max: [number, number]; differ: boolean }
  filesDiffer: string[]
}

export async function diffStores(a: raw.Side, b: raw.Side): Promise<DiffReport> {
  const [ad, bd] = [await raw.readDocs(a), await raw.readDocs(b)]
  const bMap = new Map(bd.map((d) => [`${d.collection}\0${d.id}`, d]))
  const aMap = new Map(ad.map((d) => [`${d.collection}\0${d.id}`, d]))
  const docsMissing: string[] = []
  const docsDiffer: string[] = []
  for (const [k, x] of aMap) {
    const y = bMap.get(k)
    if (!y) docsMissing.push(k.replace('\0', '/'))
    else if (x.dataJson !== y.dataJson || x.version !== y.version || x.createdAt !== y.createdAt || x.updatedAt !== y.updatedAt || x.updatedBy !== y.updatedBy || x.product !== y.product) docsDiffer.push(k.replace('\0', '/'))
  }
  for (const k of bMap.keys()) if (!aMap.has(k)) docsMissing.push(k.replace('\0', '/'))
  const [ae, be] = [await reportStore(a), await reportStore(b)]
  const af = new Map((await raw.readFiles(a)).map((f) => [f.id, f]))
  const bf = new Map((await raw.readFiles(b)).map((f) => [f.id, f]))
  const filesDiffer: string[] = []
  for (const id of new Set([...af.keys(), ...bf.keys()])) {
    const x = af.get(id)
    const y = bf.get(id)
    if (!x || !y || x.sha256 !== y.sha256 || x.deletedAt !== y.deletedAt || x.itemId !== y.itemId) filesDiffer.push(id)
  }
  return {
    docsMissing: docsMissing.sort(),
    docsDiffer: docsDiffer.sort(),
    events: { count: [ae.events.count, be.events.count], max: [ae.events.max, be.events.max], differ: ae.events.sha256 !== be.events.sha256 },
    filesDiffer: filesDiffer.sort(),
  }
}

export interface CopyReport {
  from: StoreReport
  to: StoreReport
  after: DiffReport
}

/**
 * Полная копия хранилища: документы, журнал (с теми же id) и строки вложений. Цель становится зеркалом источника
 * байт в байт: строки, которых в источнике нет (включая удалённые после прошлой копии), из цели убираются — иначе
 * повтор после удалений не сходился бы, а откат воскрешал бы удалённое (адверсариальная проверка TB-28, находка 1).
 */
export async function copyStore(from: raw.Side, to: raw.Side): Promise<CopyReport> {
  if (from === to) throw new Error('copy: источник и цель совпадают')
  const docs = await raw.readDocs(from)
  const files = await raw.readFiles(from)
  await raw.deleteRowsNotIn(to, 'docs', new Set(docs.map((d) => `${d.collection}\0${d.id}`)))
  await rawExec(to, `DELETE FROM ${raw.tableName(to, 'events')}`)
  await raw.deleteRowsNotIn(to, 'files', new Set(files.map((f) => f.id)))
  for (const d of docs) await raw.upsertDoc(to, d)
  let lastEvent = 0
  for (let after = 0; ; ) {
    const chunk = await raw.readEventsAfter(from, after, 500)
    if (!chunk.length) break
    for (const e of chunk) await raw.upsertEvent(to, e)
    lastEvent = chunk[chunk.length - 1]!.id
    after = lastEvent
  }
  for (const f of files) await raw.upsertFileRow(to, f)
  if (to === 'pg') await raw.setPgEventSequence()
  // Курсор зеркала — на конец скопированного журнала: иначе первый запуск зеркала переиграл бы всю историю событий.
  await writeMarker(`oq_mirror:cursor:${from}->${to}`, lastEvent)
  return { from: await reportStore(from), to: await reportStore(to), after: await diffStores(from, to) }
}

export function formatReport(r: StoreReport): string {
  const c = Object.entries(r.docs.byCollection).sort().map(([k, v]) => `${k}=${v}`).join(' ')
  const p = Object.entries(r.docs.byProduct).sort().map(([k, v]) => `${k}=${v}`).join(' ')
  return `${r.side}: документов ${r.docs.count} (${c}; продукты: ${p}) sha256 ${r.docs.sha256.slice(0, 16)}; событий ${r.events.count} (max id ${r.events.max}) sha256 ${r.events.sha256.slice(0, 16)}; вложений ${r.files.count} sha256 ${r.files.sha256.slice(0, 16)}`
}
