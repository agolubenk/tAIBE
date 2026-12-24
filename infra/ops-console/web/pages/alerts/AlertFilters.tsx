/** Фильтры активных алертов: важность и ответственный (как в прототипе). */
import { Select } from '../../ui/Controls'
import s from '../pages.module.css'

export interface AlertFilterValue {
  severity: '' | 'critical' | 'warning'
  /** '' — все; 'me' — мои; 'none' — не назначено; иначе email. */
  owner: string
}

/** Запрос страницы алертов: фильтры считает сервер — по всему окну, а не по загруженным строкам (OPS-32). */
export function alertListParams(
  status: 'firing' | 'all',
  f: AlertFilterValue,
  p: { page: number; pageSize: number; focus: number | null },
): string {
  const q = new URLSearchParams({ status, days: '14', page: String(p.page), pageSize: String(p.pageSize) })
  if (f.severity) q.set('severity', f.severity)
  if (f.owner) q.set('owner', f.owner)
  if (p.focus) q.set('focus', String(p.focus))
  return q.toString()
}

export function AlertFilters({
  value,
  onChange,
  owners,
}: {
  value: AlertFilterValue
  onChange: (v: AlertFilterValue) => void
  owners: string[]
}) {
  return (
    <div className={s.filterBar} style={{ padding: '12px 16px 0' }}>
      <Select aria-label="Важность" value={value.severity} onChange={(e) => onChange({ ...value, severity: e.target.value as AlertFilterValue['severity'] })}>
        <option value="">Все уровни</option>
        <option value="critical">Критично</option>
        <option value="warning">Внимание</option>
      </Select>
      <Select aria-label="Ответственный" value={value.owner} onChange={(e) => onChange({ ...value, owner: e.target.value })}>
        <option value="">Все ответственные</option>
        <option value="me">Мои</option>
        <option value="none">Не назначено</option>
        {owners.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </Select>
    </div>
  )
}
