/**
 * Прокси к Rust-ядру очереди (docs/specs/queue-rust.md): POST /api/oq/v1/rpc и постепенный перевод чтения
 * /api/oq/v1/db/* по флагу OQ_RUST_PROXY. Фейковый Rust слушает локальный порт.
 */
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { freshApp } from './helpers'
import { setEnvForTests } from '../server/env'
import { createToken } from '../server/queue/auth'

describe('прокси очереди в Rust', () => {
  let rust: Server
  let rustUrl = ''
  let app: Awaited<ReturnType<typeof freshApp>>
  let token = ''
  const calls: Array<{ method?: string; params?: Record<string, unknown>; auth?: string }> = []

  beforeAll(async () => {
    rust = createServer((req, res) => {
      if (req.url?.startsWith('/api/oq/v1/files')) {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ path: req.url, cookie: req.headers.cookie ?? null, method: req.method }))
        return
      }
      let raw = ''
      req.on('data', (c) => (raw += c.toString()))
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { id?: number; method?: string; params?: Record<string, unknown> }
        calls.push({ method: body.method, params: body.params, auth: req.headers.authorization })
        res.setHeader('content-type', 'application/json')
        if (body.method === 'queue.list') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { collection: 'items', docs: [{ id: 'rust-1', data: {}, version: 1, product: 'hr-helper' }] } }))
          return
        }
        if (body.method === 'queue.get') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: null }))
          return
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { pong: true } }))
      })
    })
    rustUrl = await new Promise<string>((resolve) => {
      rust.listen(0, '127.0.0.1', () => {
        const addr = rust.address()
        resolve(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`)
      })
    })
    setEnvForTests({ queueRustUrl: rustUrl, queueRustProxy: 'rpc' })
    app = await freshApp()
    token = (await createToken('rust-proxy-test', ['owner'])).token
  })

  afterAll(async () => {
    setEnvForTests({ queueRustUrl: undefined, queueRustProxy: 'off' })
    await new Promise<void>((resolve) => rust.close(() => resolve()))
  })

  it('POST /api/oq/v1/rpc проксирует JSON-RPC в Rust с токеном клиента', async () => {
    const res = await app.request('/api/oq/v1/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'queue.ping' }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 7, result: { pong: true } })
    expect(calls.at(-1)?.auth).toBe(`Bearer ${token}`)
  })

  it('OQ_RUST_PROXY=read переводит GET /db/:col на queue.list', async () => {
    setEnvForTests({ queueRustProxy: 'read' })
    const res = await app.request('/api/oq/v1/db/items', { headers: { Authorization: `Bearer ${token}` } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ docs: [{ id: 'rust-1', data: {}, version: 1, product: 'hr-helper' }] })
    expect(calls.at(-1)?.method).toBe('queue.list')
  })

  it('OQ_RUST_PROXY=full — весь /api/oq/v1/* и сессионная cookie уходят в Rust', async () => {
    setEnvForTests({ queueRustProxy: 'full' })
    const res = await app.request('/api/oq/v1/files/summary?item=i-1', { headers: { cookie: 'ops_session=abc' } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ path: '/api/oq/v1/files/summary?item=i-1', cookie: 'ops_session=abc', method: 'GET' })
  })

  it('OQ_RUST_PROXY=full — облачный лимит ролей (/team/cloud) остаётся в Node, а не 404 от Rust', async () => {
    setEnvForTests({ queueRustProxy: 'full' })
    const res = await app.request('/api/oq/v1/team/cloud', { headers: { Authorization: `Bearer ${token}` } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ limit: 0 })
  })

  it('OQ_RUST_PROXY=full — /products, /history и /changes?paged=1 обслуживает Node (Rust их не умеет)', async () => {
    setEnvForTests({ queueRustProxy: 'full' })
    const products = await app.request('/api/oq/v1/products', { headers: { Authorization: `Bearer ${token}` } })
    expect(products.status).toBe(200)
    const pj = (await products.json()) as { products?: Array<{ slug: string; name?: string }> }
    expect(Array.isArray(pj.products)).toBe(true)
    expect(pj.products?.some((p) => p.slug === 'hr-helper')).toBe(true)

    const history = await app.request('/api/oq/v1/history/items/no-such', { headers: { Authorization: `Bearer ${token}` } })
    expect(history.status).toBe(200)
    expect(Array.isArray(((await history.json()) as { events?: unknown[] }).events ?? [])).toBe(true)

    const paged = await app.request('/api/oq/v1/changes?col=items&paged=1', { headers: { Authorization: `Bearer ${token}` } })
    expect(paged.status).toBe(200)
    const pj2 = (await paged.json()) as { collections?: unknown }
    expect(typeof pj2.collections).toBe('object')
  })

  it('OQ_RUST_PROXY=full — мутация по cookie без X-Ops-Csrf получает 403, как в Node', async () => {
    setEnvForTests({ queueRustProxy: 'full' })
    const denied = await app.request('/api/oq/v1/files', {
      method: 'POST',
      headers: { cookie: 'ops_session=abc', 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array([1, 2, 3]),
    })
    expect(denied.status).toBe(403)
    const allowed = await app.request('/api/oq/v1/files/summary?item=i-1', { headers: { cookie: 'ops_session=abc' } })
    expect(allowed.status).toBe(200)
  })

  it('OQ_RUST_PROXY=off — /api/oq/v1/rpc не отвечает', async () => {
    setEnvForTests({ queueRustProxy: 'off' })
    const res = await app.request('/api/oq/v1/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'queue.ping' }),
    })
    expect(res.status).toBe(404)
  })
})
