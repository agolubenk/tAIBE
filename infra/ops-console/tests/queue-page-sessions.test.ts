/**
 * Секция «Сессии» на /queue (page-sessions.ts, OPS-107): полоса контекста, передача между соседними сессиями роли,
 * дерево продукт → координатор → роли, «нет данных с …» у продукта без свежей отметки, экранирование. Чистые функции
 * исполняются в vm, как tests/queue-page-team.test.ts.
 */
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { SESSIONS_JS, SESS_PURE } from '../server/queue/page-sessions'

interface Pure {
  oqsHM(sec: unknown, offMin: number): string
  oqsBar(ctx: unknown): { pct: number; label: string; warn: boolean } | null
  oqsFresh(view: unknown, nowMs: number): { state: string; at: number | null }
  oqsCount(view: unknown): number
  oqsRender(view: unknown, nowMs: number, offMin: number): string
}
const ctx: Record<string, unknown> = {}
const NAMES = ['oqsHM', 'oqsBar', 'oqsFresh', 'oqsCount', 'oqsRender']
runInNewContext(`${SESS_PURE}\n${NAMES.map((n) => `this.${n} = ${n};`).join('\n')}`, ctx)
const P = ctx as unknown as Pure

const T = Date.UTC(2026, 11, 3, 0, 20) / 1000 // 03:20 МСК
const NOW = T * 1000
const MSK = 180
const iso = (sec: number) => new Date(sec * 1000).toISOString()
const S = { name: 'taibe-coord-qiuf', line: 'r.qiuf', status: 'idle', t0: T - 7200, t1: T - 600, ctx: 0.9, sub: 0, end: null }
const VIEW = {
  v: 1,
  at: iso(T - 30),
  products: [
    {
      slug: 'taibe',
      at: iso(T - 30),
      roles: [
        { role: 'coord', card: '', cardAt: null, chain: [{ ...S, end: T - 60 }, { ...S, line: 'r.qiuf.k2', name: 'taibe-coord-k2', status: 'busy', t0: T - 300, t1: null, ctx: 0.12, sub: 2 }], hand: [{ at: T - 300, why: 'ctx', ack: 'gone' }] },
        { role: 'boards', card: 'OPS-107', cardAt: T - 900, chain: [{ ...S, name: 'taibe-boards-zsc6', line: 'r.zsc6', status: 'busy', t1: null, ctx: null, sub: 0 }], hand: [] },
      ],
      other: [],
    },
    { slug: 'hr-helper', at: iso(T - 1200), roles: [], other: [{ ...S, name: 'hr-helper-session-s5fk', line: 'r.s5fk', ctx: 0.28 }] },
  ],
}

describe('чистые функции', () => {
  it('время, полоса и свежесть', () => {
    expect(P.oqsHM(T, MSK)).toBe('03:20')
    expect(P.oqsHM(T, 0)).toBe('00:20')
    expect(P.oqsHM(null, MSK)).toBe('')
    expect(P.oqsBar(0.5)).toEqual({ pct: 50, label: '50 %', warn: false })
    expect(P.oqsBar(0.85)!.warn).toBe(true)
    expect(P.oqsBar(1.09)).toEqual({ pct: 100, label: '109 %', warn: true })
    expect(P.oqsBar(null)).toBeNull()
    expect(P.oqsFresh({}, NOW).state).toBe('none')
    expect(P.oqsFresh({ at: iso(T - 599) }, NOW).state).toBe('ok')
    expect(P.oqsFresh({ at: iso(T - 601) }, NOW)).toEqual({ state: 'stale', at: T - 601 })
    expect(P.oqsCount(VIEW)).toBe(3) // закрытая сессия не считается
  })
})

