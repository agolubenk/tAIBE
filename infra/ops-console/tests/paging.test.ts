/**
 * Пагинация таблиц (OPS-32): арифметика страниц; деплои, отчёты, инциденты и алерты — страница, total, порядок с
 * id при равном времени, 400 на размер не из списка, прежний ответ без pageSize; среднее деплоя не зависит от
 * страницы; алерты — фильтры на сервере, ответственные по всему окну, страница алерта из ссылки; подвал таблицы и
 * история версий (4 строки, остальное под кнопкой) — рендер без браузера.
 */
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { beforeEach, describe, expect, it } from 'vitest'
import { api, freshApp, login, OWNER } from './helpers'
import { getDb } from '../server/db/client'
import { alerts, deploys, incidents, reports } from '../server/db/schema'
import {
  CLIENT_PAGE_MAX,
  clampPage,
  DEFAULT_PAGE_SIZE,
  isPageSize,
  pageCount,
  pageRows,
  pageSizesUpTo,
  pageSlice,
  PAGE_SIZES,
  pollEvery,
  refreshLabel,
  slowPoll,
} from '../shared/paging'
import { readPageSize } from '../web/lib/paging'
import { incidentsAfterDeploys } from '../server/incidents/facts'
import type { ReleaseEntry } from '../shared/release'
import { Pager } from '../web/ui/Pager'
import { HISTORY_OPEN, ReleaseHistory } from '../web/pages/deploys/ReleasePanel'
import type { Paging } from '../web/lib/paging'

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const MIN = 60_000

describe('арифметика страниц', () => {
  it('размеры — ровно те, что выбрал владелец; по умолчанию 25', () => {
    expect([...PAGE_SIZES]).toEqual([5, 15, 25, 50, 75, 100, 125, 150, 250, 500])
    expect(DEFAULT_PAGE_SIZE).toBe(25)
    expect(isPageSize(25)).toBe(true)
    expect(isPageSize(30)).toBe(false)
  })
  it('число страниц, страница в пределах, срез', () => {
    expect(pageCount(0, 25)).toBe(1)
    expect(pageCount(26, 25)).toBe(2)
    expect(clampPage(9, 26, 25)).toBe(2)
    expect(clampPage(0, 26, 25)).toBe(1)
    expect(clampPage(Number.NaN, 26, 25)).toBe(1)
    const rows = Array.from({ length: 12 }, (_, i) => i)
    expect(pageSlice(rows, 3, 5)).toEqual([10, 11])
    expect(pageSlice(rows, 99, 5)).toEqual([10, 11])
    expect(pageSlice([], 1, 5)).toEqual([])
  })
  it('интервал опроса — по строкам открытой страницы, а не по выбранному размеру (линза продукта #952)', () => {
    // «Активные» с 3 алертами при размере 500 из «Истории» опрашиваются раз в 15 с, а не в 60 с.
    expect(pageRows({ page: 1, pageSize: 500, total: 3 }, 500)).toBe(3)
    expect(pollEvery(15_000, pageRows({ page: 1, pageSize: 500, total: 3 }, 500))).toBe(15_000)
    expect(slowPoll(15_000, { page: 1, pageSize: 500, total: 3 }, 500)).toBeUndefined()
    // Полная страница из 500 — реже; последняя неполная страница — по своим строкам.
    expect(pageRows({ page: 1, pageSize: 500, total: 1200 }, 500)).toBe(500)
    expect(pageRows({ page: 3, pageSize: 500, total: 1200 }, 500)).toBe(200)
    expect(slowPoll(60_000, { page: 1, pageSize: 500, total: 1200 }, 500)).toBe(240_000)
    // Ответа ещё нет — по выбранному размеру; страница за концом списка — 0 строк.
    expect(pageRows(undefined, 250)).toBe(250)
    expect(pageRows({ page: 4, pageSize: 25, total: 50 }, 25)).toBe(0)
    expect(refreshLabel(240_000)).toBe('обновление раз в 4 мин')
    expect(refreshLabel(80_000)).toBe('обновление раз в 80 с')
    expect(refreshLabel(30_000)).toBe('обновление раз в 30 с')
  })
  it('большая страница опрашивается реже; клиентские таблицы — не больше 250 строк, сохранённые 500 — тоже', () => {
    expect(pollEvery(15_000, 25)).toBe(15_000)
    expect(pollEvery(15_000, 100)).toBe(30_000)
    expect(pollEvery(15_000, 500)).toBe(60_000)
    expect(pollEvery(60_000, 500)).toBe(240_000)
    expect(pageSizesUpTo(CLIENT_PAGE_MAX)).toEqual([5, 15, 25, 50, 75, 100, 125, 150, 250])
    const store = new Map<string, string>([['ops-page-size:infra-objects', '500']])
    const g = globalThis as { localStorage?: unknown }
    const prev = g.localStorage
    g.localStorage = { getItem: (k: string) => store.get(k) ?? null }
    try {
      expect(readPageSize('infra-objects', CLIENT_PAGE_MAX)).toBe(250)
      expect(readPageSize('infra-objects')).toBe(500)
    } finally {
      g.localStorage = prev
    }
  })
})

