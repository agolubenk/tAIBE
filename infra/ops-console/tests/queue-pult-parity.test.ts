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

describe('«Пульт»: приоритеты — поле checks.priority (API), не localStorage', () => {
  it('владелец ставит важность, агент не может, кривое значение отклоняется', async () => {
    const id = 'c-parity-prio'
    expect((await bearer(owner).put(`/db/items/${id}`, { data: { kind: 'check', title: 'Важный пункт' } })).status).toBe(200)
    const set = await bearer(owner).patch(`/db/checks/${id}`, { data: { priority: 'high', at: '2026-12-28T17:00:00.000Z' } })
    expect(set.status).toBe(200)
    expect(set.json.data.priority).toBe('high')
    expect((await bearer(agent).patch(`/db/checks/${id}`, { data: { priority: 'low' } })).status).toBe(403)
    expect((await bearer(owner).patch(`/db/checks/${id}`, { data: { priority: 'kinda' } })).status).toBe(422)
    const stored = await bearer(owner).get(`/db/checks/${id}`)
    expect(stored.json.data.priority).toBe('high')
  })

  it('клиент «Пульта»: важность читается из checks и сохраняется через saveChecks', () => {
    expect(clientJs).toContain('var pc = LIVE.checks[it.id] || {};')
    expect(clientJs).toContain('if (pc.priority && PRIO_LABEL[pc.priority]) return pc.priority;')
    expect(clientJs).toContain('saveChecks(pit, { priority: sel.value')
    expect(clientJs).not.toContain('state.prio[it.id]')
  })
})

describe('«Пульт»: входящие — реальные ответы владельца', () => {
  it('«Принято» закрывает входящее, «Отклонено» пишет заметку, «Отложить» ставит срок возврата', async () => {
    const id = 'i-parity-inbox'
    const item = {
      kind: 'inbox', title: 'Идея', body: 'текст',
      inbox: {
        text: 'текст', type: 'bug', urgency: 'queue', severity: 'medium',
        originKind: 'self', forwarded: false, receivedAt: '2026-12-28T17:00:00.000Z',
      },
    }
    expect((await bearer(owner).put(`/db/items/${id}`, { data: item })).status).toBe(200)
    const later = await bearer(owner).patch(`/db/items/${id}`, { data: { scheduledAt: '2027-01-05T09:00:00.000Z' } })
    expect(later.status).toBe(200)
    expect(later.json.data.scheduledAt).toBe('2027-01-05T09:00:00.000Z')
    const reject = await bearer(owner).patch(`/db/checks/${id}`, { data: { done: true, note: 'Отклонено', at: '2026-12-28T17:10:00.000Z' } })
    expect(reject.status).toBe(200)
    expect(reject.json.data.done).toBe(true)
    expect(reject.json.data.note).toBe('Отклонено')
    const accept = await bearer(owner).patch(`/db/checks/${id}`, { data: { done: true, at: '2026-12-28T17:11:00.000Z' } })
    expect(accept.status).toBe(200)
    expect(accept.json.data.done).toBe(true)
    expect((await bearer(owner).get('/db/items?open=1')).json.docs.map((d: { id: string }) => d.id)).not.toContain(id)
  })

  it('клиент «Пульта»: входящие не пишут выдуманный inboxStatus, а отвечают через saveChecks/snooze', () => {
    expect(clientJs).toContain('data-ib="accept"')
    expect(clientJs).toContain("note: 'Отклонено'")
    expect(clientJs).toContain('snoozeItem(id, new Date(Date.now() + 86400000)')
    expect(clientJs).not.toContain('inboxStatus: act')
  })
})

