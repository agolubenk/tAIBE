/**
 * Прокси новых путей очереди в Rust-ядро (docs/specs/queue-rust.md): POST /api/oq/v1/rpc и GET /api/oq/v1/ws.
 * Включается флагом OQ_RUST_PROXY (не off) и адресом QUEUE_RUST_URL. Без токена (сессия консоли) /ws уходит
 * в обычный Node-маршрут (queueRoutes).
 */
import { Hono } from 'hono'
import { upgradeWebSocket } from '@hono/node-server'
import { WebSocket } from 'ws'
import { getEnv } from '../env'
import type { QueueEnv } from '../queue/auth'
import { bearerToken, rustRpcEnabled } from '../queue/rust-proxy'

export const queueRustRoutes = new Hono<QueueEnv>()

queueRustRoutes.post('/rpc', async (c) => {
  if (!rustRpcEnabled()) return c.notFound()
  const { queueRustUrl } = getEnv()
  const auth = c.req.header('authorization')
  const body = await c.req.text()
  let res: Response
  try {
    res = await fetch(`${queueRustUrl}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
      body,
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Rust-ядро недоступно' } }, 503)
  }
  return c.body(await res.text(), res.status as 200, {
    'Content-Type': res.headers.get('content-type') ?? 'application/json',
    'Cache-Control': 'no-store',
  })
})

queueRustRoutes.get('/ws', async (c, next) => {
  if (!rustRpcEnabled()) return next()
  const token = bearerToken(c.req.header('authorization')) ?? c.req.query('token')
  if (!token) return next()
  return upgradeWebSocket((_ctx) => {
    let upstream: WebSocket | null = null
    return {
      onOpen(_evt, ws) {
        const base = getEnv().queueRustUrl ?? ''
        const url = `${base.replace(/^http/i, 'ws')}/ws?token=${encodeURIComponent(token)}`
        upstream = new WebSocket(url)
        upstream.on('message', (data) => {
          try {
            ws.send(data.toString())
          } catch {
            // клиент уже отвалился
          }
        })
        upstream.on('close', () => {
          try {
            ws.close()
          } catch {
            // уже закрыт
          }
        })
        upstream.on('error', () => {
          try {
            ws.close()
          } catch {
            // уже закрыт
          }
        })
      },
      onMessage(evt) {
        const raw = evt.data
        const text = typeof raw === 'string' ? raw : raw instanceof ArrayBuffer ? Buffer.from(raw).toString('utf8') : String(raw)
        if (upstream && upstream.readyState === WebSocket.OPEN) upstream.send(text)
      },
      onClose() {
        upstream?.close()
      },
    }
  })(c, next)
})
