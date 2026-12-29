/**
 * Подвал таблицы со страницами (OPS-32): «26–50 из 134», размер страницы из PAGE_SIZES, переход по страницам.
 * Строк не больше самого маленького размера — подвала нет: листать нечего.
 */
import { clampPage, pageCount, PAGE_SIZES, pageSizesUpTo, refreshLabel, type PageSize } from '../../shared/paging'
import type { Paging } from '../lib/paging'
import { Button, Select } from './Controls'
import ui from './styles'

/** `refreshMs` — интервал опроса, если он реже базового: большая страница обновляется реже, и это видно в подвале. */
export function Pager({ paging, total, label, refreshMs }: { paging: Paging; total: number; label: string; refreshMs?: number }) {
  if (total <= PAGE_SIZES[0]) return null
  const { pageSize, setPage, setPageSize } = paging
  const page = clampPage(paging.page, total, pageSize)
  const pages = pageCount(total, pageSize)
  const from = (page - 1) * pageSize + 1
  const to = Math.min(total, page * pageSize)
  return (
    <nav className={ui.pager} aria-label={`Страницы: ${label}`}>
      <span className={ui.pagerInfo} aria-live="polite">
        {`${from}–${to} из ${total}`}
        {refreshMs ? <span className={ui.pagerRefresh}>{` · ${refreshLabel(refreshMs)}`}</span> : null}
      </span>
      <label className={ui.pagerSize}>
        <span>Строк</span>
        <Select value={pageSize} onChange={(e) => setPageSize(Number(e.target.value) as PageSize)}>
          {(paging.max === undefined ? PAGE_SIZES : pageSizesUpTo(paging.max)).map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </Select>
      </label>
      {pages > 1 ? (
        <span className={ui.pagerNav}>
          <Button small disabled={page === 1} onClick={() => setPage(1)} aria-label="Первая страница">
            «
          </Button>
          <Button small disabled={page === 1} onClick={() => setPage(page - 1)} aria-label="Предыдущая страница">
            ‹
          </Button>
          <span className={ui.pagerPage}>{`${page} / ${pages}`}</span>
          <Button small disabled={page === pages} onClick={() => setPage(page + 1)} aria-label="Следующая страница">
            ›
          </Button>
          <Button small disabled={page === pages} onClick={() => setPage(pages)} aria-label="Последняя страница">
            »
          </Button>
        </span>
      ) : null}
    </nav>
  )
}