describe('«Пульт»: детали пункта — зависимости, статус агента, cmd2/after, «обновлено»', () => {
  it('items хранит after/cmd2/after2/dependsOn, checks — статус агента', async () => {
    const id = 'c-parity-detail'
    const dep = 'c-parity-detail-dep'
    expect((await bearer(owner).put(`/db/items/${dep}`, { data: { kind: 'check', title: 'Сначала это' } })).status).toBe(200)
    const put = await bearer(owner).put(`/db/items/${id}`, {
      data: { kind: 'server', title: 'С двумя шагами', cmd: 'one', after: 'после первого', cmd2: 'two', after2: 'после второго', dependsOn: [dep] },
    })
    expect(put.status).toBe(200)
    const st = await bearer(agent).patch(`/db/checks/${id}`, { data: { agentStatus: 'blocked', agentNote: 'жду вывода', agentBy: 'r.a' } })
    expect(st.status).toBe(200)
    const docs = (await bearer(owner).get('/db/items')).json.docs
    const stored = docs.filter((d: { id: string }) => d.id === id)[0]
    expect(stored.data.cmd2).toBe('two')
    expect(stored.data.after2).toBe('после второго')
    expect(stored.data.dependsOn).toEqual([dep])
    expect(typeof stored.version).toBe('number')
    expect(typeof stored.updatedAt).toBe('number')
  })

  it('клиент «Пульта»: после/команда 2, блокировка зависимостями, статус агента, «ждёт вас снова», «обновлено»', () => {
    expect(clientJs).toContain('item.command2')
    expect(clientJs).toContain('item.after2')
    expect(clientJs).toContain('dependsOn')
    expect(clientJs).toContain('Сначала ответьте:')
    expect(clientJs).toContain('ждёт вас снова')
    expect(clientJs).toContain('pult-item-seen')
    expect(clientJs).toContain('обновлено')
    expect(clientJs).toContain('ST_LABEL')
  })
})

describe('«Пульт»: таяние ответа и «Сохранить в памятки»', () => {
  it('запрос «в памятки» создаёт входящее с инбоксом (PUT items) и оно читается в списке', async () => {
    const id = 'i-parity-memo'
    const text = 'Вынеси в памятки команды и действия из раздела «На сервере» очереди задач:\n- s-1 — Перезапуск'
    const put = await bearer(owner).put(`/db/items/${id}`, {
      data: {
        kind: 'inbox', added: '2026-12-28', source: 'queue-page',
        title: 'В памятки: s-1', body: 'Написано владельцем на странице очереди.\n\n' + text,
        inbox: { text, type: 'task', urgency: 'queue', receivedAt: '2026-12-28T18:00:00.000Z', forwarded: false, origin: 'сам (страница очереди)', originKind: 'self' },
        chips: [['📝 задача'], ['🗂 В очередь']],
      },
    })
    expect(put.status).toBe(200)
    const docs = (await bearer(owner).get('/db/items')).json.docs
    const doc = docs.filter((d: { id: string }) => d.id === id)[0]
    expect(doc.data.kind).toBe('inbox')
    expect(doc.data.inbox.text).toContain('Вынеси в памятки')
  })

  it('клиент «Пульта»: таяние ответа (10 с) и кнопка «Сохранить в памятки»', () => {
    expect(clientJs).toContain('var MELT = {}')
    expect(clientJs).toContain('исчезнет через')
    expect(clientJs).toContain('startMelt()')
    expect(clientJs).toContain('data-save-memo')
    expect(clientJs).toContain('function openMemoSave')
    expect(clientJs).toContain('Отправить агенту')
    expect(clientJs).toContain('function memoPrompt')
  })
})

describe('«Пульт»: вложения и live по WebSocket', () => {
  it('сводка вложений отвечает JSON и без хранилища честно выключена', async () => {
    const res = await app.request('/api/oq/v1/files/summary', { headers: { Authorization: `Bearer ${owner}` } })
    expect(res.status).toBe(200)
    const j = (await res.json()) as Record<string, any>
    expect(typeof j).toBe('object')
    if (j.enabled === false) expect(j.items === undefined || typeof j.items === 'object').toBe(true)
  })

  it('клиент «Пульта»: показ вложений, загрузка в форме, WebSocket-обновления', () => {
    expect(clientJs).toContain('/api/oq/v1/files/summary')
    expect(clientJs).toContain('pult-files')
    expect(clientJs).toContain('/api/oq/v1/files/')
    expect(clientJs).toContain('function uploadFile')
    expect(clientJs).toContain("id=\"cmp-files\"")
    expect(clientJs).toContain('/api/oq/v1/ws')
    expect(clientJs).toContain('new WebSocket(')
    expect(clientJs).toContain("m.method !== 'queue.changed'")
    expect(clientJs).toContain('scheduleLive()')
  })
})

