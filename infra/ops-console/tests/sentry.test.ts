import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureException, captureMessage, configureSentry, parseDsn, resetSentry, sentryEnabled, withSpan } from '../server/lib/sentry'

const DSN = 'https://abc123@o4511898867204096.ingest.de.sentry.io/4512668073132112'

function mockFetch() {
  const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = []
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function envelopeEvent(body: string): { header: Record<string, any>; item: Record<string, any>; event: Record<string, any> } {
  const lines = body.split('\n').filter(Boolean)
  return { header: JSON.parse(lines[0]!), item: JSON.parse(lines[1]!), event: JSON.parse(lines[2]!) }
}

afterEach(() => resetSentry())

describe('Sentry: DSN и адреса', () => {
  it('разбирает DSN Sentry', () => {
    expect(parseDsn(DSN)).toEqual({
      origin: 'https://o4511898867204096.ingest.de.sentry.io',
      publicKey: 'abc123',
      projectId: '4512668073132112',
    })
    expect(parseDsn('не-dsn')).toBeNull()
    expect(parseDsn('https://key@host/not-a-number')).toBeNull()
  })

  it('без DSN выключен и не делает запросов', async () => {
    const { calls, fetchImpl } = mockFetch()
    configureSentry(null)
    expect(sentryEnabled()).toBe(false)
    captureException(new Error('тихо'))
    await withSpan({ op: 'test', name: 'test' }, () => 1)
    configureSentry({ dsn: 'мусор', fetchImpl })
    expect(sentryEnabled()).toBe(false)
    expect(calls).toHaveLength(0)
  })
})

describe('Sentry: ошибки', () => {
  it('отправляет событие конвертом в /api/<project>/envelope/ с заголовком авторизации', () => {
    const { calls, fetchImpl } = mockFetch()
    configureSentry({ dsn: DSN, environment: 'production', release: 'ops-console@abc123', fetchImpl, tracesSampleRate: 0 })
    const err = new TypeError('сломалось')
    captureException(err, { tags: { 'http.route': '/api/oq/v1/db/:col/:id' }, extra: { attempt: 2 } })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://o4511898867204096.ingest.de.sentry.io/api/4512668073132112/envelope/')
    expect(calls[0]!.headers['X-Sentry-Auth']).toContain('sentry_key=abc123')
    const { header, item, event } = envelopeEvent(calls[0]!.body)
    expect(header.event_id).toMatch(/^[0-9a-f]{32}$/)
    expect(header.dsn).toBe(DSN)
    expect(item.type).toBe('event')
    expect(item.length).toBe(Buffer.byteLength(JSON.stringify(event)))
    expect(event).toMatchObject({
      platform: 'node',
      level: 'error',
      environment: 'production',
      release: 'ops-console@abc123',
      tags: { 'http.route': '/api/oq/v1/db/:col/:id' },
      extra: { attempt: 2 },
      exception: { values: [{ type: 'TypeError', value: 'сломалось' }] },
    })
    expect(Array.isArray(event.exception.values[0].stacktrace.frames)).toBe(true)
  })

  it('сообщение уходит как logentry', () => {
    const { calls, fetchImpl } = mockFetch()
    configureSentry({ dsn: DSN, fetchImpl })
    captureMessage('консоль стартовала', { level: 'info', tags: { where: 'boot' } })
    const { event } = envelopeEvent(calls[0]!.body)
    expect(event.level).toBe('info')
    expect(event.logentry.formatted).toBe('консоль стартовала')
    expect(event.tags).toEqual({ where: 'boot' })
  })
})

describe('Sentry: замеры и пульс', () => {
  it('транзакция: корневой спан и вложенный — в одном событии', async () => {
    const { calls, fetchImpl } = mockFetch()
    configureSentry({ dsn: DSN, environment: 'production', fetchImpl, tracesSampleRate: 1 })
    const tags: Record<string, string> = { 'http.method': 'POST' }
    const value = await withSpan({ op: 'http.server', name: 'POST /api/oq/v1/db/:col/:id', tags }, async () => {
      await withSpan({ op: 'db.query', name: 'select oq_docs' }, async () => 'ok')
      tags['http.status_code'] = '200'
      return 42
    })
    expect(value).toBe(42)
    expect(calls).toHaveLength(1)
    const { item, event } = envelopeEvent(calls[0]!.body)
    expect(item.type).toBe('transaction')
    expect(event.type).toBe('transaction')
    expect(event.transaction).toBe('POST /api/oq/v1/db/:col/:id')
    expect(event.tags).toEqual({ 'http.method': 'POST', 'http.status_code': '200' })
    expect(event.contexts.trace).toMatchObject({ op: 'http.server', status: 'ok', sampled: true })
    expect(event.contexts.trace.trace_id).toMatch(/^[0-9a-f]{32}$/)
    expect(event.spans).toHaveLength(1)
    expect(event.spans[0]).toMatchObject({ op: 'db.query', description: 'select oq_docs', status: 'ok' })
    expect(event.spans[0].trace_id).toBe(event.contexts.trace.trace_id)
    expect(event.spans[0].parent_span_id).toBe(event.contexts.trace.span_id)
  })

  it('ошибка внутри замера: статус internal_error и исключение пробрасывается', async () => {
    const { calls, fetchImpl } = mockFetch()
    configureSentry({ dsn: DSN, fetchImpl, tracesSampleRate: 1 })
    await expect(
      withSpan({ op: 'job', name: 'job:broken' }, () => {
        throw new Error('бум')
      }),
    ).rejects.toThrow('бум')
    const { event } = envelopeEvent(calls[0]!.body)
    expect(event.contexts.trace.status).toBe('internal_error')
  })

  it('нулевая доля замеров: транзакции не шлются, ошибки шлются', async () => {
    const { calls, fetchImpl } = mockFetch()
    configureSentry({ dsn: DSN, fetchImpl, tracesSampleRate: 0 })
    await withSpan({ op: 'job', name: 'job' }, () => 'ok')
    expect(calls).toHaveLength(0)
    captureException(new Error('есть'))
    expect(calls).toHaveLength(1)
  })


})

describe('Sentry: два приёмника — очередь и ops-панель', () => {
  const OPS_DSN = 'https://ops456@o4511898867204096.ingest.de.sentry.io/4512668567928912'

  it('события с целью ops уходят в проект панели, с целью queue — в проект очереди', () => {
    const { calls, fetchImpl } = mockFetch()
    configureSentry({ dsn: DSN, fetchImpl, tracesSampleRate: 0 }, 'queue')
    configureSentry({ dsn: OPS_DSN, fetchImpl, tracesSampleRate: 0 }, 'ops')
    captureException(new Error('очередь'), { target: 'queue' })
    captureException(new Error('панель'), { target: 'ops' })
    expect(calls.map((c) => c.url)).toEqual([
      'https://o4511898867204096.ingest.de.sentry.io/api/4512668073132112/envelope/',
      'https://o4511898867204096.ingest.de.sentry.io/api/4512668567928912/envelope/',
    ])
    expect(envelopeEvent(calls[1]!.body).event.exception.values[0].value).toBe('панель')
    expect(calls[1]!.headers['X-Sentry-Auth']).toContain('sentry_key=ops456')
  })

  it('если DSN панели не задан — её события не теряются, а идут в приёмник очереди', () => {
    const { calls, fetchImpl } = mockFetch()
    configureSentry({ dsn: DSN, fetchImpl, tracesSampleRate: 0 }, 'queue')
    configureSentry(null, 'ops')
    captureException(new Error('панель без DSN'), { target: 'ops' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://o4511898867204096.ingest.de.sentry.io/api/4512668073132112/envelope/')
  })

  it('транзакция с целью ops уходит в проект панели', async () => {
    const { calls, fetchImpl } = mockFetch()
    configureSentry({ dsn: DSN, fetchImpl, tracesSampleRate: 1 }, 'queue')
    configureSentry({ dsn: OPS_DSN, fetchImpl, tracesSampleRate: 1 }, 'ops')
    await withSpan({ op: 'http.server', name: 'GET /api/overview', target: 'ops' }, () => 'ok')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://o4511898867204096.ingest.de.sentry.io/api/4512668567928912/envelope/')
    expect(envelopeEvent(calls[0]!.body).event.transaction).toBe('GET /api/overview')
  })
})
