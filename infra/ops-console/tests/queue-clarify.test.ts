// Уточнение владельца без закрытия задачи: поле checks.clarify пишет только владелец, пункт остаётся открытым,
// а MCP unread видит новый вопрос агента.
import { beforeAll, describe, expect, it } from 'vitest'
import { freshApp, login, api } from './helpers'
import { createToken } from '../server/queue/auth'
import { oqItemState } from '../server/queue/open-rule'

type App = Awaited<ReturnType<typeof freshApp>>
let app: App
let cookie: string
let agent: string

beforeAll(async () => {
  app = await freshApp()
  cookie = await login(app)
  agent = (await createToken('clarify-agent', ['read', 'agent'])).token
})

describe('режим уточнения', () => {
  it('владелец отправляет уточнение (done:false, clarify:true) — пункт открыт, агент не может писать clarify', async () => {
    const a = await app.request('/api/oq/v1/db/items/c-q1', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agent}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { kind: 'check', title: 'Проверить' } }),
    })
    expect(a.status).toBe(200)

    const denied = await app.request('/api/oq/v1/db/checks/c-q1', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${agent}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { clarify: true } }),
    })
    expect(denied.status).toBe(403)

    const o = api(app, cookie)
    const res = await o.put('/oq/v1/db/checks/c-q1', { data: { done: false, choice: null, note: 'Уточните, что проверено?', at: '2026-12-25T07:40:00.000Z', clarify: true } })
    expect(res.status).toBe(200)
    const check = res.json as unknown as { data: Record<string, unknown> }
    expect(check.data.clarify).toBe(true)
    expect(check.data.done).toBe(false)
    expect(oqItemState('check', check.data)).toBe('open')

    const open = await app.request('/api/oq/v1/db/items?open=1', { headers: { Authorization: `Bearer ${agent}` } })
    expect((await open.json()).docs.map((d: { id: string }) => d.id)).toContain('c-q1')

    const log = [{ q: 'Уточните, что проверено?', a: 'Проверено: шаг 1 и 2', ackAt: '2026-12-25T07:41:00.000Z' }]
    const after = await o.put('/oq/v1/db/checks/c-q1', { data: { done: false, choice: null, note: '', at: '2026-12-25T07:41:00.000Z', clarify: false, clarifyLog: log } })
    expect(after.status).toBe(200)
    expect((after.json as unknown as { data: { clarifyLog: unknown } }).data.clarifyLog).toEqual(log)
    const deniedLog = await app.request('/api/oq/v1/db/checks/c-q1', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${agent}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { clarifyLog: [{ q: 'x' }] } }),
    })
    expect(deniedLog.status).toBe(403)
  })
})