describe('«Пульт»: grilling (свой вариант, конфликты) и роли', () => {
  it('grilling: свой ответ и конфликтная схема принимаются, answers сохраняются', async () => {
    const id = 'd-parity-grill'
    const data = {
      kind: 'decision', title: 'Выбор',
      grilling: {
        questions: [
          { id: 'q1', title: 'Первый?', options: [{ id: 'a', label: 'Да' }, { id: 'b', label: 'Нет' }] },
          { id: 'q2', title: 'Второй?', options: [{ id: 'a', label: 'Да' }, { id: 'b', label: 'Нет' }] },
        ],
        conflicts: [{ a: { q: 'q1', option: 'a' }, b: { q: 'q2', option: 'b' }, message: 'Нельзя одновременно' }],
      },
    }
    expect((await bearer(owner).put(`/db/items/${id}`, { data })).status).toBe(200)
    const ans = { q1: { option: 'a' }, q2: { option: '__custom', text: 'свой вариант' } }
    const save = await bearer(owner).patch(`/db/checks/${id}`, { data: { answers: ans, choice: 'grilled', done: true, at: new Date().toISOString() } })
    expect(save.status).toBe(200)
    expect(save.json.data.answers).toEqual(ans)
  })

  it('роли: выбор доли сохраняется ответом на d-team-split', async () => {
    const id = 'd-team-split'
    const put = await bearer(owner).put(`/db/items/${id}`, { data: { kind: 'decision', title: 'Роли', options: [{ id: '6-6', label: '6-6' }, { id: '8-4', label: '8-4' }] } })
    expect(put.status).toBe(200)
    const pick = await bearer(owner).patch(`/db/checks/${id}`, { data: { done: true, choice: '8-4', note: '', at: new Date().toISOString() } })
    expect(pick.status).toBe(200)
    expect(pick.json.data.choice).toBe('8-4')
  })

  it('клиент «Пульта»: свой вариант, подсказки, конфликты, роли из d-team-split', () => {
    expect(clientJs).toContain('function grillingConflictsOf')
    expect(clientJs).toContain('Свой вариант')
    expect(clientJs).toContain('data-gcustom')
    expect(clientJs).toContain("option: '__custom'")
    expect(clientJs).toContain('Возможные противоречия')
    expect(clientJs).toContain('function renderRoles()')
    expect(clientJs).toContain('Роли по продуктам')
    expect(clientJs).toContain("d-team-split")
  })
})

