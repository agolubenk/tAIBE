/**
 * Сессии и агенты Mac (queue/sessions.ts, OPS-107): Нерв шлёт PUT /sessions срез своего продукта его токеном, секция
 * «Сессии» на /queue читает GET /sessions. Настройка, а не документ очереди: отметка не меняет ETag списка work.
 * Схема строгая — свободного текста в снимке нет; продукты — только видимые токену.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { freshApp } from './helpers'
import { createToken } from '../server/queue/auth'

type App = Awaited<ReturnType<typeof freshApp>>
let app: App
let hr: string
let tb: string
let reader: string
let owner: string

async function call(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(`/api/oq/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  })
  const text = await res.text()
  return { status: res.status, etag: res.headers.get('ETag'), json: (text ? JSON.parse(text) : null) as Record<string, any> }
}

const S = { name: 'taibe-boards-zsc6', line: 'r.zsc6', status: 'busy', t0: 1_796_300_000, t1: null, ctx: 0.42, sub: 1, end: null }
const ROLE = { role: 'boards', card: 'OPS-107', cardAt: 1_796_300_100, chain: [S], hand: [] }
const slice = (slug: string, roles: unknown[] = [ROLE], other: unknown[] = []) => ({ v: 1, products: [{ slug, roles, other }] })

beforeAll(async () => {
  app = await freshApp()
  hr = (await createToken('nerve-hr', ['read', 'agent'])).token
  tb = (await createToken('nerve-taibe', ['read', 'agent'], { products: ['taibe'] })).token
  reader = (await createToken('sess-reader', ['read'], { products: ['taibe'] })).token
  owner = (await createToken('sess-owner', ['owner'])).token
})

describe('PUT/GET /sessions', () => {
  it('до первой отметки — пусто; срез — с временем сервера, без имени токена', async () => {
    expect((await call(reader, 'GET', '/sessions')).json).toEqual({})
    const before = Date.now()
    const put = await call(tb, 'PUT', '/sessions', slice('taibe'))
    expect(put.status).toBe(200)
    expect(put.json.products).toEqual(['taibe'])
    const got = (await call(reader, 'GET', '/sessions')).json
    expect(got.products).toEqual([{ ...slice('taibe').products[0], at: got.at }])
    expect(Date.parse(got.at)).toBeGreaterThanOrEqual(before - 1000) // часам Mac не верим
    expect(JSON.stringify(got)).not.toContain('nerve-taibe')
  })

  it('срезы продуктов сливаются; токен видит и пишет только свои продукты', async () => {
    const other = { ...S, name: 'hr-helper-session-s5fk', line: 'r.s5fk', status: 'idle', t1: 1_796_300_500 }
    expect((await call(hr, 'PUT', '/sessions', slice('hr-helper', [], [other]))).json.products).toEqual(['hr-helper'])
    // Токен tAIBE не видит HR: его срез HR отброшен, принятых нет; HR остаётся прежним.
    expect((await call(tb, 'PUT', '/sessions', slice('hr-helper', []))).json.products).toEqual([])
    const all = (await call(owner, 'GET', '/sessions')).json
    expect(all.products.map((p: { slug: string }) => p.slug)).toEqual(['hr-helper', 'taibe'])
    expect(all.products[0].other).toEqual([other])
    expect((await call(reader, 'GET', '/sessions')).json.products.map((p: { slug: string }) => p.slug)).toEqual(['taibe'])
  })

  it('ETag: повтор — 304; отметка невидимого продукта тег читателя не меняет, своего — меняет', async () => {
    const first = await call(reader, 'GET', '/sessions')
    expect(first.etag).toMatch(/^W\/"sess-/)
    expect((await call(reader, 'GET', '/sessions', undefined, { 'If-None-Match': first.etag! })).status).toBe(304)
    await new Promise((r) => setTimeout(r, 5))
    await call(hr, 'PUT', '/sessions', slice('hr-helper', []))
    expect((await call(reader, 'GET', '/sessions', undefined, { 'If-None-Match': first.etag! })).status).toBe(304)
    await call(tb, 'PUT', '/sessions', slice('taibe'))
    expect((await call(reader, 'GET', '/sessions', undefined, { 'If-None-Match': first.etag! })).status).toBe(200)
  })

  it('отметка не меняет ETag списка work', async () => {
    const tag = (await call(reader, 'GET', '/db/work')).etag
    await call(tb, 'PUT', '/sessions', slice('taibe'))
    expect((await call(reader, 'GET', '/db/work', undefined, tag ? { 'If-None-Match': tag } : {})).status).toBe(304)
  })

  it('OPS-129: счёт worktree и открытых PR продукта — необязательный, строгий; читателю отдаётся как есть', async () => {
    const stats = { wt: 9, wtLimit: 10, prs: 41, prsAt: 1_796_300_300 }
    const body = { v: 1, products: [{ ...slice('taibe').products[0], stats }] }
    expect((await call(tb, 'PUT', '/sessions', body)).status).toBe(200)
    expect((await call(reader, 'GET', '/sessions')).json.products[0].stats).toEqual(stats)
    expect((await call(tb, 'PUT', '/sessions', { v: 1, products: [{ ...slice('taibe').products[0], stats: { ...stats, wt: null, prs: null, prsAt: null } }] })).status).toBe(200)
    for (const bad of [{ ...stats, repo: '/Users/x' }, { ...stats, wt: -1 }, { ...stats, prs: 1.5 }, { ...stats, wtLimit: 0 }, { ...stats, prs: '41' }]) {
      expect((await call(tb, 'PUT', '/sessions', { v: 1, products: [{ ...slice('taibe').products[0], stats: bad }] })).status, JSON.stringify(bad)).toBe(400)
    }
    expect((await call(tb, 'PUT', '/sessions', slice('taibe'))).status, 'старый Нерв без stats').toBe(200)
  })

  it('свободного текста нет: чужое поле, текст вне шаблона и размеры — 400; читатель не пишет', async () => {
    expect((await call(reader, 'PUT', '/sessions', slice('taibe'))).status).toBe(403)
    const bad = [
      slice('taibe', [{ ...ROLE, prompt: 'секрет' }]),
      slice('taibe', [{ ...ROLE, chain: [{ ...S, note: 'x' }] }]),
      slice('taibe', [{ ...ROLE, card: 'fix the bug' }]),
      slice('taibe', [{ ...ROLE, chain: [{ ...S, name: 'Мой чат' }] }]),
      slice('taibe', [{ ...ROLE, chain: [{ ...S, line: '/Users/x' }] }]),
      slice('taibe', [{ ...ROLE, chain: [{ ...S, status: 'thinking' }] }]),
      slice('taibe', [{ ...ROLE, chain: [{ ...S, ctx: 3 }] }]),
      slice('taibe', [{ ...ROLE, chain: [S, S, S, S], hand: [] }]),
      slice('taibe', [{ ...ROLE, chain: [S, S], hand: [] }]),
      slice('Tai Be'),
      { v: 1, products: [slice('taibe').products[0], slice('taibe').products[0]] },
      { ...slice('taibe'), at: '2000-01-01T00:00:00Z' },
      { v: 2, products: [] },
    ]
    for (const body of bad) expect((await call(tb, 'PUT', '/sessions', body)).status, JSON.stringify(body)).toBe(400)
    const hand = { at: 1_796_300_200, why: 'ctx', ack: 'wait' }
    expect((await call(tb, 'PUT', '/sessions', slice('taibe', [{ ...ROLE, chain: [S, { ...S, line: 'r.zsc6.k2' }], hand: [hand] }]))).status).toBe(200)
    expect((await call(tb, 'PUT', '/sessions', `{"v":1,"products":[],"pad":"${'x'.repeat(70 * 1024)}"}`)).status).toBe(413)
  })

  it('одновременные срезы двух продуктов не теряют друг друга (запись идёт цепочкой)', async () => {
    const writes = []
    for (let i = 0; i < 5; i++) {
      writes.push(call(hr, 'PUT', '/sessions', slice('hr-helper')))
      writes.push(call(tb, 'PUT', '/sessions', slice('taibe')))
    }
    const res = await Promise.all(writes)
    expect(res.every((r) => r.status === 200)).toBe(true)
    const all = (await call(owner, 'GET', '/sessions')).json
    const slugs = ((all.products as Array<{ slug: string }>) || []).map((p) => p.slug).sort()
    expect(slugs).toContain('hr-helper')
    expect(slugs).toContain('taibe')
  })
})
