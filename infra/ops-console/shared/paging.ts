/**
 * Пагинация таблиц консоли (OPS-32, решение владельца 27.11): размеры страницы и арифметика страниц — одна для
 * сервера и веба. Без zod: файл попадает в web-бандл.
 */
export const PAGE_SIZES = [5, 15, 25, 50, 75, 100, 125, 150, 250, 500] as const
export type PageSize = (typeof PAGE_SIZES)[number]
export const DEFAULT_PAGE_SIZE: PageSize = 25

export const isPageSize = (n: number): n is PageSize => (PAGE_SIZES as readonly number[]).includes(n)

/** Ответ списка со страницами: строки текущей страницы и сколько всего. */
export interface PageInfo {
  page: number
  pageSize: number
  total: number
}

export const pageCount = (total: number, pageSize: number) => Math.max(1, Math.ceil(total / pageSize))

/** Страница в пределах [1, число страниц]: список стал короче — последняя существующая. */
export const clampPage = (page: number, total: number, pageSize: number) =>
  Math.min(Math.max(1, Math.trunc(page) || 1), pageCount(total, pageSize))

/**
 * Интервал опроса страницы: большая страница — реже (≤ 50 строк — base, ≤ 150 — ×2, больше — ×4). 500 строк алертов
 * раз в 15 с — 150–250 КБ JSON на каждый опрос на 3G (линза ресурсов #952, «Африка-тест»).
 */
export const pollEvery = (baseMs: number, pageSize: number) => baseMs * (pageSize <= 50 ? 1 : pageSize <= 150 ? 2 : 4)

/**
 * Строк на открытой странице ответа; ответа ещё нет — размер страницы. Интервал опроса считается по ним, а не по
 * выбранному размеру (линза продукта #952): размер 500 из «Истории» алертов помнится и для «Активных», и 3 сработавших
 * алерта опрашивались бы раз в 60 с вместо 15 с.
 */
export function pageRows(info: PageInfo | undefined, pageSize: number): number {
  if (!info) return pageSize
  return Math.max(0, Math.min(info.pageSize, info.total - (info.page - 1) * info.pageSize))
}

/** Интервал опроса открытой страницы, если он реже базового — для подписи в подвале; не реже — undefined. */
export function slowPoll(baseMs: number, info: PageInfo | undefined, pageSize: number): number | undefined {
  const ms = pollEvery(baseMs, pageRows(info, pageSize))
  return ms > baseMs ? ms : undefined
}

/** Подпись редкого опроса для подвала: «раз в 4 мин», «раз в 80 с». */
export const refreshLabel = (ms: number) => `обновление раз в ${ms % 60_000 === 0 ? `${ms / 60_000} мин` : `${Math.round(ms / 1000)} с`}`

/**
 * Потолок страницы таблиц, которые уже целиком в браузере и рисуются без виртуализации (объекты, контейнеры): раньше
 * объекты резались на 300 строк — слабый телефон рисует 500 строк заметно дольше. Серверные списки — до 500.
 */
export const CLIENT_PAGE_MAX: PageSize = 250

/** Размеры страницы не больше max — для подвала и сохранённого размера. */
export const pageSizesUpTo = (max: number): PageSize[] => PAGE_SIZES.filter((n) => n <= max)

/** Строки одной страницы — для списков, которые уже целиком в браузере. */
export function pageSlice<T>(rows: readonly T[], page: number, pageSize: number): T[] {
  const p = clampPage(page, rows.length, pageSize)
  return rows.slice((p - 1) * pageSize, p * pageSize)
}
