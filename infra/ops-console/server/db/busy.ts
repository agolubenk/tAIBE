/**
 * Отказ «база занята» (SQLITE_BUSY / SQLITE_LOCKED). Ночной бэкап держит блокировку 6–21 с, консоль ждёт её 2 с
 * (BUSY_TIMEOUT_MS) и получает SQLITE_BUSY: это не поломка консоли, а отказ «занято, повторите» — 503, а не 500.
 * libsql несёт строковый code и числовой rawCode, drizzle прячет ошибку в cause-цепочке — ищем во всех трёх.
 */
const BUSY_CODES = ['SQLITE_BUSY', 'SQLITE_LOCKED']
const BUSY_RAW = new Set([5, 6])

export function isBusyError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > 5) return false
  const e = err as { code?: unknown; rawCode?: unknown; cause?: unknown }
  if (typeof e.code === 'string' && BUSY_CODES.some((c) => e.code === c || (e.code as string).startsWith(`${c}_`))) return true
  // Расширенные коды (SQLITE_BUSY_RECOVERY 261, SQLITE_BUSY_SNAPSHOT 517, SQLITE_LOCKED_SHAREDCACHE 262) несут базовый
  // код в младшем байте.
  if (typeof e.rawCode === 'number' && BUSY_RAW.has(e.rawCode & 0xff)) return true
  return isBusyError(e.cause, depth + 1)
}
