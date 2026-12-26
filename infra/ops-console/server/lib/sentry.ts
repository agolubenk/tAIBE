/**
 * Sentry без SDK: ошибки и замеры (транзакции/спаны) через Envelope API.
 * Включён, только когда задан DSN (SENTRY_DSN или настройка «Sentry: DSN» консоли); без него — no-op.
 * Сеть не держит процесс: запись уходит с таймаутом 5 с и не бросает наружу. Секретов в событиях нет —
 * ключ DSN публичный, заголовки запросов и тела пунктов очереди в события не попадают.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'

export interface SentryOptions {
  dsn: string
  environment?: string
  release?: string
  serverName?: string
  tracesSampleRate?: number
  fetchImpl?: typeof fetch
}

interface SentryState {
  dsn: string
  origin: string
  publicKey: string
  projectId: string
  environment: string
  release?: string
  serverName: string
  tracesSampleRate: number
  fetchImpl: typeof fetch
}

export interface Scope {
  tags?: Record<string, string>
  extra?: Record<string, unknown>
  level?: 'fatal' | 'error' | 'warning' | 'info'
  /** Куда слать: очередь задач (queue) или ops-панель (ops). Без цели — очередь, иначе запасной настроенный. */
  target?: SentryTarget
}

export type SentryTarget = 'queue' | 'ops'

export interface SpanOptions {
  op: string
  name: string
  /** Теги можно дополнять прямо в теле fn (например, http.status_code после ответа). */
  tags?: Record<string, string>
  extra?: Record<string, unknown>
  target?: SentryTarget
}

export interface ParsedDsn {
  origin: string
  publicKey: string
  projectId: string
}

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')
const nowSec = (): number => Date.now() / 1000

let states: Record<SentryTarget, SentryState | null> = { queue: null, ops: null }

/** Цель события: указанная (или запасная другая) — чтобы с одним DSN старое поведение сохранялось. */
function pickState(target?: SentryTarget): { state: SentryState; target: SentryTarget } | null {
  if (target) {
    if (states[target]) return { state: states[target], target }
    const other: SentryTarget = target === 'queue' ? 'ops' : 'queue'
    return states[other] ? { state: states[other], target: other } : null
  }
  if (states.queue) return { state: states.queue, target: 'queue' }
  if (states.ops) return { state: states.ops, target: 'ops' }
  return null
}

/** Разбор DSN вида https://<key>@<host>[/prefix]/<project_id>. */
export function parseDsn(dsn: string): ParsedDsn | null {
  try {
    const u = new URL(dsn)
    if (!u.username) return null
    const segs = u.pathname.split('/').filter(Boolean)
    const projectId = segs.pop() ?? ''
    if (!/^\d+$/.test(projectId)) return null
    const prefix = segs.length ? `/${segs.join('/')}` : ''
    return { origin: `${u.protocol}//${u.host}${prefix}`, publicKey: u.username, projectId }
  } catch {
    return null
  }
}

/** Настроить приёмник: queue — проект очереди задач, ops — проект ops-панели. Без target — queue. */
export function configureSentry(opts: SentryOptions | null, target: SentryTarget = 'queue'): void {
  if (!opts?.dsn) {
    states[target] = null
    return
  }
  const p = parseDsn(opts.dsn)
  if (!p) {
    states[target] = null
    console.warn('[ops] SENTRY_DSN не разобран — Sentry выключен')
    return
  }
  const rate = Number(opts.tracesSampleRate)
  states[target] = {
    dsn: opts.dsn,
    ...p,
    environment: opts.environment || 'production',
    release: opts.release || undefined,
    serverName: opts.serverName || hostname(),
    tracesSampleRate: Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0.2,
    fetchImpl: opts.fetchImpl ?? fetch,
  }
}

export function sentryEnabled(): boolean {
  return Boolean(states.queue || states.ops)
}

/** Только для тестов: сбросить конфигурацию. */
export function resetSentry(): void {
  states = { queue: null, ops: null }
}

function stackFrames(err: Error): Array<{ function: string; filename: string; lineno: number; colno: number; in_app: boolean }> {
  const out: Array<{ function: string; filename: string; lineno: number; colno: number; in_app: boolean }> = []
  for (const line of (err.stack || '').split('\n').slice(1)) {
    const m = line.match(/at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?$/)
    if (!m) continue
    const filename = m[2] ?? '<anonymous>'
    out.push({
      function: m[1] || '<anonymous>',
      filename,
      lineno: Number(m[3] ?? 0),
      colno: Number(m[4] ?? 0),
      in_app: !filename.includes('node_modules'),
    })
  }
  return out.reverse()
}