describe('страницы списков API', () => {
  let a: ReturnType<typeof api>
  beforeEach(async () => {
    const app = await freshApp()
    a = api(app, await login(app))
  })

  it('деплои: страница, total, порядок, среднее по 14 успешным независимо от страницы', async () => {
    // 30 запусков; у пары 10/11 одинаковое время — порядок решает id.
    await getDb()
      .insert(deploys)
      .values(
        Array.from({ length: 30 }, (_, i) => ({
          runKey: String(i + 1),
          workflow: 'deploy-contabo.yml',
          status: 'completed',
          conclusion: i % 3 === 0 ? 'failure' : 'success',
          headSha: `sha${i + 1}`,
          title: `run ${i + 1}`,
          createdAt: new Date(T0 + (i === 10 ? 9 : i) * MIN),
          startedAt: new Date(T0 + i * MIN),
          finishedAt: new Date(T0 + i * MIN + (i + 1) * 1000),
        })),
      )
    const legacy = await a.get('/events/deploys')
    expect(legacy.status).toBe(200)
    expect(legacy.json.deploys).toHaveLength(30)
    expect(legacy.json).not.toHaveProperty('total')

    const p1 = await a.get('/events/deploys?page=1&pageSize=5')
    expect(p1.json).toMatchObject({ page: 1, pageSize: 5, total: 30 })
    expect(p1.json.deploys.map((d: { runKey: string }) => d.runKey)).toEqual(['30', '29', '28', '27', '26'])
    // У запусков 10 и 11 одно время: сначала больший id, и пара не дублируется и не теряется на границе страниц.
    const runs = async (page: number) =>
      (await a.get(`/events/deploys?page=${page}&pageSize=5`)).json.deploys.map((d: { runKey: string }) => d.runKey)
    expect(await runs(4)).toEqual(['15', '14', '13', '12', '11'])
    expect(await runs(5)).toEqual(['10', '9', '8', '7', '6'])
    const p5 = await a.get('/events/deploys?page=5&pageSize=5')
    // Среднее одинаковое на любой странице: оно не считается по строкам страницы.
    expect(p5.json.avgDurationMs).toBe(p1.json.avgDurationMs)
    expect(p5.json.avgOf).toBe(14)

    // Страница за концом — последняя существующая: OFFSET не уходит за таблицу (линза ресурсов #952).
    const far = await a.get('/events/deploys?page=100000&pageSize=5')
    expect(far.json).toMatchObject({ page: 6, total: 30 })
    expect(far.json.deploys.map((d: { runKey: string }) => d.runKey)).toEqual(['5', '4', '3', '2', '1'])
    expect((await a.get('/reports?page=100000&pageSize=5')).json).toMatchObject({ page: 1, total: 0 })
    expect((await a.get('/events/deploys?page=1&pageSize=30')).status).toBe(400)
    expect((await a.get('/events/deploys?page=0&pageSize=5')).status).toBe(400)
  })

  it('деплои по 500: связь с инцидентом — самый ранний в окне, ответ в бюджете', async () => {
    await getDb()
      .insert(deploys)
      .values(
        Array.from({ length: 520 }, (_, i) => ({
          runKey: String(i + 1),
          workflow: 'deploy-contabo.yml',
          status: 'completed',
          conclusion: 'success',
          headSha: `sha${i + 1}`,
          title: `run ${i + 1}`,
          createdAt: new Date(T0 + i * 120 * MIN),
          startedAt: new Date(T0 + i * 120 * MIN - 5 * MIN),
          finishedAt: new Date(T0 + i * 120 * MIN),
        })),
      )
    // У каждого 10-го деплоя два инцидента через 4 и 9 минут — связь с первым.
    await getDb()
      .insert(incidents)
      .values(
        Array.from({ length: 52 }, (_, k) => [4, 9].map((m) => ({
          title: `inc ${k}-${m}`,
          severity: 'critical' as const,
          status: 'resolved' as const,
          startedAt: new Date(T0 + k * 10 * 120 * MIN + m * MIN),
        }))).flat(),
      )
    const res = await a.get('/events/deploys?page=1&pageSize=500')
    expect(res.json).toMatchObject({ page: 1, pageSize: 500, total: 520 })
    expect(res.json.deploys).toHaveLength(500)
    const linked = res.json.deploys.filter((d: { incident: unknown }) => d.incident)
    expect(linked.length).toBe(50)
    expect(linked.every((d: { incident: { afterMin: number } }) => d.incident.afterMin === 4)).toBe(true)
    // Бюджет ответа: 500 строк — меньше 300 КБ JSON без сжатия (замер на этом наборе — в описании PR).
    expect(JSON.stringify(res.json).length).toBeLessThan(300_000)
    // Прямой вызов: тот же результат, без инцидентов — пусто.
    const direct = await incidentsAfterDeploys([{ id: 1, finishedAt: new Date(T0) }, { id: 2, finishedAt: new Date(T0 + 60 * MIN) }])
    expect(direct.get(1)).toMatchObject({ afterMin: 4 })
    expect(direct.has(2)).toBe(false)
  })

  it('отчёты: страница и total; без pageSize — прежний ответ', async () => {
    await getDb()
      .insert(reports)
      .values(
        Array.from({ length: 7 }, (_, i) => ({
          period: 'daily' as const,
          periodStart: new Date(T0 + i * 86_400_000 - 86_400_000),
          periodEnd: new Date(T0 + i * 86_400_000),
          payloadJson: '{"schema":"hrh.ops.report/v1"}',
          deliveryStatus: 'sent' as const,
          createdAt: new Date(T0 + i * 86_400_000),
        })),
      )
    const legacy = await a.get('/reports')
    expect(legacy.json.reports).toHaveLength(7)
    expect(legacy.json).not.toHaveProperty('total')
    const p2 = await a.get('/reports?page=2&pageSize=5')
    expect(p2.json).toMatchObject({ page: 2, pageSize: 5, total: 7 })
    expect(p2.json.reports).toHaveLength(2)
    expect(p2.json.reports[0].periodEnd).toBe(T0 + 86_400_000)
  })

  it('инциденты: total учитывает фильтр статуса', async () => {
    await getDb()
      .insert(incidents)
      .values(
        Array.from({ length: 8 }, (_, i) => ({
          title: `inc ${i + 1}`,
          severity: 'critical' as const,
          status: i < 3 ? ('active' as const) : ('resolved' as const),
          startedAt: new Date(T0 + i * MIN),
        })),
      )
    const open = await a.get('/incidents?status=open&page=1&pageSize=5')
    expect(open.json).toMatchObject({ total: 3, page: 1, pageSize: 5 })
    expect(open.json.incidents.map((i: { title: string }) => i.title)).toEqual(['inc 3', 'inc 2', 'inc 1'])
    const resolved = await a.get('/incidents?status=resolved&page=1&pageSize=5')
    expect(resolved.json.total).toBe(5)
    expect((await a.get('/incidents?status=all')).json).not.toHaveProperty('total')
  })

  it('алерты: фильтры на сервере, ответственные по окну, страница алерта из ссылки', async () => {
    const now = Date.now()
    const rows = await getDb()
      .insert(alerts)
      .values(
        Array.from({ length: 40 }, (_, i) => ({
          fingerprint: `fp-${i}`,
          severity: i % 4 === 0 ? ('critical' as const) : ('warning' as const),
          title: `alert ${i}`,
          object: 'prod',
          status: 'firing' as const,
          acknowledgedBy: i === 0 ? OWNER.email : i === 1 ? 'ops@ops.test' : null,
          startedAt: new Date(now - (i + 1) * MIN),
        })),
      )
      .returning({ id: alerts.id })
    const legacy = await a.get('/alerts?status=firing&days=14')
    expect(legacy.json.alerts).toHaveLength(40)
    expect(legacy.json).not.toHaveProperty('total')
    expect(legacy.json).not.toHaveProperty('owners')
    // Опрос списка ответственных не считает: они — отдельным редким запросом.
    expect((await a.get('/alerts?status=firing&days=14&page=1&pageSize=15')).json).not.toHaveProperty('owners')

    const p1 = await a.get('/alerts?status=firing&days=14&page=1&pageSize=15')
    expect(p1.json).toMatchObject({ page: 1, pageSize: 15, total: 40 })
    expect(p1.json.alerts).toHaveLength(15)
    // Ответственные — по всему окну, хотя «ops@» только на первой странице, а мы смотрим вторую.
    const owners = await a.get('/alerts/owners?status=firing&days=14')
    expect(owners.json.owners).toEqual(['ops@ops.test', OWNER.email].sort())
    expect((await a.get('/alerts?status=firing&days=14&page=99&pageSize=15')).json).toMatchObject({ page: 3, total: 40 })

    expect((await a.get('/alerts?status=firing&days=14&page=1&pageSize=50&severity=critical')).json.total).toBe(10)
    expect((await a.get('/alerts?status=firing&days=14&page=1&pageSize=50&owner=none')).json.total).toBe(38)
    const mine = await a.get('/alerts?status=firing&days=14&page=1&pageSize=50&owner=me')
    expect(mine.json.alerts.map((x: { title: string }) => x.title)).toEqual(['alert 0'])
    expect((await a.get('/alerts?status=firing&days=14&page=1&pageSize=50&owner=ops@ops.test')).json.total).toBe(1)

    // Алерт № 33 (34-й по порядку) при 15 строках — на третьей странице, что бы ни пришло в page.
    const focus = rows[33]!.id
    const f = await a.get(`/alerts?status=firing&days=14&page=1&pageSize=15&focus=${focus}`)
    expect(f.json.page).toBe(3)
    expect(f.json.alerts.some((x: { id: number }) => x.id === focus)).toBe(true)
    // Алерт вне фильтра — страница как просили (10 критичных по 5 — вторая существует).
    const miss = await a.get(`/alerts?status=firing&days=14&page=2&pageSize=5&severity=critical&focus=${rows[1]!.id}`)
    expect(miss.json.page).toBe(2)
  })
})

