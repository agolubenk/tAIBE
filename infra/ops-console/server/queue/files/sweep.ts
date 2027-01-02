/**
 * Уборка вложений (раз в сутки; tmp — раз в час): срок хранения после закрытия пункта, сироты на диске и в базе,
 * оборванные загрузки, фактический объём каталога против потолка и свободного места.
 */
import { and, eq, inArray } from 'drizzle-orm'
import { qDocs, queueDb } from '../qstore'
import { getEnv } from '../../env'
import { finalPath, freeBytes, isAbsent, listDisk, readDisk, removeQuiet, tmpPath, type DiskFile } from './storage'
import { allFileRows, deleteRows, markExpired, type FileRow } from './store'
import { captureMessage } from '../../lib/sentry'
import { readMarker, writeMarker } from '../../settings/store'
import { rustRpc } from '../rust-proxy'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Отметка последнего сигнала об остановке уборки: не чаще раза в сутки. */
const REFUSAL_MARKER = 'oq-files-suspicious'
/** Надгробие («удалено по сроку») держится год: дольше подпись в карточке не нужна, а строки копились бы без конца. */
const TOMBSTONE_KEEP_DAYS = 365

export interface SweepReport {
  expired: number
  orphanRows: number
  orphanFiles: number
  tmpRemoved: number
  usedBytes: number
  warn: boolean
  /** Сирот столько, что база или каталог, похоже, не те: уборка остановлена, ничего не удалено. */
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

/**
 * Больше половины проверенного: вероятнее неверная база или каталог, чем настоящие сироты. `checked` — только то, что
 * могло попасть в `count` (старше суток), иначе одна новая загрузка снимает защиту. Лишний файл лучше потерянного.
 */
const isMass = (count: number, checked: number) => count * 2 > checked

interface SweepPlan {
  /** Строки к удалению вместе с файлом: без пункта или надгробие старше года. */
  drop: string[]
  /** Срок хранения истёк: файл удаляется, строка остаётся надгробием. */
  expire: string[]
  /** Файла нет на диске: удаляется только строка. */
  missing: string[]
  orphans: DiskFile[]
  noItem: number
  /** Почему удалять нельзя. */
  refusal?: { count: number; reason: string }
}

/** Только чтение. Любая ошибка (база, каталог, файл) — исключение до первого удаления. */
async function planSweep(dir: string, retentionDays: number, now: number): Promise<SweepPlan> {
  const rows: FileRow[] = []
  for (let page = await allFileRows(); page.length; page = await allFileRows(page[page.length - 1]!.id)) rows.push(...page)
  const itemIds = [...new Set(rows.map((r) => r.itemId))]
  const [items, checks] = await Promise.all([loadDocs('items', itemIds), loadDocs('checks', itemIds)])
  // Каталог создаёт первая загрузка: пока строк нет, его отсутствие — не сбой.
  const disk = !rows.length && (await isAbsent(dir)) ? [] : await readDisk(dir)
  const onDisk = new Set(disk.map((f) => f.name))
  const isOld = (ms: number) => now - ms > DAY

  const plan: SweepPlan = { drop: [], expire: [], missing: [], orphans: [], noItem: 0 }
  let checked = 0
  for (const r of rows) {
    const created = r.createdAt.getTime()
    const item = items.get(r.itemId)
    if (!item) {
      // Пункт свежей загрузки мог ещё не появиться — ждём сутки.
      if (isOld(created)) {
        plan.drop.push(r.id)
        plan.noItem++
      }
      continue
    }
    if (r.deletedAt) {
      if (now - r.deletedAt.getTime() > TOMBSTONE_KEEP_DAYS * DAY) plan.drop.push(r.id)
      continue
    }
    const closed = closedAt(item, checks.get(r.itemId))
    if (closed !== null) {
      // Срок — от закрытия, а у файла, докреплённого к уже закрытому пункту, — от его загрузки: иначе он исчез бы
      // на следующей уборке (линза GLM #313).
      if (now - Math.max(closed, created) > retentionDays * DAY) plan.expire.push(r.id)
    } else if (isOld(created)) {
      // Вставка идёт после rename — у строки без файла законного окна нет; сутки — запас на сбой часов.
      checked++
      if (!onDisk.has(r.id) && (await isAbsent(finalPath(dir, r.id)))) plan.missing.push(r.id)
    }
  }
  const known = new Set([...rows.filter((r) => !r.deletedAt).map((r) => r.id), ...plan.drop])
  plan.orphans = disk.filter((f) => !known.has(f.name) && isOld(f.mtimeMs))

  const oldRows = rows.filter((r) => isOld(r.createdAt.getTime())).length
  const oldFiles = disk.filter((f) => isOld(f.mtimeMs)).length
  if (isMass(plan.noItem, oldRows)) {
    plan.refusal = { count: plan.noItem, reason: `у ${plan.noItem} из ${oldRows} строк старше суток нет пункта — та ли база?` }
  } else if (isMass(plan.orphans.length, oldFiles)) {
    plan.refusal = { count: plan.orphans.length, reason: `${plan.orphans.length} из ${oldFiles} файлов каталога ${dir} старше суток без строки в базе — та ли база, тот ли каталог?` }
  } else if (isMass(plan.missing.length, checked)) {
    plan.refusal = { count: plan.missing.length, reason: `у ${plan.missing.length} из ${checked} вложений нет файла на диске — каталог ${dir} пуст или подменён? Проверьте OQ_FILES_DIR` }
  }
  return plan
}

/** Удаление по плану: файл — только после успешной записи в базу. */
async function applySweep(dir: string, plan: SweepPlan, now: number, report: SweepReport): Promise<void> {
  const removeFiles = (ids: string[]) => Promise.all(ids.map((id) => removeQuiet(finalPath(dir, id))))
  const rows = [...plan.drop, ...plan.missing]
  await deleteRows(rows)
  report.orphanRows = plan.noItem + plan.missing.length
  if (rows.length) {
    console.warn(
      `[oq-files] удалено строк: ${rows.length} (без пункта — ${plan.noItem}, без файла на диске — ${plan.missing.length}, надгробий старше года — ${plan.drop.length - plan.noItem})`,
    )
  }
  await removeFiles(plan.drop)
  await markExpired(plan.expire, new Date(now))
  report.expired = plan.expire.length
  await removeFiles(plan.expire)
  for (const f of plan.orphans) {
    console.warn(`[oq-files] файл без строки в oq_files удалён: ${f.name} (${f.size} байт)`)
    await removeQuiet(finalPath(dir, f.name))
    report.orphanFiles++
  }
}

/** Объём каталога и предупреждение о месте. */
async function measure(dir: string, totalCapBytes: number, report: SweepReport): Promise<void> {
  const files = [...(await listDisk(dir)), ...(await listDisk(dir, 'tmp'))]
  const used = files.reduce((s, f) => s + f.size, 0)
  report.usedBytes = used
  const limit = Math.min(totalCapBytes, used + (await freeBytes(dir).catch(() => Infinity)))
  report.warn = used >= limit * 0.8
  if (report.warn) console.warn(`[oq-files] вложения занимают ${Math.round(used / 1024 / 1024)} МБ — больше 80 % доступного`)
}

/** Причина остановки уборки и счётчики плана: без имён файлов и текста пунктов. */
export interface SweepRefusal {
  reason: string
  suspicious: number
  expired: number
  orphanRows: number
  orphanFiles: number
  tmpRemoved: number
}

/** Сигнал владельцу об остановленной уборке: какая уборка, причина и счётчики. */
export function captureSweepRefusal(refusal: SweepRefusal): void {
  captureMessage(`Уборка вложений остановлена: ${refusal.reason}`, {
    level: 'warning',
    tags: { where: 'queue.files.sweep', sweep: 'files' },
    extra: { sweep: 'files', ...refusal },
    target: 'queue',
  })
}

/** Последний сигнал в этом процессе: лимит «раз в сутки» не зависит от записи отметки в настройках. */
let lastRefusalSignalAt = 0

/** Сброс памяти об отметке (для тестов). */
export function resetSweepRefusalAlerts(): void {
  lastRefusalSignalAt = 0
}

/** Сигнал уже был за последние сутки — по отметке в настройках или по памяти процесса. */
async function refusalAlerted(now: number): Promise<boolean> {
  let marked = 0
  try {
    marked = await readMarker(REFUSAL_MARKER)
  } catch {
    console.warn('[oq-files] отметка сигнала об остановке уборки не прочитана')
  }
  return now - Math.max(marked, lastRefusalSignalAt) < DAY
}

/**
 * Сигнал об остановленной уборке — не чаще раза в сутки (отметка в настройках + память процесса).
 * Сбой записи отметки лимит не снимает: иначе при read-only базе или полном диске сигнал уходил бы каждый тик.
 */
export async function alertSweepRefusal(refusal: SweepRefusal, now = Date.now()): Promise<void> {
  if (await refusalAlerted(now)) return
  lastRefusalSignalAt = now
  await writeMarker(REFUSAL_MARKER, now).catch(() => {
    console.warn('[oq-files] отметка сигнала об остановке уборки не записана — лимит держит память процесса')
  })
  captureSweepRefusal(refusal)
}

interface RustSweepLast {
  refused?: boolean
  reason?: string
  suspicious?: number
  expired?: number
  orphanRows?: number
  orphanFiles?: number
  tmpRemoved?: number
}

/**
 * Сигнал об остановке уборки, которую в режиме OQ_RUST_PROXY=full ведёт queue-rust (OPS-172): консоль
 * спрашивает итог последней уборки по внутреннему RPC. Нет ответа — ошибка (её пишет тик), ложного сигнала нет.
 */
export async function signalRustFilesSweep(now = Date.now()): Promise<void> {
  // Отказ уже отсигналили за сутки — опрос queue-rust всё равно ничего не добавит.
  if (await refusalAlerted(now)) return
  const { queueRustInternalToken } = getEnv()
  if (!queueRustInternalToken) throw new Error('QUEUE_RUST_INTERNAL_TOKEN не задан — итог уборки queue-rust не прочитан')
  const last = (await rustRpc(queueRustInternalToken, 'queue.filesSweep', {})) as RustSweepLast | null
  if (!last?.refused) return
  await alertSweepRefusal(
    {
      reason: last.reason ?? 'причина не записана',
      suspicious: last.suspicious ?? 0,
      expired: last.expired ?? 0,
      orphanRows: last.orphanRows ?? 0,
      orphanFiles: last.orphanFiles ?? 0,
      tmpRemoved: last.tmpRemoved ?? 0,
    },
    now,
  )
}

/**
 * Полная уборка: сначала всё читается и планируется, потом удаляется. Ошибка чтения — исключение (его пишет
 * планировщик), неправдоподобный план — `suspicious`; в обоих случаях не удалено ничего, кроме tmp (OPS-167).
 * Об остановке уборка сообщает сигналом в Sentry (OPS-172).
 * Те же правила — в infra/queue-rust/src/files/sweep.rs (OPS-166): каталог общий, менять вместе.
 */
export async function sweepFiles(now = Date.now()): Promise<SweepReport> {
  const cfg = getEnv().oqFiles
  const report: SweepReport = { expired: 0, orphanRows: 0, orphanFiles: 0, tmpRemoved: await sweepTmp(now), usedBytes: 0, warn: false }
  if (!cfg.dir) return report
  const plan = await planSweep(cfg.dir, cfg.retentionDays, now)
  if (plan.refusal) {
    report.suspicious = plan.refusal.count
    console.warn(`[oq-files] уборка вложений остановлена: ${plan.refusal.reason} Ничего не удалено`)
    await alertSweepRefusal(
      {
        reason: plan.refusal.reason,
        suspicious: plan.refusal.count,
        expired: plan.expire.length,
        orphanRows: plan.noItem + plan.missing.length,
        orphanFiles: plan.orphans.length,
        tmpRemoved: report.tmpRemoved,
      },
      now,
    )
  } else {
    await applySweep(cfg.dir, plan, now, report)
  }
  await measure(cfg.dir, cfg.totalCapBytes, report)
  return report
}
