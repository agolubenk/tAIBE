/**
 * Состояние страниц таблицы (OPS-32). Размер страницы помнится на устройстве отдельно для каждой таблицы; страница —
 * нет: после смены размера или фильтра таблица открывается с первой.
 */
import { useCallback, useEffect, useState } from 'react'
import { DEFAULT_PAGE_SIZE, isPageSize, pageCount, pageSizesUpTo, type PageSize } from '../../shared/paging'

const storageKey = (table: string) => `ops-page-size:${table}`

/** Сохранённый размер; больше max (размер помнился до потолка) — самый большой разрешённый. */
export function readPageSize(table: string, max?: number): PageSize {
  let n: number
  try {
    n = Number(localStorage.getItem(storageKey(table)))
  } catch {
    return DEFAULT_PAGE_SIZE
  }
  if (!isPageSize(n)) return DEFAULT_PAGE_SIZE
  if (max !== undefined && n > max) {
    const allowed = pageSizesUpTo(max)
    return allowed[allowed.length - 1] ?? DEFAULT_PAGE_SIZE
  }
  return n
}

export interface Paging {
  page: number
  pageSize: PageSize
  /** Потолок размера страницы таблицы (CLIENT_PAGE_MAX); нет — все PAGE_SIZES. */
  max?: number
  setPage: (page: number) => void
  setPageSize: (size: PageSize) => void
}

/** `reset` — строка фильтров таблицы: изменилась — снова первая страница. `max` — потолок размера страницы. */
export function usePaging(table: string, reset = '', max?: number): Paging {
  const [pageSize, setSize] = useState<PageSize>(() => readPageSize(table, max))
  const [page, setPage] = useState(1)
  const [seenReset, setSeenReset] = useState(reset)
  if (seenReset !== reset) {
    setSeenReset(reset)
    setPage(1)
  }
  const setPageSize = useCallback(
    (size: PageSize) => {
      setSize(size)
      setPage(1)
      try {
        localStorage.setItem(storageKey(table), String(size))
      } catch {
        /* приватный режим — размер просто не запомнится */
      }
    },
    [table],
  )
  return { page, pageSize, max, setPage, setPageSize }
}

/** Список стал короче открытой страницы (удалили, отфильтровали на сервере) — перейти на последнюю существующую. */
export function useFitPage(paging: Paging, total: number | undefined): void {
  const { page, pageSize, setPage } = paging
  useEffect(() => {
    if (total === undefined) return
    const last = pageCount(total, pageSize)
    if (page > last) setPage(last)
  }, [total, page, pageSize, setPage])
}
