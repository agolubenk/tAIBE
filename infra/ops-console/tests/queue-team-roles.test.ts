/**
 * Роли в «Пульте» (TAIB-692): доли ролей по продуктам ползунками (сумма = общий лимит, ответ d-team-split «6-6»),
 * локальное состояние Mac из GET /team (live из cap, память, пауза, простой) и облачный лимит 0..8 в отдельной
 * настройке консоли (GET/PUT /team/cloud) — её читает сторож eval/tools/team_plan.py.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { freshApp } from './helpers'
import { createToken } from '../server/queue/auth'

type App = Awaited<ReturnType<typeof freshApp>>
let app: App
let agent: string
let reader: string

async function call(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(`/api/oq/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  return { status: res.status, etag: res.headers.get('ETag'), json: (text ? JSON.parse(text) : null) as Record<string, any> }
}

const BEAT = {
  item: 'd-team-split', total: 12, split: [['hr-helper', 6], ['taibe', 6]], alloc: [['hr-helper', 6], ['taibe', 6]],
  max: [['hr-helper', 8], ['taibe', 8]], src: 'очередь', want: 12, live: 0, extra: 0, cap: 12, mem: 47, pause: '',
  hold: 'лимит Claude исчерпан до завтра 08:30', cloud: 4,
}

beforeAll(async () => {
  app = await freshApp()
  agent = (await createToken('roles-agent', ['read', 'agent'])).token
  reader = (await createToken('roles-reader', ['read'])).token
})

describe('GET/PUT /team/cloud — облачный лимит ролей 0..8', () => {
  it('до первой записи — 0; владелец/агент ставит лимит, читатель только читает', async () => {
    expect((await call(reader, 'GET', '/team/cloud')).json).toEqual({ limit: 0 })
    const before = Date.now()
    const put = await call(agent, 'PUT', '/team/cloud', { limit: 5 })
    expect(put.status).toBe(200)
    const got = (await call(reader, 'GET', '/team/cloud')).json
    expect(got).toMatchObject({ limit: 5, by: 'token:roles-agent' })
    expect(Date.parse(got.at)).toBeGreaterThanOrEqual(before - 1000)
    expect((await call(reader, 'PUT', '/team/cloud', { limit: 2 })).status).toBe(403)
  })
  it('жёсткий потолок 8: 9, -1, дробь и не число отклоняются, границы 0 и 8 принимаются', async () => {
    for (const bad of [9, -1, 1.5, '4', null]) {
      expect((await call(agent, 'PUT', '/team/cloud', { limit: bad })).status).toBe(400)
    }
    expect((await call(agent, 'PUT', '/team/cloud', { limit: 8 })).json.limit).toBe(8)
    expect((await call(agent, 'PUT', '/team/cloud', { limit: 0 })).json.limit).toBe(0)
    expect((await call(agent, 'PUT', '/team/cloud', { limit: 4 })).json.limit).toBe(4)
  })
  it('настройка не меняет ETag списка work и не пишет журнал', async () => {
    const tag = (await call(reader, 'GET', '/db/work')).etag
    await call(agent, 'PUT', '/team/cloud', { limit: 6 })
    expect((await call(reader, 'GET', '/db/work', undefined, tag ? { 'If-None-Match': tag } : {})).status).toBe(304)
  })
  it('отметка сторожа принимает облачный лимит (cloud) и отдаёт его в GET /team', async () => {
    expect((await call(agent, 'PUT', '/team', BEAT)).status).toBe(200)
    const got = (await call(reader, 'GET', '/team')).json
    expect(got).toMatchObject({ live: 0, cap: 12, mem: 47, hold: 'лимит Claude исчерпан до завтра 08:30', cloud: 4 })
    expect((await call(agent, 'PUT', '/team', { ...BEAT, cloud: 9 })).status).toBe(400)
    expect((await call(agent, 'PUT', '/team', { ...BEAT, cloud: null })).status).toBe(200)
  })
})

describe('«Пульт»: роли — ползунки по продуктам, локально/облако', () => {
  const clientJs = readFileSync(join(process.cwd(), 'server/queue/pult-client.js'), 'utf8')
  const pultHtml = readFileSync(join(process.cwd(), 'server/queue/pult.html'), 'utf8')

  it('доли по продуктам: ползунки и числа, сумма = общий лимит, ответ «6-6» в d-team-split', () => {
    expect(clientJs).toContain('function renderRoles()')
    expect(clientJs).toContain('data-role-range=')
    expect(clientJs).toContain('data-role-num')
    expect(clientJs).toContain('data-role-sum')
    expect(clientJs).toContain('function roleAdjust(')
    expect(clientJs).toContain('function roleSplitStr(')
    expect(clientJs).toContain("roleSplitStr(slugs, split)")
    expect(clientJs).toContain("choice: choice, note: '', at:")
    expect(clientJs).not.toContain('Подписывать ответы как')
    expect(clientJs).not.toContain('name="as-role"')
  })
  it('локально: live из cap и предупреждения hold/pause/mem из GET /team', () => {
    expect(clientJs).toContain("apiFetch('/api/oq/v1/team')")
    expect(clientJs).toContain('function roleLocalHtml()')
    expect(clientJs).toContain('Локально:')
    expect(clientJs).toContain("'открыто ' + live + ' из ' + cap + ' ролей'")
    expect(clientJs).toContain('Свободно памяти:')
    expect(clientJs).toContain('t.hold')
    expect(clientJs).toContain("t.pause === 'mac'")
    expect(clientJs).toContain('data-role-local')
  })
  it('облако: 0..8, жёсткий потолок, сохранение в PUT /team/cloud', () => {
    expect(clientJs).toContain('function roleCloudMax() { return 8; }')
    expect(clientJs).toContain('data-cloud-range')
    expect(clientJs).toContain("apiFetch('/api/oq/v1/team/cloud', { method: 'PUT'")
    expect(clientJs).toContain("apiFetch('/api/oq/v1/team/cloud').catch")
    expect(clientJs).toContain('Math.max(0, Math.min(roleCloudMax(),')
    expect(pultHtml).toContain('#pop-roles{')
    expect(pultHtml).toContain('.role-row{')
    expect(pultHtml).toContain('.role-warn{')
  })
  it('ползунок приводит строковый value к числу, сумма всегда равна лимиту', () => {
    expect(clientJs).toContain('var asked = Number(val)')
    expect(clientJs).toContain('isFinite(asked) ? asked : least')
  })
  it('попап «Роли» работает и до загрузки данных: обработчики не дублируются, LIVE проверяется на наличие', () => {
    expect(clientJs).toContain('pill.dataset.bound')
    expect(clientJs).toContain("return LIVE && LIVE.team && typeof LIVE.team === 'object' ? LIVE.team : null;")
    expect(clientJs).toContain('function roleSlugs()')
    expect(clientJs).toContain('PRODUCTS.forEach(function (p) { if (p.id && out.indexOf(p.id) === -1) out.push(p.id); });')
  })
  it('пауза ролей остаётся доступной, клиент синтаксически валиден', () => {
    expect(clientJs).toContain("choice: 'pause'")
    expect(clientJs).toContain('function rolePauseToggle()')
    expect(() => new Function(clientJs)).not.toThrow()
  })
})
