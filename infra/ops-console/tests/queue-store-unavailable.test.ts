/** Недоступный Postgres в режиме pg — 503 (§5.7 спеки TB-28), а не 500. */
import { describe, expect, it } from 'vitest'
import { freshApp } from './helpers'
import { setEnvForTests } from '../server/env'
import { resetPgForTests } from '../server/db/pg-client'
import { createToken } from '../server/queue/auth'
import { isDbUnavailableError } from '../server/db/busy'

describe('хранилище очереди недоступно', () => {
  it('GET /api/oq/v1/db/items при недоступном Postgres — 503 с Retry-After', async () => {
    const app = await freshApp()
    await resetPgForTests()
    setEnvForTests({ oqStore: 'pg', oqPgUrl: 'postgres://postgres:ops9@127.0.0.1:1/oq_test', oqStoreForce: true })
    const token = (await createToken('unavailable-agent', ['read', 'agent'])).token
    const res = await app.request('/api/oq/v1/db/items', { headers: { Authorization: `Bearer ${token}` } })
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBeTruthy()
    await resetPgForTests()
  })

  it('таймаут соединения пула pg (чёрная дыра, без code) распознаётся как недоступность', () => {
    expect(isDbUnavailableError(new Error('Connection terminated due to connection timeout'))).toBe(true)
    expect(isDbUnavailableError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toBe(true)
    expect(isDbUnavailableError(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }))).toBe(true)
    expect(isDbUnavailableError(Object.assign(new Error('boom'), { code: '42P01' }))).toBe(false)
  })
})