function sendEnvelope(s: SentryState, event: Record<string, unknown>): void {
  const eventId = String(event.event_id)
  const header = JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString(), dsn: s.dsn, sdk: { name: 'taibe.ops-console', version: '1' } })
  const itemType = event.type === 'transaction' ? 'transaction' : 'event'
  const item = JSON.stringify({ type: itemType, content_type: 'application/json', length: Buffer.byteLength(JSON.stringify(event)) })
  const body = `${header}\n${item}\n${JSON.stringify(event)}\n`
  const url = `${s.origin}/api/${s.projectId}/envelope/`
  const headers = {
    'Content-Type': 'application/x-sentry-envelope',
    'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=taibe-ops-console/1, sentry_key=${s.publicKey}`,
  }
  void s
    .fetchImpl(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) })
    .then((res) => { if (!res.ok) console.warn(`[ops] sentry: HTTP ${res.status}`) })
    .catch((err: unknown) => console.warn('[ops] sentry недоступен:', err instanceof Error ? err.message : err))
}

interface ActiveTrace {
  traceId: string
  spanId: string
  op: string
  name: string
  start: number
  spans: Array<Record<string, unknown>>
  tags: Record<string, string>
  extra?: Record<string, unknown>
  target: SentryTarget
}

const als = new AsyncLocalStorage<ActiveTrace>()

function baseEvent(s: SentryState, id: string): Record<string, unknown> {
  return {
    event_id: id,
    timestamp: nowSec(),
    platform: 'node',
    environment: s.environment,
    release: s.release,
    server_name: s.serverName,
  }
}

function traceContext(active: ActiveTrace | undefined): Record<string, unknown> | undefined {
  return active ? { trace: { trace_id: active.traceId, span_id: active.spanId, op: active.op } } : undefined
}

export function captureException(err: unknown, scope: Scope = {}): void {
  const active = als.getStore()
  const picked = pickState(scope.target ?? active?.target)
  if (!picked) return
  const s = picked.state
  const e = err instanceof Error ? err : new Error(String(err))
  const event = {
    ...baseEvent(s, hex(16)),
    level: scope.level ?? 'error',
    logger: 'ops-console',
    tags: scope.tags,
    extra: { ...scope.extra, ...(e.cause !== undefined ? { cause: e.cause instanceof Error ? e.cause.message : String(e.cause) } : {}) },
    contexts: traceContext(active),
    exception: { values: [{ type: e.name || 'Error', value: e.message, stacktrace: { frames: stackFrames(e) } }] },
  }
  sendEnvelope(s, event)
}

export function captureMessage(message: string, scope: Scope = {}): void {
  const active = als.getStore()
  const picked = pickState(scope.target ?? active?.target)
  if (!picked) return
  const s = picked.state
  sendEnvelope(s, {
    ...baseEvent(s, hex(16)),
    level: scope.level ?? 'info',
    logger: 'ops-console',
    logentry: { formatted: message.slice(0, 4000) },
    tags: scope.tags,
    extra: scope.extra,
    contexts: traceContext(active),
  })
}

/**
 * Замер операции: при включённой трассировке отправляет транзакцию (корневой вызов) и её спаны.
 * Исключение пробрасывается как есть — его ловит и отправляет вызывающий код.
 */
export async function withSpan<T>(span: SpanOptions, fn: () => Promise<T> | T): Promise<T> {
  const picked = pickState(span.target)
  if (!picked) return fn()
  const s = picked.state
  const parent = als.getStore()
  if (!parent && !(s.tracesSampleRate > 0 && Math.random() < s.tracesSampleRate)) return fn()
  const start = nowSec()
  const active: ActiveTrace = parent
    ? { traceId: parent.traceId, spanId: hex(8), op: span.op, name: span.name, start, spans: parent.spans, tags: span.tags ?? {}, extra: span.extra, target: parent.target }
    : { traceId: hex(16), spanId: hex(8), op: span.op, name: span.name, start, spans: [], tags: span.tags ?? {}, extra: span.extra, target: picked.target }
  let status = 'ok'
  try {
    return await als.run(active, fn)
  } catch (err) {
    status = 'internal_error'
    throw err
  } finally {
    const end = nowSec()
    if (parent) {
      parent.spans.push({
        trace_id: active.traceId,
        span_id: active.spanId,
        parent_span_id: parent.spanId,
        op: active.op,
        description: active.name,
        start_timestamp: start,
        timestamp: end,
        status,
      })
    } else {
      sendEnvelope(s, {
        ...baseEvent(s, hex(16)),
        type: 'transaction',
        level: 'info',
        transaction: active.name,
        start_timestamp: start,
        timestamp: end,
        logger: 'ops-console',
        tags: active.tags,
        extra: active.extra,
        contexts: { trace: { trace_id: active.traceId, span_id: active.spanId, op: active.op, status, sampled: true } },
        spans: active.spans,
      })
    }
  }
}
