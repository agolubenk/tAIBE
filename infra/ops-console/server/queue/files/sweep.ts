/**
 * Уборка вложений (раз в сутки; tmp — раз в час): срок хранения после закрытия пункта, сироты на диске и в базе,
 * оборванные загрузки, фактический объём каталога против потолка и свободного места.
 */
import { and, eq, inArray } from 'drizzle-orm'
import { qDocs, queueDb } from '../qstore'
import { getEnv } from '../../env'
import { finalPath, freeBytes, listDisk, removeQuiet, tmpPath } from './storage'
import { allFileRows, deleteRows, markExpired, type FileRow } from './store'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Надгробие («удалено по сроку») держится год: дольше подпись в карточке не нужна, а строки копились бы без конца. */
const TOMBSTONE_KEEP_DAYS = 365

export interface SweepReport {
  expired: number
  orphanRows: number
  orphanFiles: number
  tmpRemoved: number
  usedBytes: number
  warn: boolean
  /** Строк без файла столько, что каталог, похоже, неверный: их уборка пропущена. */
  suspicious?: number
}

/** Оборванные загрузки старше часа. */
export async function sweepTmp(now = Date.now()): Promise<number> {
  const dir = getEnv().oqFiles.dir
  if (!dir) return 0
  let removed = 0
  for (const f of await listDisk(dir, 'tmp')) {
    if (now - f.mtimeMs > HOUR) {
      await removeQuiet(tmpPath(dir, f.name))
      removed++
    }
  }
  return removed
}

type DocLite = { updatedAt: Date; data: Record<string, unknown> }

async function loadDocs(collection: 'items' | 'checks', ids: string[]): Promise<Map<string, DocLite>> {
  const out = new Map<string, DocLite>()
  for (let i = 0; i < ids.length; i += 200) {
    const docs = qDocs()
    const rows = await queueDb()
      .select()
      .from(docs)
      .where(and(eq(docs.collection, collection), inArray(docs.id, ids.slice(i, i + 200))))
    for (const r of rows) {
      try {
        out.set(r.id, { updatedAt: r.updatedAt, data: JSON.parse(r.dataJson) as Record<string, unknown> })
      } catch {
        out.set(r.id, { updatedAt: r.updatedAt, data: {} })
      }
    }
  }
  return out
}

/** Закрыт ли пункт и с какого момента: архив пункта или «сделано» в ответе (как isDone страницы для входящих). */
function closedAt(item: DocLite, check: DocLite | undefined): number | null {
  const done = item.data.archived === true || check?.data.done === true || check?.data.agentStatus === 'done'
  if (!done) return null
  return Math.max(item.updatedAt.getTime(), check?.updatedAt.getTime() ?? 0)
}

/** Больше половины проверенного: вероятнее неверная база или каталог, чем настоящие сироты. Лишний файл лучше потерянного. */
const isMass = (count: number, checked: number): boolean => count * 2 > checked

/**
 * Сначала всё читается и планируется, потом удаляется. Любая ошибка чтения или неправдоподобный план завершают уборку
 * без единого удаления (кроме tmp), файл удаляется только после успешной записи в базу (OPS-166, OPS-167).
 */
export async function sweepFiles(now = Date.now()): Promise<SweepReport> {
  const cfg = getEnv().oqFiles
  const report: SweepReport = { expired: 0, orphanRows: 0, orphanFiles: 0, tmpRemoved: await sweepTmp(now), usedBytes: 0, warn: false }
  if (!cfg.dir) return report
  const dir = cfg.dir
  try {
    await removeStale(dir, now, report)
  } catch (err) {
    console.warn(`[oq-files] уборка вложений остановлена: ${err instanceof Error ? err.message : String(err)}`)
  }
  await measure(dir, report)
  return report
}

function fail(what: string, err: unknown): Error {
  return new Error(`не прочитаны ${what} (${err instanceof Error ? err.message : String(err)}), ничего не удалено`)
}

