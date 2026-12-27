/**
 * Прокси к Rust-ядру очереди (docs/specs/queue-rust.md): JSON-RPC `POST /rpc` по токену `oq_…` и
 * постепенный перевод /api/oq/v1 (флаг OQ_RUST_PROXY). Сессия владельца консоли Rust не понимает —
 * такие запросы всегда идут в Node.
 */
import { HTTPException } from 'hono/http-exception'
import { getEnv, type OqRustProxyMode } from '../env'

export interface RustRpcError {
  code: number
  message: string
  data?: { status?: number }
}

export function bearerToken(header: string | undefined): string | undefined {
  return header?.match(/^Bearer\s+(\S+)$/i)?.[1]
}

/** Включён ли прокси хотя бы для новых путей /rpc и /ws. */
export function rustRpcEnabled(): boolean {
  const env = getEnv()
  return Boolean(env.queueRustUrl) && env.queueRustProxy !== 'off'
}

/** Режим перевода основных путей /api/oq/v1 (чтение — read/all, запись — all). */
export function rustProxyMode(): OqRustProxyMode {
  return getEnv().queueRustProxy
}

export function rustReadEnabled(): boolean {
  return rustRpcEnabled() && (rustProxyMode() === 'read' || rustProxyMode() === 'all')
}

export function rustWriteEnabled(): boolean {
  return rustRpcEnabled() && rustProxyMode() === 'all'
}

/** Полный перевод API очереди: все пути /api/oq/v1/* и WebSocket идут в Rust. */
export function rustFullProxyEnabled(): boolean {
  return rustRpcEnabled() && rustProxyMode() === 'full'
}

function rpcHttpError(err: RustRpcError): HTTPException {
  const raw = err.data?.status ?? 502
  const status = [400, 401, 403, 404, 409, 410, 413, 415, 422, 429, 500, 503, 507].includes(raw) ? raw : 503
  return new HTTPException(status as 500, { message: err.message })
}

/** Один вызов JSON-RPC на Rust с токеном клиента; возвращает поле result. */
export async function rustRpc(token: string, method: string, params: unknown): Promise<unknown> {
  const { queueRustUrl } = getEnv()
  if (!queueRustUrl) throw new HTTPException(503, { message: 'Rust-ядро не настроено (QUEUE_RUST_URL)' })
  let res: Response
  try {
    res = await fetch(`${queueRustUrl}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(5_000),
    })
  } catch {
    throw new HTTPException(503, { message: 'Rust-ядро недоступно' })
  }
  if (res.status === 401) throw new HTTPException(401, { message: 'Rust-ядро: неверный или отозванный токен' })
  if (!res.ok) throw new HTTPException(503, { message: `Rust-ядро ответило ${res.status}` })
  const body = (await res.json().catch(() => null)) as { result?: unknown; error?: RustRpcError } | null
  if (!body) throw new HTTPException(503, { message: 'Rust-ядро вернуло не JSON-RPC' })
  if (body.error) throw rpcHttpError(body.error)
  return body.result
}
