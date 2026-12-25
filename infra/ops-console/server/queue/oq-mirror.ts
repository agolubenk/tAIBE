/**
 * Зеркало очереди владельца (TB-28, docs/specs/owner-queue-move.md §5.3–5.4): в dual-sqlite первичное SQLite и
 * зеркало Postgres, в dual-pg — наоборот. Воркер идёт по журналу событий первичного хранилища за своим курсором,
 * копирует строку события с тем же id и текущее состояние ключа (удаления тоже); строки вложений копируются в пути
 * записи (oqWrite). Сбой зеркала не валит запрос: счётчик oq_mirror_fail и строка в журнал, сверка докопирует.
 */
import { getEnv } from '../env'
import { readMarker, writeMarker } from '../settings/store'
import { checkOqColumns, isPgPrimary, mirrorSide, oqStoreMode } from './qstore'
import * as raw from './oq-raw'
import { getPgPool } from '../db/pg-client'

let mirrorFail = 0
let mirrorDisabled = false
let pumping: Promise<number> | null = null

export const mirrorFailCount = (): number => mirrorFail
export const mirrorIsDisabled = (): boolean => mirrorDisabled

export function resetMirrorForTests(): void {
  mirrorFail = 0
  mirrorDisabled = false
  pumping = null
}

function sideOfMirror(): { source: raw.Side; target: raw.Side } | null {
  if (mirrorDisabled) return null
  const target = mirrorSide()
  if (!target) return null
  return { source: isPgPrimary() ? 'pg' : 'sqlite', target }
}

function fail(what: string, err: unknown): void {
  mirrorFail++
  console.warn(`[oq-mirror] ${what}: ${err instanceof Error ? err.message : String(err)} (oq_mirror_fail=${mirrorFail})`)
}

const cursorKey = (source: raw.Side, target: raw.Side): string => `oq_mirror:cursor:${source}->${target}`
const reconcileKey = (source: raw.Side, target: raw.Side): string => `oq_reconcile:cursor:${source}->${target}`

/** Сверка колонок схемы `oq` при старте (§5.2). В sqlite Postgres не трогается вовсе. */
export async function initQueueStore(): Promise<void> {
  if (oqStoreMode() === 'sqlite') return
  const env = getEnv()
  const primary = isPgPrimary()
  if (!env.oqPgUrl) {
    if (primary) throw new Error(`OQ_STORE=${oqStoreMode()}: Postgres первичный, а OQ_PG_URL не задан`)
    mirrorDisabled = true
    fail('Postgres зеркала недоступен', new Error('OQ_PG_URL не задан'))
    return
  }
  try {
    const pool = getPgPool()
    const problems = await checkOqColumns((text) => pool.query(text))
    if (problems.length) throw new Error(`схема oq не совпадает с миграцией досок: ${problems.join('; ')}`)
    if (primary) {
      const [pg, sq] = await Promise.all([raw.eventRange('pg'), raw.eventRange('sqlite')])
      if (pg.max < sq.max) {
        const msg = `Postgres первичный отстаёт от SQLite по журналу событий: max(id) ${pg.max} < ${sq.max}`
        if (!env.oqStoreForce) throw new Error(`${msg}. Догоните зеркало или стартуйте с OQ_STORE_FORCE=1 (шаг ранбука)`)
        console.warn(`[oq-mirror] принудительный старт: ${msg} (OQ_STORE_FORCE)`)
      }
      await raw.setPgEventSequence()
    } else {
      mirrorDisabled = false
    }
  } catch (err) {
    if (primary) throw err
    mirrorDisabled = true
    fail('Postgres зеркала выключен', err)
  }
}

async function pump(side: { source: raw.Side; target: raw.Side }): Promise<number> {
  const { source, target } = side
  const key = cursorKey(source, target)
  let cursor = await readMarker(key)
  let copied = 0
  for (;;) {
    const events = await raw.readEventsAfter(source, cursor, 200)
    if (!events.length) break
    // Один документ может менять несколько событий в пачке: читаем и пишем его один раз.
    const keys = new Set(events.map((e) => `${e.collection}\0${e.docId}`))
    for (const key of keys) {
      const [collection, docId] = key.split('\0') as [string, string]
      const doc = await raw.readDoc(source, collection, docId)
      if (doc) await raw.upsertDoc(target, doc)
      else await raw.deleteDocRow(target, collection, docId)
    }
    for (const e of events) await raw.upsertEvent(target, e)
    cursor = events[events.length - 1]!.id
    copied += events.length
    await writeMarker(key, cursor)
  }
  return copied
}

/** Догнать зеркало по журналу первичного. Последовательные вызовы не наслаиваются. */
export function kickMirror(): Promise<number> {
  const side = sideOfMirror()
  if (!side) return Promise.resolve(0)
  if (!pumping) {
    pumping = pump(side)
      .catch((err: unknown) => {
        fail('зеркало не догнало первичное', err)
        return 0
      })
      .finally(() => {
        pumping = null
      })
  }
  return pumping
}