async function removeStale(dir: string, now: number, report: SweepReport): Promise<void> {
  const cfg = getEnv().oqFiles
  const rows: FileRow[] = []
  try {
    for (let page = await allFileRows(); page.length; page = await allFileRows(page[page.length - 1]!.id)) rows.push(...page)
  } catch (err) {
    throw fail('строки вложений', err)
  }
  const itemIds = [...new Set(rows.map((r) => r.itemId))]
  let items: Map<string, DocLite>
  let checks: Map<string, DocLite>
  try {
    ;[items, checks] = await Promise.all([loadDocs('items', itemIds), loadDocs('checks', itemIds)])
  } catch (err) {
    throw fail('пункты и ответы', err)
  }
  let disk: Array<{ name: string; size: number; mtimeMs: number }>
  try {
    disk = await listDisk(dir, '', { strict: true })
  } catch (err) {
    throw fail(`каталог ${dir}`, err)
  }
  const onDisk = new Set(disk.map((f) => f.name))

  const dropIds: string[] = []
  const expireIds: string[] = []
  const missingIds: string[] = []
  let noItem = 0
  let checked = 0
  for (const r of rows) {
    const old = now - r.createdAt.getTime() > DAY
    const item = items.get(r.itemId)
    if (!item) {
      // Пункт свежей загрузки мог ещё не появиться — ждём сутки.
      if (old) {
        dropIds.push(r.id)
        noItem++
      }
      continue
    }
    if (r.deletedAt) {
      if (now - r.deletedAt.getTime() > TOMBSTONE_KEEP_DAYS * DAY) dropIds.push(r.id)
      continue
    }
    const closed = closedAt(item, checks.get(r.itemId))
    if (closed !== null && now - Math.max(closed, r.createdAt.getTime()) > cfg.retentionDays * DAY) {
      // Срок — от закрытия, а у файла, докреплённого к уже закрытому пункту, — от его загрузки: иначе он исчез бы
      // на следующей уборке (линза GLM #313).
      expireIds.push(r.id)
    } else if (old) {
      checked++
      // Вставка идёт после rename — у строки без файла законного окна нет; сутки — запас на сбой часов.
      if (!onDisk.has(r.id)) missingIds.push(r.id)
    }
  }
  const live = new Set(rows.filter((r) => !r.deletedAt).map((r) => r.id))
  const planned = new Set(dropIds)
  const orphans = disk.filter((f) => !live.has(f.name) && !planned.has(f.name) && now - f.mtimeMs > DAY)

  // Доля — только от проверенного (старше суток): свежая загрузка её бы разбавила.
  const oldRows = rows.filter((r) => now - r.createdAt.getTime() > DAY).length
  if (isMass(noItem, oldRows)) {
    report.suspicious = noItem
    throw new Error(`у ${noItem} из ${oldRows} строк старше суток нет пункта — та ли база? Ничего не удалено`)
  }
  const oldFiles = disk.filter((f) => now - f.mtimeMs > DAY).length
  if (isMass(orphans.length, oldFiles)) {
    report.suspicious = orphans.length
    throw new Error(`${orphans.length} из ${oldFiles} файлов каталога ${dir} старше суток без строки в базе — та ли база, тот ли каталог? Ничего не удалено`)
  }
  if (isMass(missingIds.length, checked)) {
    report.suspicious = missingIds.length
    throw new Error(`у ${missingIds.length} из ${checked} вложений нет файла на диске — каталог ${dir} пуст или подменён? Ничего не удалено, проверьте OQ_FILES_DIR`)
  }

  // У `missing` файла нет по условию — удаляется только строка.
  await deleteRows([...dropIds, ...missingIds])
  report.orphanRows = noItem + missingIds.length
  await Promise.all(dropIds.map((id) => removeQuiet(finalPath(dir, id))))
  if (expireIds.length) {
    await markExpired(expireIds, new Date(now))
    report.expired = expireIds.length
    await Promise.all(expireIds.map((id) => removeQuiet(finalPath(dir, id))))
  }
  for (const f of orphans) {
    console.warn(`[oq-files] файл без строки в oq_files удалён: ${f.name} (${f.size} байт)`)
    await removeQuiet(finalPath(dir, f.name))
    report.orphanFiles++
  }
}

async function measure(dir: string, report: SweepReport): Promise<void> {
  const cfg = getEnv().oqFiles
  const left = (await listDisk(dir)).reduce((s, f) => s + f.size, 0) + (await listDisk(dir, 'tmp')).reduce((s, f) => s + f.size, 0)
  report.usedBytes = left
  const limit = Math.min(cfg.totalCapBytes, left + (await freeBytes(dir).catch(() => Infinity)))
  report.warn = left >= limit * 0.8
  if (report.warn) console.warn(`[oq-files] вложения занимают ${Math.round(left / 1024 / 1024)} МБ — больше 80 % доступного`)
}