describe('подвал таблицы и история версий', () => {
  const paging = (page: number, pageSize: number): Paging => ({
    page,
    pageSize: pageSize as Paging['pageSize'],
    setPage: () => {},
    setPageSize: () => {},
  })

  it('подвал: диапазон, размеры, переходы; при ≤ 5 строках его нет', () => {
    const html = renderToString(createElement(Pager, { paging: paging(2, 25), total: 134, label: 'деплои' }))
    expect(html).toContain('26–50 из 134')
    expect(html).toContain('2 / 6')
    for (const n of PAGE_SIZES) expect(html).toContain(`<option value="${n}"`)
    expect(html).toContain('aria-label="Страницы: деплои"')
    expect(renderToString(createElement(Pager, { paging: paging(1, 25), total: 5, label: 'x' }))).toBe('')
    // Одна страница — размер выбрать можно, листать нечего.
    const one = renderToString(createElement(Pager, { paging: paging(1, 25), total: 12, label: 'x' }))
    expect(one).toContain('1–12 из 12')
    expect(one).not.toContain('Следующая страница')
    // Открытая страница за концом списка — показывается последняя.
    expect(renderToString(createElement(Pager, { paging: paging(9, 25), total: 30, label: 'x' }))).toContain('26–30 из 30')
  })

  it('история версий: последние 4, остальные под кнопкой', () => {
    const entry = (n: number): ReleaseEntry => ({
      version: `v.0.${n}.0.0`,
      sha: 'a'.repeat(40),
      setAt: T0 - n * 86_400_000,
      setBy: OWNER.email,
      note: '',
    })
    const six = renderToString(createElement(ReleaseHistory, { history: [9, 8, 7, 6, 5, 4].map(entry) }))
    expect(HISTORY_OPEN).toBe(4)
    expect(six).toContain('v.0.9.0.0')
    expect(six).toContain('v.0.6.0.0')
    expect(six).not.toContain('v.0.5.0.0')
    expect(six).toContain('Показать ещё 2 версии')
    expect(six).toContain('aria-expanded="false"')
    const four = renderToString(createElement(ReleaseHistory, { history: [4, 3, 2, 1].map(entry) }))
    expect(four).toContain('v.0.1.0.0')
    expect(four).not.toContain('Показать ещё')
  })
})