/** Строки вложений, изменённые путём записи: копируются в зеркало сразу после коммита первичного (§5.3). */
export async function mirrorFiles(ids: string[]): Promise<void> {
  const side = sideOfMirror()
  if (!side || !ids.length) return
  try {
    const rows = await raw.readFiles(side.source, ids)
    const present = new Set(rows.map((r) => r.id))
    // Сначала убрать лишнее в зеркале, затем вставлять: иначе живой дубль по (item_id, sha256) съест вставку.
    for (const id of ids) if (!present.has(id)) await raw.deleteFileRow(side.target, id)
    for (const r of rows) await raw.upsertFileRow(side.target, r)
  } catch (err) {
    fail('вложения не скопированы в зеркало', err)
  }
}

export interface ReconcileReport {
  checked: number
  mismatched: number
  fixed: number
  files: number
}

const sameDoc = (a: raw.RawDoc, b: raw.RawDoc): boolean =>
  a.dataJson === b.dataJson && a.version === b.version && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt && a.updatedBy === b.updatedBy && a.product === b.product

const sameFile = (a: raw.RawFile, b: raw.RawFile): boolean =>
  a.itemId === b.itemId && a.name === b.name && a.kind === b.kind && a.mime === b.mime && a.size === b.size && a.sha256 === b.sha256 && a.createdAt === b.createdAt && a.createdBy === b.createdBy && a.deletedAt === b.deletedAt && a.deletedReason === b.deletedReason

/** Сверка зеркала с первичным (§5.4): окно — изменённые с прошлого прохода и удаления по журналу, полная — всё. */
export async function reconcileQueue(kind: 'window' | 'full'): Promise<ReconcileReport> {
  const side = sideOfMirror()
  const report: ReconcileReport = { checked: 0, mismatched: 0, fixed: 0, files: 0 }
  if (!side) return report
  const { source, target } = side
  const from = await readMarker(reconcileKey(source, target))
  let maxEvent = from
  const targetDocs = new Map((await raw.readDocs(target)).map((d) => [`${d.collection}\0${d.id}`, d]))
  let keys: Array<[string, string]>
  if (kind === 'full') {
    // Полная сверка уже прошла по всему хранилищу: окно следующих проходов начинается с текущего конца журнала,
    // иначе окно заново перечитывало бы весь журнал с прошлой метки (ревью TB-28).
    maxEvent = Math.max(from, (await raw.eventRange(source)).max)
    keys = [...new Set([...(await raw.readDocs(source)).map((d) => `${d.collection}\0${d.id}`), ...targetDocs.keys()])].map((k) => {
      const [collection, id] = k.split('\0')
      return [collection!, id!] as [string, string]
    })
  } else {
    const events = await raw.readEventsAfter(source, from, 50_000)
    maxEvent = events.at(-1)?.id ?? from
    const seen = new Set<string>()
    keys = []
    for (const e of events) {
      const k = `${e.collection}\0${e.docId}`
      if (seen.has(k)) continue
      seen.add(k)
      keys.push([e.collection, e.docId])
    }
  }
  for (const [collection, id] of keys) {
    const src = await raw.readDoc(source, collection, id)
    const dst = targetDocs.get(`${collection}\0${id}`) ?? (await raw.readDoc(target, collection, id))
    report.checked++
    if (!src && !dst) continue
    if (!src || !dst || !sameDoc(src, dst)) {
      report.mismatched++
      if (src) await raw.upsertDoc(target, src)
      else await raw.deleteDocRow(target, collection, id)
      report.fixed++
    }
  }
  const files = await reconcileFiles(source, target)
  report.files = files.checked
  report.mismatched += files.mismatched
  report.fixed += files.fixed
  if (maxEvent > from) await writeMarker(reconcileKey(source, target), maxEvent)
  if (report.mismatched) console.warn(`[oq-mirror] сверка (${kind}): расхождений ${report.mismatched}, докопировано ${report.fixed}`)
  return report
}

async function reconcileFiles(source: raw.Side, target: raw.Side): Promise<{ checked: number; mismatched: number; fixed: number }> {
  const src = new Map((await raw.readFiles(source)).map((f) => [f.id, f]))
  const dst = new Map((await raw.readFiles(target)).map((f) => [f.id, f]))
  let checked = 0
  let mismatched = 0
  let fixed = 0
  // Сначала удаляем из цели строки, которых нет в источнике: живой дубль по (item_id, sha256) иначе перехватил бы
  // вставку нужной строки (находка 2). Затем докопируем различающиеся строки источника.
  for (const id of dst.keys()) {
    checked++
    if (src.has(id)) continue
    mismatched++
    await raw.deleteFileRow(target, id)
    fixed++
  }
  for (const [id, a] of src) {
    const b = dst.get(id)
    if (b) {
      checked++
      if (sameFile(a, b)) continue
    }
    mismatched++
    await raw.upsertFileRow(target, a)
    fixed++
  }
  return { checked, mismatched, fixed }
}
