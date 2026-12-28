/**
 * Страницы списков API (OPS-32): `?page=&pageSize=`. Без `pageSize` список отдаётся по-старому — его читают поиск в
 * меню, страница хоста и таблица объектов. Размер — только из PAGE_SIZES: 500 строк — потолок одного ответа.
 */
import { z } from 'zod'
import { clampPage, isPageSize } from '../../shared/paging'

export const pagingQuery = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce
    .number()
    .int()
    .refine(isPageSize, { message: 'размер страницы — 5, 15, 25, 50, 75, 100, 125, 150, 250 или 500' })
    .optional(),
})

export type PagingQuery = z.infer<typeof pagingQuery>

/** LIMIT/OFFSET страницы; без pageSize — прежний предел списка. */
export function pageWindow(q: PagingQuery, legacyLimit: number): { limit: number; offset: number } {
  if (!q.pageSize) return { limit: legacyLimit, offset: 0 }
  return { limit: q.pageSize, offset: (q.page - 1) * q.pageSize }
}

/** Поля страницы в ответе — только когда страницу просили. */
export const pageFields = (q: PagingQuery, total: number) => (q.pageSize ? { page: q.page, pageSize: q.pageSize, total } : {})

/**
 * Окно страницы в пределах списка: сначала total, потом LIMIT/OFFSET — ?page=100000 не уводит OFFSET за конец таблицы
 * (линза ресурсов #952: сортировка без индекса держала бы page × pageSize строк). Без pageSize total не считается.
 */
export async function clampedWindow(
  q: PagingQuery,
  legacyLimit: number,
  countRows: () => Promise<number>,
): Promise<{ paging: PagingQuery; total: number | null; limit: number; offset: number }> {
  if (!q.pageSize) return { paging: q, total: null, ...pageWindow(q, legacyLimit) }
  const total = await countRows()
  const paging = { ...q, page: clampPage(q.page, total, q.pageSize) }
  return { paging, total, ...pageWindow(paging, legacyLimit) }
}
