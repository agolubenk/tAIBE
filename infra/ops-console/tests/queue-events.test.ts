/**
 * События очереди (docs/specs/queue-rust.md, фаза 2): запись oqWrite сообщает об изменённом документе подписчикам
 * WebSocket страницы (/api/oq/v1/ws) и Rust-ядру (POST /notify) — страница перечитывает коллекцию сразу.
 */
import type { Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serve } from '@hono/node-server'
import { WebSocketServer, WebSocket } from 'ws'
import { freshApp } from './helpers'
import { getEnv, setEnvForTests } from '../server/env'
import { createToken } from '../server/queue/auth'
import { publishQueueChanged, subscribeQueue, type QueueChanged } from '../server/queue/events'
import { oqWrite } from '../server/queue/oq-write'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('события очереди', () => {
  let app: Awaited<ReturnType<typeof freshApp>>
  let wss: WebSocketServer
  let server: Server | undefined
  let port = 0

  beforeAll(async () => {
    app = await freshApp()
    wss = new WebSocketServer({ noServer: true })
    port = await new Promise<number>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', websocket: { server: wss } }, (info) => resolve(info.port)) as Server
    })
  })

  afterAll(async () => {
    wss.close()
    await new Promise<void>((resolve) => {
      if (!server) return resolve()
      server.close(() => resolve())
      setTimeout(resolve, 500)
    })
  })

  it('запись oqWrite уведомляет подписчика изменённым документом', async () => {
    const seen: QueueChanged[] = []
    const unsubscribe = subscribeQueue((e) => seen.push(e))
    try {
      await oqWrite(async (w) => {
        await w.insertDoc({ collection: 'items', id: 's-evt-1', dataJson: '{"title":"x"}', version: 1, updatedBy: 'test', product: 'hr-helper' })
      })
      expect(seen).toEqual([{ collection: 'items', id: 's-evt-1' }])
    } finally {
      unsubscribe()
    }
  })

  it('WebSocket /api/oq/v1/ws: queue.ready и queue.changed', async () => {
    const token = await createToken('ws-test', ['owner'])
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/oq/v1/ws`, { headers: { authorization: `Bearer ${token.token}` } })
    const messages: Array<{ method?: string; params?: Record<string, unknown> }> = []
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())))
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    for (let i = 0; i < 50 && !messages.some((m) => m.method === 'queue.ready'); i++) await wait(20)
    expect(messages.find((m) => m.method === 'queue.ready')).toBeTruthy()

    publishQueueChanged([{ collection: 'items', id: 's-evt-ws' }])
    for (let i = 0; i < 50 && !messages.some((m) => m.method === 'queue.changed'); i++) await wait(20)
    expect(messages.find((m) => m.method === 'queue.changed')?.params).toEqual({ collection: 'items', id: 's-evt-ws' })

    ws.close()
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve())
      setTimeout(resolve, 1000)
    })
  }, 15000)

  it('publish сообщает Rust-ядру POST /notify, если задан QUEUE_RUST_URL', async () => {
    const prev = getEnv()
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response('{"ok":true}', { status: 200 })
    }) as typeof fetch
    setEnvForTests({ queueRustUrl: 'http://rust.test', queueRustInternalToken: 'secret' })
    try {
      publishQueueChanged([{ collection: 'work', id: 'w-1' }])
      for (let i = 0; i < 50 && !calls.length; i++) await wait(20)
      expect(calls[0]?.url).toBe('http://rust.test/notify')
      expect(calls[0]?.init?.method).toBe('POST')
      expect(calls[0]?.init?.headers).toMatchObject({ Authorization: 'Bearer secret' })
      expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ collection: 'work', id: 'w-1' })
    } finally {
      globalThis.fetch = originalFetch
      setEnvForTests({ queueRustUrl: prev.queueRustUrl, queueRustInternalToken: prev.queueRustInternalToken })
    }
  })

  it('без токена WebSocket не открывается', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/oq/v1/ws`)
    await new Promise<void>((resolve) => {
      ws.once('open', () => {
        ws.close()
        resolve()
      })
      ws.once('error', () => resolve())
      ws.once('unexpected-response', () => resolve())
      setTimeout(resolve, 1000)
    })
    expect(ws.readyState).not.toBe(WebSocket.OPEN)
  })
})