describe('«Пульт»: памятки, «Как пользоваться», «Для агентов» — паритет с классикой', () => {
  it('памятка work/memo-*: команды, автор, скрытие — API сохраняет и дополняет данные', async () => {
    const id = 'taibe-memo-parity'
    const data = {
      kind: 'memo', title: 'Памятка паритета', body: 'Первый абзац.\n\nВторой абзац.',
      cmds: [{ label: 'Проверка', cmd: 'echo ok' }],
      order: 1, added: '2026-12-29', source: 'taibe-07',
    }
    expect((await bearer(owner).put(`/db/work/${id}`, { data })).status).toBe(200)
    const list = (await bearer(owner).get('/db/work')).json.docs
    const doc = list.filter((d: { id: string }) => d.id === id)[0]
    expect(doc.data.kind).toBe('memo')
    expect(doc.data.cmds[0].cmd).toBe('echo ok')
    expect(typeof doc.version).toBe('number')
    expect(typeof doc.updatedAt).toBe('number')
    const hide = await bearer(owner).patch(`/db/work/${id}`, { data: { archived: true } })
    expect(hide.status).toBe(200)
    expect(hide.json.data.archived).toBe(true)
    expect(hide.json.data.title).toBe('Памятка паритета')
  })

  it('клиент «Пульта»: памятки из живых work/memo-* — команды, копирование, автор, скрытые, ошибки', () => {
    for (const s of [
      'function oqmList', 'function oqmReveal', 'function oqmHidden', 'function oqmByline', 'function oqmParas',
      'function memoCardHtml', 'function renderMemos', 'function memoSave', 'function memoCopy',
      'memo-host', 'data-memo-copy', 'data-memo-arch', 'Скопировать', '✓ Скопировано',
      'В команде скрытые символы', 'Скрытые (', 'Вернуть', 'Не сохранено: ', 'Записал ', 'изменено ',
      'Нет связи с базой — памятки не загружены.', 'Памяток пока нет.',
    ]) expect(clientJs).toContain(s)
    expect(clientJs).not.toContain('Вливание PR')
    expect(clientJs).not.toContain('Один пункт — один ответ')
  })

  it('«Как пользоваться»: все пункты классики перенесены дословно', () => {
    const pageHtml = readFileSync(join(process.cwd(), 'server/queue/page.html'), 'utf8')
    const howtoOl = pageHtml.match(/id="howto-d"[\s\S]*?(<ol>[\s\S]*?<\/ol>)/)?.[1] ?? ''
    expect(howtoOl.length).toBeGreaterThan(5000)
    const adapted = howtoOl.replace('<a href="#ssh-howto">как подключиться</a>', '<button type="button" class="memo-link" data-open-memos>как подключиться</button>')
    expect(clientJs).toContain(adapted)
    const legend = pageHtml.match(/id="howto-d"[\s\S]*?(<div class="legend">[\s\S]*?<\/div>)/)?.[1] ?? ''
    expect(legend.length).toBeGreaterThan(100)
    expect(clientJs).toContain(legend)
  })

  it('«Для агентов»: перенесён весь блок API, коллекций, полей и MCP', () => {
    const pageHtml = readFileSync(join(process.cwd(), 'server/queue/page.html'), 'utf8')
    const body = pageHtml.match(/<details class="agent-howto">[\s\S]*?<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/)
    if (!body) throw new Error('в page.html нет блока «Для агентов»')
    const title = (body[1] ?? '').trim(), content = (body[2] ?? '').trim()
    expect(clientJs).toContain(title)
    expect(clientJs).toContain(content)
    const pre = content.match(/<pre>[\s\S]*?<\/pre>/)?.[0] ?? ''
    expect(pre.length).toBeGreaterThan(3000)
    expect(content).toContain('/api/oq/v1/db/')
    for (const s of ['items/&lt;id&gt;', 'checks/&lt;id&gt;', 'work/memo-&lt;id&gt;', 'grilling:', 'dependsOn', 'ifVersion', 'oq_patch']) expect(pre).toContain(s)
  })
})

