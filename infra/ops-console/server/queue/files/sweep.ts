/**
 * Уборка вложений (раз в сутки; tmp — раз в час): срок хранения после закрытия пункта, сироты на диске и в базе,
 * оборванные загрузки, фактический объём каталога против потолка и свободного места.
 */
import { and, eq, inArray } from 'drizzle-orm'
import { qDocs, queueDb } from '../qstore'
import { getEnv } from '../../env'
import { finalPath, freeBytes, listDisk, listDiskStrict, removeQuiet, tmpPath } from './storage'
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
  /** Строк без файла или без пункта столько, что каталог или база, похоже, не те: уборка пропущена. */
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

/** Больше половины проверенного: вероятнее неверная база или каталог, чем настоящие сироты. `checked` — только то,
 * что могло попасть в `count` (старше суток), иначе одна новая загрузка снимает защиту. Лишний файл лучше потерянного. */
function isMass(count: number, checked: number): boolean {
  return count * 2 > checked
}

/**
 * Полная уборка. Сначала всё читается и планируется, потом удаляется; любая ошибка чтения или неправдоподобный
 * план завершает уборку без единого удаления (кроме tmp), файл удаляется только после успешной записи в базу.
 */
export async function sweepFiles(now = Date.now()): Promise<SweepReport> {
  const cfg = getEnv().oqFiles
  const report: SweepReport = { expired: 0, orphanRows: 0, orphanFiles: 0, tmpRemoved: await sweepTmp(now), usedBytes: 0, warn: false }
  if (!cfg.dir) return report
  try {
    await removeStale(cfg.dir, cfg.retentionDays, now, report)
  } catch (err) {
    console.warn(`[oq-files] уборка вложений остановлена: ${err instanceof Error ? err.message : String(err)}`)
  }
  await measure(cfg.dir, cfg.totalCapBytes, report)
  return report
}

async function removeStale(dir: string, retentionDays: number, now: number, report: SweepReport): Promise<void> {
  const rows: FileRow[] = []
  for (let page = await allFileRows(); page.length; page = await allFileRows(page[page.length - 1]!.id)) rows.push(...page)
  const itemIds = [...new Set(rows.map((r) => r.itemId))]
  const [items, checks] = await Promise.all([loadDocs('items', itemIds), loadDocs('checks', itemIds)])
  const disk = await listDiskStrict(dir)
  const onDisk = new Set(disk.map((f) => f.name))

  const drop: FileRow[] = []
  const expire: FileRow[] = []
  const missing: FileRow[] = []
  let noItem = 0
  let checked = 0
  for (const r of rows) {
    const old = now - r.createdAt.getTime() > DAY
    const item = items.get(r.itemId)
    if (!item) {
      // Пункт свежей загрузки мог ещё не появиться — ждём сутки.
      if (old) {
        drop.push(r)
        noItem++
      }
      continue
    }
    const closed = closedAt(item, checks.get(r.itemId))
    if (r.deletedAt) {
      if (now - r.deletedAt.getTime() > TOMBSTONE_KEEP_DAYS * DAY) drop.push(r)
    } else if (closed !== null && now - Math.max(closed, r.createdAt.getTime()) > retentionDays * DAY) {
      // Срок — от закрытия, а у файла, докреплённого к уже закрытому пункту, — от его загрузки: иначе он исчез бы
      // на следующей уборке (линза GLM #313).
      expire.push(r)
    } else if (old) {
      // Вставка идёт после rename — у строки без файла законного окна нет; сутки — запас на сбой часов.
      checked++
      if (!onDisk.has(r.id)) missing.push(r)
    }
  }
  const live = new Set(rows.filter((r) => !r.deletedAt).map((r) => r.id))
  const planned = new Set(drop.map((r) => r.id))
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
  if (isMass(missing.length, checked)) {
    report.suspicious = missing.length
    throw new Error(`у ${missing.length} из ${checked} вложений нет файла на диске — каталог ${dir} пуст или подменён? Ничего не удалено, проверьте OQ_FILES_DIR`)
  }

  // У missing файла нет по условию — удаляется только строка.
  const dropped = [...drop, ...missing]
  await deleteRows(dropped.map((r) => r.id))
  report.orphanRows = noItem + missing.length
  await Promise.all(drop.map((r) => removeQuiet(finalPath(dir, r.id))))
  await markExpired(expire.map((r) => r.id), new Date(now))
  report.expired = expire.length
  await Promise.all(expire.map((r) => removeQuiet(finalPath(dir, r.id))))
  for (const f of orphans) {
    console.warn(`[oq-files] файл без строки в oq_files удалён: ${f.name} (${f.size} байт)`)
    await removeQuiet(finalPath(dir, f.name))
    report.orphanFiles++
  }
}

/** Объём каталога и предупреждение о месте. */
async function measure(dir: string, totalCapBytes: number, report: SweepReport): Promise<void> {
  const left = (await listDisk(dir)).reduce((s, f) => s + f.size, 0) + (await listDisk(dir, 'tmp')).reduce((s, f) => s + f.size, 0)
  report.usedBytes = left
  const limit = Math.min(totalCapBytes, left + (await freeBytes(dir).catch(() => Infinity)))
  report.warn = left >= limit * 0.8
  if (report.warn) console.warn(`[oq-files] вложения занимают ${Math.round(left / 1024 / 1024)} МБ — больше 80 % доступного`)
}