describe('разметка', () => {
  const html = P.oqsRender(VIEW, NOW, MSK)
  it('дерево: координатор, роли под ним; карточка роли; сессии без роли', () => {
    expect(html.indexOf('<b>coord</b>')).toBeLessThan(html.indexOf('<b>boards</b>'))
    expect(html).toMatch(/<b>coord<\/b>.*<ul class="sess-tree"><li class="sess-role"><div class="sess-rh"><b>boards<\/b>/s)
    expect(html).toContain('<span class="sess-card" title="задание 03:05">OPS-107</span>')
    expect(html).toContain('<h4>Сессии без роли</h4>')
    expect(html).toContain('hr-helper-session-s5fk')
  })
  it('цепочка: закрытый предшественник, передача между полосами, наследник со субагентами', () => {
    expect(html).toMatch(/is-end.*закрыта 03:19.*↓ передача 03:15 · порог контекста · предшественник закрыт.*taibe-coord-k2/s)
    expect(html).toContain('работает · с 03:15 · 2 субагента')
    expect(html).toContain('<div class="sess-bar is-warn" role="img" aria-label="Контекст 90 % от точки сжатия"><span style="width:90%"></span><i></i></div>')
    expect(html).toContain('контекст: нет данных')
  })
  it('продукт без свежей отметки — «нет данных с …», свежий — без неё', () => {
    expect(html).toContain('Нет данных с 03:00 — Mac не на связи')
    expect(html.match(/Нет данных с/g)).toHaveLength(1)
    expect(html).toContain('<div class="sess-prod is-stale"><h3>hr-helper')
  })
  it('до первой отметки и пустой продукт', () => {
    expect(P.oqsRender({}, NOW, MSK)).toContain('Mac ещё не прислал')
    expect(P.oqsRender({ v: 1, at: iso(T), products: [{ slug: 'taibe', at: iso(T), roles: [], other: [] }] }, NOW, MSK)).toContain('Сессий нет.')
  })
  it('строка здоровья: счёт по ролям, выше нормы — красным, старше 2 ч — нет данных', () => {
    expect(html).toContain('<p class="sess-health">сессии: <span class="">boards → 1</span> · <span class="">coord → 1</span></p>')
    const three = [1, 2, 3].map((n) => ({ ...S, line: 'r.b' + n, name: 'taibe-backend-' + n }))
    const over = { v: 1, at: iso(T - 30), products: [{ slug: 'taibe', at: iso(T - 30), roles: [{ role: 'backend', card: '', cardAt: null, chain: three, hand: [] }], other: [] }] }
    expect(P.oqsRender(over, NOW, MSK)).toContain('<span class="is-over">backend → 3</span>')
    const old = { v: 1, at: iso(T - 7300), products: [{ slug: 'taibe', at: iso(T - 7300), roles: [{ role: 'coord', card: '', cardAt: null, chain: [{ ...S }], hand: [] }], other: [] }] }
    expect(P.oqsRender(old, NOW, MSK)).toContain('сессии: нет данных')
  })
  it('экранирует строки снимка', () => {
    const evil = { ...VIEW, products: [{ slug: '<b>x', at: iso(T), roles: [{ role: 'r"><img>', card: '<i>', cardAt: null, chain: [{ ...S, name: '<script>' }], hand: [] }], other: [] }] }
    const out = P.oqsRender(evil, NOW, MSK)
    expect(out).not.toMatch(/<script>|<img>|<b>x/)
    expect(out).toContain('&lt;script&gt;')
    expect(out).toContain('<span class="sess-card">&lt;i&gt;</span>')
    expect(out).toContain('<b>r&quot;&gt;&lt;img&gt;</b>')
  })
})

/** Минимальный документ: #agents, details/summary/div, слушатели, таймеры и fetch — шпионы. */
function fakePage(stored: string | null) {
  const listeners: Record<string, (() => void)[]> = {}
  const node = (tag: string): Record<string, any> => ({
    tag, open: false, children: [] as unknown[], innerHTML: '', textContent: '', className: '', id: '',
    appendChild(c: unknown) { this.children.push(c) },
    insertBefore(c: unknown) { this.children.unshift(c) },
    querySelector: () => node('span'),
    addEventListener(t: string, f: () => void) { (listeners[t] ??= []).push(f) },
  })
  const host = node('section')
  const calls: { url: string; headers: Record<string, string> }[] = []
  const timers: unknown[] = []
  const doc = { readyState: 'complete', hidden: false, getElementById: (id: string) => (id === 'agents' ? host : null),
    createElement: node, addEventListener(t: string, f: () => void) { (listeners['doc:' + t] ??= []).push(f) } }
  const env = {
    document: doc, Date, JSON, String, Math, isFinite,
    localStorage: { getItem: () => stored, setItem() {}, removeItem() {} },
    setInterval: (f: unknown) => { timers.push(f); return timers.length },
    clearInterval() {},
    fetch: (url: string, o: { headers: Record<string, string> }) => {
      calls.push({ url, headers: o.headers })
      return Promise.resolve({ status: 200, ok: true, headers: { get: () => 'W/"sess-1"' }, json: () => Promise.resolve({ v: 1, at: new Date().toISOString(), products: [] }) })
    },
  }
  runInNewContext(SESSIONS_JS, env)
  return { host, calls, timers, doc, fire: (t: string) => (listeners[t] ?? []).forEach((f) => f()) }
}

describe('DOM-часть', () => {
  it('свёрнута — ноль запросов; раскрыта — запрос и опрос с If-None-Match; скрытая вкладка — без запросов', async () => {
    const pg = fakePage(null)
    const box = pg.host.children[0]
    expect(box.tag).toBe('details')
    expect(box.className).toBe('sess') // не .card: бот снимает #agents .card
    pg.fire('doc:visibilitychange')
    expect(pg.calls).toHaveLength(0)
    expect(pg.timers).toHaveLength(0)
    box.open = true
    pg.fire('toggle')
    expect(pg.calls).toEqual([{ url: '/api/oq/v1/sessions', headers: { Accept: 'application/json' } }])
    expect(pg.timers).toHaveLength(1)
    await new Promise((r) => setTimeout(r, 0))
    ;(pg.timers[0] as () => void)()
    expect(pg.calls[1]!.headers['If-None-Match']).toBe('W/"sess-1"')
    pg.doc.hidden = true
    ;(pg.timers[0] as () => void)()
    expect(pg.calls).toHaveLength(2)
  })
  it('раскрытая в прошлый раз — раскрыта и спрашивает сразу', () => {
    const pg = fakePage('1')
    expect(pg.host.children[0].open).toBe(true)
    expect(pg.calls).toHaveLength(1)
  })

  it('свёрнута — без запросов: запрос только из load(), а она выходит при закрытой секции или скрытой вкладке', () => {
    expect(SESSIONS_JS).toContain("if (!box || !box.open || document.hidden) return;")
    expect(SESSIONS_JS).toContain("h['If-None-Match'] = etag")
    expect(SESSIONS_JS).toContain("document.getElementById('agents')")
    expect(SESSIONS_JS).not.toMatch(/className = '[^']*\bcard\b/) // бот снимает #agents .card
    expect((SESSIONS_JS.match(/fetch\(/g) ?? []).length).toBe(1)
  })
})
