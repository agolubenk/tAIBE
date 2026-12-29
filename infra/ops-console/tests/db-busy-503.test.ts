/**
 * OPSP-12 (C): при SQLITE_BUSY и таймауте шлюза консоль отвечает 503 «занято, повторите», а не 500.
 * Ночной бэкап держит базу под блокировкой чтения 6–21 с (infra/scripts/prod/backup_ops_console.py в HR): запись
 * консоли ждёт блокировку 2 с (BUSY_TIMEOUT_MS, server/db/client.ts) и получает SQLITE_BUSY.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import type { Client } from '@libsql/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { freshApp } from './helpers'
import { isBusyError } from '../server/db/busy'
import { gateClient } from '../server/db/write-gate'
import { getEnv } from '../server/env'
import { createToken } from '../server/queue/auth'
import { every } from '../server/scheduler/tick'

const hasPython = spawnSync('python3', ['--version']).status === 0
const HOLD_SEC = 2.5

const READER = `
import sqlite3, sys, time
c = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True, isolation_level=None)
c.execute('BEGIN')
c.execute('SELECT count(*) FROM sqlite_master').fetchone()
print('locked', flush=True)
time.sleep(float(sys.argv[2]))
c.execute('COMMIT')
`

let reader: ChildProcess | null = null
afterEach(() => {
  reader?.kill()
  reader = null
})

/** Как читатель бэкапа: явная транзакция чтения держит SHARED-лок и блокирует писателей. */
function holdReadLock(): Promise<void> {
  return new Promise((resolve, reject) => {
    reader = spawn('python3', ['-I', '-c', READER, getEnv().databaseUrl.slice('file:'.length), String(HOLD_SEC)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let err = ''
    reader.stderr?.on('data', (d) => (err += d))
    reader.stdout?.on('data', (d) => String(d).includes('locked') && resolve())
    reader.on('exit', (code) => reject(new Error(`читатель вышел (${code}) до блокировки: ${err}`)))
  })
}

const decision = (title: string) => ({ kind: 'decision', title, options: [{ id: 'yes', label: 'Да' }], source: 'test' })

describe('SQLITE_BUSY — 503, а не 500', () => {
  it('распознаёт занятость по code, rawCode (в т. ч. расширенному) и в cause-цепочке drizzle', () => {
    expect(isBusyError(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }))).toBe(true)
    expect(isBusyError(Object.assign(new Error('database table is locked'), { code: 'SQLITE_LOCKED_SHAREDCACHE' }))).toBe(true)
    expect(isBusyError({ rawCode: 5 })).toBe(true)
    expect(isBusyError({ rawCode: 261 })).toBe(true) // SQLITE_BUSY_RECOVERY
    expect(isBusyError(Object.assign(new Error('Failed query: …'), { cause: { code: 'SQLITE_BUSY' } }))).toBe(true)
    expect(isBusyError(new Error('другая ошибка'))).toBe(false)
    expect(isBusyError(undefined)).toBe(false)
  })

  it.skipIf(!hasPython)('под блокировкой чтения бэкапа запись получает 503 с текстом об отказе; после блокировки проходит', async () => {
    const app = await freshApp()
    const token = (await createToken('busy-agent', ['read', 'agent'])).token
    const put = (id: string) =>
      app.request(`/api/oq/v1/db/items/${id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: decision(id) }),
      })
    await holdReadLock()
    const busy = await put('busy-1')
    const body = (await busy.json()) as { error?: string }
    expect(busy.status).toBe(503)
    expect(busy.headers.get('retry-after')).toBe('60')
    expect(body.error).toMatch(/занята/)
    expect(await new Promise((r) => reader?.once('exit', r))).toBeDefined()
    expect((await put('busy-1')).status).toBe(200)
  })

  it.skipIf(!hasPython)('планировщик под блокировкой бэкапа: отметка задачи даёт «busy», тик не падает, после блокировки задача выполняется', async () => {
    await freshApp()
    let calls = 0
    const task = async () => { calls += 1 }
    await holdReadLock()
    expect(await every('report-redeliver', 5 * 60_000, Date.now(), task)).toBe('busy')
    expect(calls).toBe(0)
    await new Promise((r) => reader?.once('exit', r))
    expect(await every('report-redeliver', 5 * 60_000, Date.now() + 1, task)).toBe('ok')
    expect(calls).toBe(1)
  })

  it('таймаут шлюза записи — HTTPException со статусом 503 (app.onError отдаёт его как 503)', async () => {
    vi.useFakeTimers()
    try {
      const tx = { commit: async () => {}, rollback: async () => {}, close: () => {} }
      const fake = { transaction: async () => tx } as unknown as Client
      const client = gateClient(fake)
      const first = await client.transaction()
      const second = client.transaction()
      const rejected = expect(second).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/ждёт очереди/) })
      await vi.advanceTimersByTimeAsync(10_001)
      await rejected
      await first.rollback()
    } finally {
      vi.useRealTimers()
    }
  })
})