describe('«Пульт»: клавиатура карточки и цвета', () => {
  const pultHtml = readFileSync(join(process.cwd(), 'server/queue/pult.html'), 'utf8')

  it('горячие клавиши выбранной карточки: h история, i id, l ссылка, q отложить', () => {
    expect(clientJs).toContain("e.code === 'KeyH'")
    expect(clientJs).toContain("e.code === 'KeyI'")
    expect(clientJs).toContain("e.code === 'KeyL'")
    expect(clientJs).toContain("e.code === 'KeyQ'")
    expect(clientJs).toContain("e.code === 'KeyE'")
    expect(clientJs).toContain("e.code === 'KeyC'")
    expect(clientJs).toContain("e.code === 'KeyU'")
  })

  it('после отметки ответ можно отменить — тост «Отменить» возвращает пункт в открытые', () => {
    expect(clientJs).toContain('undoQueueAnswer')
    expect(clientJs).toContain("label: 'Отменить'")
    expect(clientJs).toContain('done: false, choice: null')
  })

  it('стрелки идут по порядку списка, таяние останавливается при возврате, выбор в списке держится в центре', () => {
    expect(clientJs).toContain('orderedVisible(visible())')
    expect(clientJs).toContain('if (MELT[currentId]) stopMelt(currentId)')
    expect(clientJs).toContain("scrollRowIntoView('center')")
    expect(clientJs).toContain('keepScroll')
  })

  it('порядок «Пульта» — как в классике: от старых к новым, выполненные после открытых', () => {
    const m = clientJs.match(/function orderedVisible\(vis\)\{[\s\S]*?\n  \}/)
    expect(m).toBeTruthy()
    const state = { order: 'sections' }
    const KINDS = [{ id: 'decision' }, { id: 'merge' }, { id: 'server' }, { id: 'check' }, { id: 'inbox' }]
    const done = () => false
    const orderedVisible = new Function('state', 'KINDS', 'done', m![0] + '; return orderedVisible')(
      state, KINDS, done,
    ) as (items: Array<Record<string, unknown>>) => Array<{ id: string }>
    const items = [
      { id: 'b', kind: 'check', state: 'open', added: '2026-12-30', createdAt: 2 },
      { id: 'a', kind: 'check', state: 'open', added: '2026-12-30', createdAt: 1 },
      { id: 'old', kind: 'check', state: 'open', added: '2026-12-27', createdAt: 5 },
      { id: 'done', kind: 'check', state: 'done', added: '2026-10-01', createdAt: 1 },
      { id: 'no-date', kind: 'check', state: 'open', createdAt: 9 },
      { id: 'permit', kind: 'permit', state: 'open', added: '2026-12-28', createdAt: 1 },
      { id: 'prompt', kind: 'prompt', state: 'open', added: '2026-12-28', createdAt: 2 },
    ]
    expect(orderedVisible(items).map((x) => x.id)).toEqual(['no-date', 'old', 'a', 'b', 'done', 'permit', 'prompt'])
    state.order = 'queue'
    expect(orderedVisible(items).map((x) => x.id)).toEqual(['no-date', 'old', 'permit', 'prompt', 'a', 'b', 'done'])
  })

  it('после ответа фокус идёт на следующий открытый пункт, а не на предыдущий', () => {
    expect(clientJs).toContain('nextQueueItem(it, orderBefore)')
    expect(clientJs).toContain('var orderBefore = orderedVisible(visible())')
  })

  it('сверка PR с GitHub: кнопка, запрос к api.github.com, чипы «влито/ещё нет»', () => {
    expect(clientJs).toContain('sverkaRun')
    expect(clientJs).toContain('sverka-btn')
    expect(clientJs).toContain('api.github.com/repos/')
    expect(clientJs).toContain('сверка: влито')
  })

  it('справка по горячим клавишам по «?»', () => {
    expect(clientJs).toContain('showHotkeys')
    expect(clientJs).toContain('Горячие клавиши')
    expect(pultHtml).toContain('.hk-row')
  })

  it('выбранная карточка помнится между перезагрузками и не стирается до первой загрузки очереди', () => {
    expect(clientJs).toContain('pult-current-id')
    expect(clientJs).toContain('LIVE.loaded && currentId')
  })

  it('сверка идёт пачками по 4 и берёт репозиторий продукта, а не всегда tAIBE', () => {
    expect(clientJs).toContain('w < 4 && queue.length')
    expect(clientJs).toContain("PR_REPOS = { taibe: 'agolubenk/tAIBE' }")
  })

  it('справка «?» открывается и на пустом списке', () => {
    const at = clientJs.indexOf("e.key === '?'")
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(clientJs.indexOf('var vis = visible(); if (!vis.length) return;', at - 2000))
  })

  it('цвета: «на сервере» пурпурный, «сделано» зелёный', () => {
    expect(pultHtml).toContain('--ssh:#7b3fa0')
    expect(pultHtml).toMatch(/\.pult-summary\{[^}]*color:var\(--done\)/)
  })
})
