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

/**
 * Хранилище очереди недоступно (Postgres досок не отвечает, нет связи, истёк lock_timeout или statement_timeout) —
 * 503, а не 500: спека TB-28 §5.7. Это не только SQLITE_BUSY: классы SQLSTATE 08 (обрыв связи), 57P0x (выключение
 * сервера), 55P03 (lock_not_available), 53300 (too_many_connections), 57014 (query_canceled — statement_timeout роли),
 * 25P03 (idle_in_transaction_session_timeout роли) и сетевые коды Node — всё в cause-цепочке drizzle.
 */
const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'EPIPE', 'EAI_AGAIN',
  '08000', '08001', '08003', '08006', '57P01', '57P02', '57P03', '55P03', '53300', '57014', '25P03',
])

export function isDbUnavailableError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > 5) return false
  const e = err as { code?: unknown; message?: unknown; cause?: unknown }
  if (typeof e.code === 'string' && UNAVAILABLE_CODES.has(e.code)) return true
  if (typeof e.code === 'string' && /^08\d{3}$/.test(e.code)) return true
  // Пул pg при «чёрной дыре» (пакеты дропаются) отдаёт ошибку без code: connectionTimeoutMillis или обрыв сокета.
  if (typeof e.message === 'string' && /connection timeout|timeout exceeded when trying to connect|connection terminated|client has encountered a connection error/i.test(e.message)) return true
  return isDbUnavailableError(e.cause, depth + 1)
}
