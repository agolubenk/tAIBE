/**
 * Прокси очереди в Rust-ядро (docs/specs/queue-rust.md): POST /api/oq/v1/rpc и GET /api/oq/v1/ws.
 * Включается флагом OQ_RUST_PROXY (не off) и адресом QUEUE_RUST_URL. В режиме all весь /api/oq/v1/* (включая
 * cookie/CSRF и WebSocket сессии владельца) уходит в Rust; иначе без токена (сессия консоли) /ws остаётся в Node.
 */
import { Hono, type Context } from 'hono'
import { upgradeWebSocket } from '@hono/node-server'
import { WebSocket } from 'ws'
import { getEnv } from '../env'
import type { QueueEnv } from '../queue/auth'
import { bearerToken, rustFullProxyEnabled, rustRpcEnabled } from '../queue/rust-proxy'

export const queueRustRoutes = new Hono<QueueEnv>()

/**
 * Пути, которых нет в Rust-ядре: в режиме full их обслуживает Node, иначе они отвечают 404 (так пропадал
 * облачный лимит ролей /team/cloud — «Роли» на /queue молча не сохранялись).
 */
const NODE_ONLY_PATHS = new Set(['/api/oq/v1/team/cloud'])

/**
 * Полный перевод API очереди на Rust (OQ_RUST_PROXY=all): любой путь /api/oq/v1/* (кроме WebSocket —
 * у него свой upgrade-маршрут) уходит в Rust как есть, с cookie/CSRF/токеном клиента. Поток тела не буферизуем:
 * так вложения до 20 МБ идут одним потоком, как раньше.
 */
export async function queueRustProxy(c: Context, next: () => Promise<void>): Promise<Response | void> {
  if (!rustFullProxyEnabled() || c.req.path === '/api/oq/v1/ws' || c.req.path === '/api/oq/v1/rpc' || NODE_ONLY_PATHS.has(c.req.path)) {
    await next()
    return
  }
  const { queueRustUrl } = getEnv()
  const url = new URL(c.req.url)
  const headers = new Headers(c.req.raw.headers)
  headers.delete('host')
  headers.delete('connection')
  headers.delete('accept-encoding')
  const method = c.req.method
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : c.req.raw.body,
    duplex: 'half',
    redirect: 'manual',
    signal: AbortSignal.timeout(60_000),
  }
  let res: Response
  try {
    res = await fetch(`${queueRustUrl}${c.req.path}${url.search}`, init)
  } catch {
    return c.json({ error: 'Rust-ядро недоступно' }, 503)
  }
  const outHeaders = new Headers(res.headers)
  outHeaders.delete('content-encoding')
  outHeaders.delete('content-length')
  return new Response(res.body, { status: res.status, headers: outHeaders })
}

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
  // Cookie-сессию владельца переводим в Rust только в режиме full: там уже требуется SSO-env у контейнера.
  const cookie = rustFullProxyEnabled() ? c.req.header('cookie') : undefined
  if (!token && !cookie) return next()
  return upgradeWebSocket((_ctx) => {
    let upstream: WebSocket | null = null
    return {
      onOpen(_evt, ws) {
        const base = getEnv().queueRustUrl ?? ''
        const url = `${base.replace(/^http/i, 'ws')}/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`
        upstream = new WebSocket(url, { headers: cookie ? { Cookie: cookie } : {} })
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
