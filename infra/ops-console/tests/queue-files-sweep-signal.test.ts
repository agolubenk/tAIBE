/**
 * OPS-172: в режиме OQ_RUST_PROXY=full уборку вложений ведёт queue-rust, и об её остановке консоль узнаёт
 * по внутреннему RPC — сигнал в Sentry не чаще раза в сутки.
 */
import { createServer, type Server } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { freshApp } from './helpers'
import { setEnvForTests } from '../server/env'
import { configureSentry, resetSentry } from '../server/lib/sentry'
import { resetSweepRefusalAlerts, signalRustFilesSweep } from '../server/queue/files/sweep'
import { writeMarker } from '../server/settings/store'

const DSN = 'https://abc123@o4511898867204096.ingest.de.sentry.io/4512668073132112'
const HOUR = 3_600_000

describe('сигнал об остановленной уборке queue-rust (OPS-172)', () => {
  let rust: Server
  let rustUrl = ''
  let last: unknown = null
  let rpcCalls = 0
  let bodies: string[] = []

  beforeAll(async () => {
    rust = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c.toString()))
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { id?: number; method?: string }
        rpcCalls++
        res.setHeader('content-type', 'application/json')
        if (body.method === 'queue.filesSweep' && req.headers.authorization === 'Bearer internal-secret') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: last }))
          return
        }
        res.statusCode = 401
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32001, message: 'unauthorized' } }))
      })
    })
    rustUrl = await new Promise<string>((resolve) => {
      rust.listen(0, '127.0.0.1', () => {
        const addr = rust.address()
        resolve(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`)
      })
    })
  })

  beforeAll(async () => {
    await freshApp()
  })

  beforeEach(async () => {
    last = null
    rpcCalls = 0
    bodies = []
    resetSweepRefusalAlerts()
    await writeMarker('oq-files-suspicious', 0)
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''))
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    configureSentry({ dsn: DSN, fetchImpl, tracesSampleRate: 0 })
    setEnvForTests({ queueRustUrl: rustUrl, queueRustProxy: 'full', queueRustInternalToken: 'internal-secret' })
  })

  afterEach(() => {
    resetSentry()
    setEnvForTests({ queueRustUrl: undefined, queueRustProxy: 'off', queueRustInternalToken: undefined })
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => rust.close(() => resolve()))
  })

  const refused = {
    at: Date.now(),
    refused: true,
    reason: 'у 3 из 3 вложений нет файла на диске — каталог /app/data/oq-files пуст или подменён?',
    suspicious: 3,
    expired: 0,
    orphanRows: 3,
    orphanFiles: 0,
    tmpRemoved: 0,
  }

  it('отказ уборки в full-режиме — один сигнал с причиной и счётчиками, без имён файлов', async () => {
    last = refused
    const now = Date.now()
    await signalRustFilesSweep(now)
    expect(bodies).toHaveLength(1)
    const event = JSON.parse(bodies[0]!.split('\n').filter(Boolean)[2]!) as Record<string, any>
    expect(event.level).toBe('warning')
    expect(event.tags).toMatchObject({ where: 'queue.files.sweep', sweep: 'files' })
    expect(event.logentry.formatted).toContain('Уборка вложений остановлена')
    expect(event.extra).toMatchObject({ sweep: 'files', suspicious: 3, orphanRows: 3, tmpRemoved: 0 })
    expect(bodies[0]).not.toContain('f0.txt')
    expect(rpcCalls).toBe(1)
  })

  it('повторный тик в те же сутки второго сигнала не даёт и queue-rust не опрашивает', async () => {
    last = refused
    const now = Date.now()
    await signalRustFilesSweep(now)
    await signalRustFilesSweep(now + 12 * HOUR)
    expect(bodies).toHaveLength(1)
    expect(rpcCalls).toBe(1)
  })

  it('отметка не пишется — лимит «раз в сутки» держит память процесса', async () => {
    last = refused
    const store = await import('../server/settings/store')
    const write = vi.spyOn(store, 'writeMarker').mockRejectedValue(new Error('read-only'))
    try {
      const now = Date.now()
      await signalRustFilesSweep(now)
      await signalRustFilesSweep(now + 5 * 60_000)
      await signalRustFilesSweep(now + 12 * HOUR)
      expect(bodies).toHaveLength(1)
    } finally {
      write.mockRestore()
    }
  })

  it('обычная уборка сигнала не даёт', async () => {
    last = { ...refused, refused: false, reason: null, suspicious: null, expired: 2, orphanRows: 1 }
    await signalRustFilesSweep(Date.now())
    expect(bodies).toHaveLength(0)
  })

  it('уборки ещё не было — сигнала нет', async () => {
    last = null
    await signalRustFilesSweep(Date.now())
    expect(bodies).toHaveLength(0)
  })

  it('queue-rust не ответил — ошибка наружу, ложного сигнала нет', async () => {
    setEnvForTests({ queueRustUrl: 'http://127.0.0.1:1' })
    await expect(signalRustFilesSweep(Date.now())).rejects.toThrow()
    expect(bodies).toHaveLength(0)
  })
})
