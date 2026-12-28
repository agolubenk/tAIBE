/**
 * Паритет «Пульта» с полной страницей: уточнения с историей и «Ознакомился», даты/сроки, «Изменить ответ»,
 * «Показать выполненные». Действия страницы идут через API очереди — здесь проверяется их контракт и то,
 * что клиент действительно содержит нужные обработчики.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { api, freshApp, login } from './helpers'
import { createToken } from '../server/queue/auth'

type App = Awaited<ReturnType<typeof freshApp>>
let app: App
let cookie: string
let owner: string
let agent: string

function bearer(token: string) {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/oq/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    return { status: res.status, json: (text ? JSON.parse(text) : null) as Record<string, any> }
  }
  return {
    get: (p: string) => call('GET', p),
    put: (p: string, b: unknown) => call('PUT', p, b),
    patch: (p: string, b: unknown) => call('PATCH', p, b),
  }
}

const clientJs = readFileSync(join(process.cwd(), 'server/queue/pult-client.js'), 'utf8')

beforeAll(async () => {
  app = await freshApp()
  cookie = await login(app)
  owner = (await createToken('test-owner', ['owner'])).token
  agent = (await createToken('test-agent', ['read', 'agent'])).token
  void cookie
  void api
})

describe('«Пульт»: уточнения — история и «Ознакомился»', () => {
  it('вопрос уходит в checks.clarify/note, ответ сессии виден, «Ознакомился» кладёт пару в clarifyLog и очищает поле', async () => {
    const id = 'c-parity-clarify'
    expect((await bearer(owner).put(`/db/items/${id}`, { data: { kind: 'check', title: 'Уточнение' } })).status).toBe(200)
    const q1 = '2026-12-28T15:00:00.000Z'
    const ask = await bearer(owner).patch(`/db/checks/${id}`, { data: { clarify: true, done: false, note: 'какой командой?', at: q1 } })
    expect(ask.status).toBe(200)
    expect(ask.json.data.clarify).toBe(true)
    expect(ask.json.data.note).toBe('какой командой?')
    const reply = await bearer(agent).patch(`/db/checks/${id}`, { data: { agentStatus: 'doing', agentNote: 'через ssh', agentBy: 'r.a' } })
    expect(reply.status).toBe(200)
    expect(reply.json.data.agentNote).toBe('через ssh')
    const q2 = '2026-12-28T15:05:00.000Z'
    const log = [{ q: 'какой командой?', qAt: q1, a: 'через ssh', aAt: reply.json.data.agentAt, ackAt: q2 }]
    const ack = await bearer(owner).patch(`/db/checks/${id}`, { data: { clarify: false, clarifyLog: log, note: '', done: false, at: q2 } })
    expect(ack.status).toBe(200)
    expect(ack.json.data.clarify).toBe(false)
    expect(ack.json.data.note).toBe('')
    expect(ack.json.data.clarifyLog).toEqual(log)
  })

  it('клиент «Пульта»: история уточнений, «Ознакомился», метка статуса', () => {
    expect(clientJs).toContain('function clarifyAnswered')
    expect(clientJs).toContain('function clarifyThreadHtml')
    expect(clientJs).toContain('Ознакомился')
    expect(clientJs).toContain('clarifyLog')
    expect(clientJs).toContain('clarify: false, clarifyLog: log')
    expect(clientJs).toContain('Прошлые уточнения')
  })
})

describe('«Пульт»: сроки (dates) — выбор и сохранение', () => {
  it('пункт с dates принимает dates владельца; кривой интервал отклоняется', async () => {
    const id = 'c-parity-dates'
    expect((await bearer(owner).put(`/db/items/${id}`, { data: { kind: 'server', title: 'Сроки', dates: { mode: 'range', label: 'Когда' } } })).status).toBe(200)
    const ok = await bearer(owner).patch(`/db/checks/${id}`, { data: { dates: { from: '2026-12-28', to: '2027-01-10' }, at: '2026-12-28T16:00:00.000Z' } })
    expect(ok.status).toBe(200)
    expect(ok.json.data.dates).toEqual({ from: '2026-12-28', to: '2027-01-10' })
    const bad = await bearer(owner).patch(`/db/checks/${id}`, { data: { dates: { from: '2027-01-10', to: '2026-12-28' } } })
    expect(bad.status).toBe(422)
    const cleared = await bearer(owner).patch(`/db/checks/${id}`, { data: { dates: null, at: '2026-12-28T16:05:00.000Z' } })
    expect(cleared.status).toBe(200)
    expect(cleared.json.data.dates ?? null).toBeNull()
  })

  it('клиент «Пульта»: поля дат, пресеты и проверка интервала', () => {
    expect(clientJs).toContain('function dateSpecOf')
    expect(clientJs).toContain('data-date-part')
    expect(clientJs).toContain('data-date-preset')
    expect(clientJs).toContain('Дата «с» должна быть не позже «по»')
    expect(clientJs).toContain('datesSummary')
  })
})

describe('«Пульт»: «Изменить ответ» и «Показать выполненные»', () => {
  it('ответ закрывает пункт в ?open=1, «Изменить ответ» возвращает его в открытые', async () => {
    const id = 'c-parity-reopen'
    expect((await bearer(owner).put(`/db/items/${id}`, { data: { kind: 'check', title: 'Переоткрыть' } })).status).toBe(200)
    const done = await bearer(owner).patch(`/db/checks/${id}`, { data: { done: true, at: '2026-12-28T16:10:00.000Z' } })
    expect(done.status).toBe(200)
    const openAfter = (await bearer(owner).get('/db/items?open=1')).json.docs.map((d: { id: string }) => d.id)
    expect(openAfter).not.toContain(id)
    const reopen = await bearer(owner).patch(`/db/checks/${id}`, { data: { done: false, choice: null, at: '2026-12-28T16:11:00.000Z' } })
    expect(reopen.status).toBe(200)
    const openAgain = (await bearer(owner).get('/db/items?open=1')).json.docs.map((d: { id: string }) => d.id)
    expect(openAgain).toContain(id)
  })

  it('клиент «Пульта»: кнопка «Изменить ответ» и переключатель выполненных', () => {
    expect(clientJs).toContain('data-reopen')
    expect(clientJs).toContain('Показать выполненные')
    expect(clientJs).toContain("it.state === 'done'")
  })
})
