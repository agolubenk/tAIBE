/**
 * «План сейчас» на /queue (page-plan-now.ts, OPS-33): порядок строк — фокус, затем приоритет карточек, затем дата
 * начала; «опаздывает» и «сдвинуто» — отдельно; пункт «Входящие» из поля приоритетов проходит схему консоли.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createContext, runInContext, runInNewContext } from 'node:vm'
import { beforeEach, describe, expect, it } from 'vitest'
import { OPEN_RULE_JS } from '../server/queue/open-rule'
import { PLAN_NOW_JS, PLAN_NOW_PURE } from '../server/queue/page-plan-now'
import { queuePageBuild } from '../server/queue/page'
import { createToken } from '../server/queue/auth'
import { api, freshApp, login } from './helpers'

type Row = { id: string; focus: number; prio: number; lateBy: number; shiftedBy: number; open: number; doing: number }
type Plan = { rows: Row[]; late: number; shifted: number; doing: number; focusAt: string }
const ctx: Record<string, unknown> = {}
runInNewContext(`${PLAN_NOW_PURE}\nthis.oqnPlan = oqnPlan; this.oqnTags = oqnTags; this.oqnItem = oqnItem; this.oqnTitle = oqnTitle; this.oqnFocusNote = oqnFocusNote; this.oqnIdPrefix = oqnIdPrefix;`, ctx)
const oqnPlan = ctx.oqnPlan as (docs: unknown[], opts: Record<string, unknown>) => Plan
const oqnTags = ctx.oqnTags as (r: Row) => { text: string; tone: string }[]
const oqnItem = ctx.oqnItem as (text: string, product: string, now: string) => Record<string, unknown>
const oqnTitle = ctx.oqnTitle as (text: string, product: string) => string
const oqnFocusNote = ctx.oqnFocusNote as (focusAt: string, today: string) => string
const oqnIdPrefix = ctx.oqnIdPrefix as (product: string, defaultProduct: string) => string

const row = (id: string, data: Record<string, unknown>) => ({ id, version: 1, data: { title: id, status: 'doing', ...data } })
const card = (key: string, s: string, st = 'to-do') => ({ key, ws: 'lavaeon', s, st })

describe('порядок и сроки плана', () => {
  const docs = [
    row('w-a', { planStart: '2026-11-01', cards: [card('APP-1', 'low')] }),
    row('w-b', { planStart: '2026-11-20', cards: [card('APP-2', 'high'), card('APP-3', 'low', 'in-progress')] }),
    row('w-c', { planStart: '2026-11-10', planEnd: '2026-11-20', eta: '2026-11-28', cards: [card('APP-4', 'medium')] }),
    row('w-d', { planStart: '2026-12-01', planEnd: '2026-12-24', basePlanEnd: '2026-11-18', cards: [card('IS-5', 'urgent', 'in-progress')] }),
    row('w-e', { planEnd: '2026-12-10', eta: '2026-12-01' }),
    row('w-done', { status: 'done', cards: [card('APP-9', 'urgent')] }),
    row('w-arch', { archived: true }),
    { id: 'memo-x', version: 1, data: { kind: 'memo', title: 'Памятка' } },
    { id: 'focus-hr-helper', version: 1, data: { kind: 'focus', rows: ['w-e'], at: '2026-11-27T05:30:00Z' } },
    { id: 'focus-taibe', version: 1, data: { kind: 'focus', rows: ['w-a'] } },
  ]
  const plan = oqnPlan(docs, { product: 'hr-helper', productOf: () => 'hr-helper', today: '2026-11-27' })

  it('фокус первым, затем приоритет карточек, затем дата начала; закрытые и архив — вне плана', () => {
    expect(plan.rows.map((r) => r.id)).toEqual(['w-e', 'w-d', 'w-b', 'w-c', 'w-a'])
    expect(plan.rows[0]!.focus).toBe(0)
    // Фокус другого продукта не поднимает строку этого.
    expect(plan.rows.find((r) => r.id === 'w-a')!.focus).toBe(-1)
    expect(plan.focusAt).toBe('2026-11-27T05:30:00Z')
  })

  it('«опаздывает» — срок прошёл или прогноз позже; «сдвинуто» — срок позже исходного, это не просрочка', () => {
    const c = plan.rows.find((r) => r.id === 'w-c')!
    expect(c.lateBy).toBe(8) // прогноз 28.11 против срока 20.11 — больше, чем 7 дней после срока
    const d = plan.rows.find((r) => r.id === 'w-d')!
    expect(d.lateBy).toBe(0)
    expect(d.shiftedBy).toBe(36)
    expect(plan.late).toBe(1)
    expect(plan.shifted).toBe(1)
    // В работе — уникальные открытые карточки «in-progress» строк продукта.
    expect(plan.doing).toBe(2)
    expect(oqnTags(c).map((t) => t.text)).toContain('срок 20.11, прогноз 28.11 · опаздывает на 8 дн.')
    expect(oqnTags(d).map((t) => t.text)).toContain('сдвинуто на 36 дн. от 18.11')
    expect(oqnTags(plan.rows[0]!)[0]).toEqual({ text: '↑ ваш вброс', tone: 'accent' })
  })

  it('выбор продукта: строки и фокус только его; «все продукты» — все', () => {
    const of = (d: { id: string }) => (d.id === 'w-a' ? 'taibe' : 'hr-helper')
    expect(oqnPlan(docs, { product: 'taibe', productOf: of, today: '2026-11-27' }).rows.map((r) => r.id)).toEqual(['w-a'])
    expect(oqnPlan(docs, { product: '', productOf: of, today: '2026-11-27' }).rows).toHaveLength(5)
    expect(oqnPlan(null as unknown as unknown[], {}).rows).toEqual([])
  })

  it('строка с префиксом продукта (taibe-w-1) — в плане своего продукта, а не «открытых строк нет»', () => {
    const withTaibe = [...docs, row('taibe-w-1', { planStart: '2026-11-05', cards: [card('TB-1', 'high')] })]
    const of = (d: { id: string }) => (d.id.startsWith('taibe-') ? 'taibe' : 'hr-helper')
    expect(oqnPlan(withTaibe, { product: 'taibe', productOf: of, today: '2026-11-27' }).rows.map((r) => r.id)).toEqual(['taibe-w-1'])
    expect(oqnPlan(withTaibe, { product: '', productOf: of, today: '2026-11-27' }).rows.map((r) => r.id)).toContain('taibe-w-1')
  })

  it('фокус старше 2 суток или не считался — сводка говорит, что вбросы в порядок не входят (линза продукта #953)', () => {
    expect(oqnFocusNote('2026-11-13T05:00:00Z', '2026-11-27')).toBe('вбросы в порядок сейчас не входят: фокус не пересчитывается с 13.11')
    expect(oqnFocusNote('', '2026-11-27')).toBe('вбросы в порядок сейчас не входят: фокус не считался')
    expect(oqnFocusNote('2026-11-25T05:00:00Z', '2026-11-27')).toBe('')
    expect(oqnFocusNote(plan.focusAt, '2026-11-27')).toBe('')
  })
})

describe('поле «Изменить приоритеты»', () => {
  let a: ReturnType<typeof api>
  beforeEach(async () => {
    const app = await freshApp()
    a = api(app, await login(app))
  })

  it('пункт «Входящие» со срочностью «сейчас», меткой intent и протоколом; консоль его принимает', async () => {
    const item = oqnItem('  APP-629 выше всего\nTelegram ниже  ', 'Lavaeon', '2026-11-27T18:50:00.000Z')
    expect(item).toMatchObject({ kind: 'inbox', intent: 'priorities', source: 'queue-page', added: '2026-11-27' })
    expect(item.title).toBe('Приоритеты (Lavaeon): APP-629 выше всего')
    expect(item.inbox).toMatchObject({ type: 'task', urgency: 'now', originKind: 'self', forwarded: false })
    expect((item.inbox as { text: string }).text).toBe('Продукт: Lavaeon\n\nAPP-629 выше всего\nTelegram ниже')
    expect(String(item.body)).toContain('только вверх и не выше её')
    expect(String(item.body)).toContain('«вернуть»')
    // Сервер досок меняет приоритет агента только по «да» (линза продукта #953); строку плана двигает cards[].s, а
    // синхронизация досок его не обновляет (линза корректности #953) — оба шага в протоколе.
    expect(String(item.body)).toContain('forest_request_approval')
    expect(String(item.body)).toContain('cards[].s')
    // Конфликт версии строки и сбой посреди «вернуть» — протокол говорит, что делать (линза GLM-5 #953, дельта).
    expect(String(item.body)).toContain('перечитай документ строки и повтори патч')
    expect(String(item.body)).toContain('продолжи с места сбоя')
    expect(String(item.body)).not.toContain('без вопроса владельцу')
    const put = await a.put('/oq/v1/db/items/i-20261127-185000-abcd', { data: item })
    expect(put.status).toBe(200)
    // Только создание: второй PUT с ifVersion 0 на тот же id — 409, пункт не перезаписан (на это опирается повтор формы).
    const again = await a.put('/oq/v1/db/items/i-20261127-185000-abcd', { data: { ...item, title: 'чужой' }, ifVersion: 0 })
    expect(again.status).toBe(409)
    const stored = await a.get('/oq/v1/db/items/i-20261127-185000-abcd')
    expect((stored.json as { data: { title: string } }).data.title).toBe(item.title)
    expect(oqnTitle('x'.repeat(200), '')).toHaveLength(120)
  })

  it('id пункта — в пространстве выбранного продукта: tAIBE с префиксом, основной без (линза корректности #953)', () => {
    expect(oqnIdPrefix('taibe', 'hr-helper')).toBe('taibe-')
    expect(oqnIdPrefix('hr-helper', 'hr-helper')).toBe('')
    expect(oqnIdPrefix('', 'hr-helper')).toBe('')
  })

  it('страница подключает скрипт; разметка — только textContent, без своего опроса', () => {
    expect(queuePageBuild().html).toContain('plan-now')
    expect(PLAN_NOW_JS).not.toMatch(/innerHTML\s*=/)
    expect(PLAN_NOW_JS).not.toContain('setInterval')
    // Создание — общей inboxCreateOnce страницы: id держится до успеха, повтор после потерянного ответа не даёт дубля.
    expect(PLAN_NOW_JS).toContain('window.__oqInboxCreateOnce(db, item, draft, nextId)')
    // Код страницы уходит отдельным скриптом (page.ts scriptTag), поэтому строка — в исходнике page.html, не в HTML сборки.
    expect(readFileSync(join(__dirname, '../server/queue/page.html'), 'utf8')).toContain('window.__oqInboxCreateOnce = inboxCreateOnce;')
    // Предел WIP считается по доске, не по строкам плана: «из 5» в сводке нет.
    expect(PLAN_NOW_JS).not.toContain("' из 5'")
    expect(() => new Function(PLAN_NOW_JS)).not.toThrow()
  })
})

// Отправка формы целиком: скрипт страницы (PLAN_NOW_JS) в контексте vm с минимальным DOM, создание — настоящая
// inboxCreateOnce из page.html. Линза GLM-5 «корректность» #953: ветки 409, сбоя сети и отказа сервера не были покрыты.
describe('форма «Изменить приоритеты»: отправка', () => {
  type Created = { title: string; inbox: { text: string } }
  class El {
    children: El[] = []
    parentNode: El | null = null
    listeners: Record<string, (ev: unknown) => unknown> = {}
    attrs: Record<string, string> = {}
    className = ''
    textContent = ''
    hidden = false
    disabled = false
    readOnly = false
    value = ''
    id = ''
    type = ''
    constructor(readonly tagName: string) {}
    appendChild(c: El) { c.parentNode = this; this.children.push(c); return c }
    insertBefore(c: El) { return this.appendChild(c) }
    addEventListener(t: string, f: (ev: unknown) => unknown) { this.listeners[t] = f }
    setAttribute(k: string, v: string) { this.attrs[k] = v }
  }
  type Fail = 'foreign' | 'lose' | 'refuse' | null
  function mountForm(product: { view: string }, workDocs: unknown[] = []) {
    const html = readFileSync(join(__dirname, '../server/queue/page.html'), 'utf8')
    const pure: Record<string, unknown> = createContext({ URL })
    runInContext(OPEN_RULE_JS, pure)
    runInContext(html.slice(html.indexOf('/* oq-pure:start'), html.indexOf('/* oq-pure:end */')), pure)
    const docs = new Map<string, Record<string, unknown>>()
    const sets: string[] = []
    let next: Fail = null
    const db = {
      doc: (path: string) => ({
        set: async (data: Record<string, unknown>, opts?: { ifVersion?: number }) => {
          sets.push(path)
          const fail = next
          next = null
          if (fail === 'foreign') docs.set(path, { source: 'bot', title: 'чужой пункт той же секунды' })
          if (fail === 'refuse') throw Object.assign(new Error('Forbidden'), { status: 403 })
          if (opts?.ifVersion === 0 && docs.has(path)) throw Object.assign(new Error('Конфликт версии'), { status: 409 })
          docs.set(path, data)
          if (fail === 'lose') throw new Error('Failed to fetch')
          return { ok: true }
        },
        get: async () => ({ id: path, data: docs.get(path), version: 1 }),
      }),
      collection: () => ({ onSnapshot: () => undefined }),
    }
    const all: El[] = []
    const kpis = new El('div')
    new El('main').appendChild(kpis)
    const document = {
      head: new El('head'),
      createElement: (tag: string) => { const e = new El(tag); all.push(e); return e },
      getElementById: (id: string) => (id === 'kpis' ? kpis : null),
    }
    const window = {
      __oqViewOf: () => product.view,
      __oqDefaultProduct: 'hr-helper',
      __oqProductName: (slug: string) => (slug === 'taibe' ? 'tAIBE' : 'Lavaeon'),
      __oqDocs: () => workDocs,
      __oqProductOfDoc: () => product.view,
      __oqInboxCreateOnce: pure.inboxCreateOnce,
      claude: { use: async () => db },
    }
    runInNewContext(PLAN_NOW_JS, { window, document })
    const find = (pred: (e: El) => boolean) => all.find(pred)!
    const text = find((e) => e.tagName === 'textarea')
    const form = find((e) => e.tagName === 'form')
    const status = find((e) => e.className.startsWith('pn-status'))
    const send = find((e) => e.className === 'pn-send')
    const sum = find((e) => e.className === 'pn-sum')
    return {
      docs, sets, text, status, send, sum, form,
      failNext: (f: Fail) => { next = f },
      submit: async (value?: string) => {
        if (value !== undefined) text.value = value
        await new Promise((r) => setTimeout(r, 0)) // window.claude.use('db') — db приходит асинхронно
        await form.listeners.submit!({ preventDefault: () => undefined })
      },
    }
  }

  it('id занят чужим пунктом (409) — второй id в пространстве продукта; поле очищено, в статусе id пункта', async () => {
    const f = mountForm({ view: 'taibe' })
    f.failNext('foreign')
    await f.submit('APP-629 выше всего')
    expect(f.sets).toHaveLength(2)
    expect(f.sets[0]).not.toBe(f.sets[1])
    expect(f.sets.every((p) => p.startsWith('items/taibe-i-'))).toBe(true)
    const id = f.sets[1]!.slice('items/'.length)
    expect((f.docs.get(f.sets[1]!) as Created).title).toBe('Приоритеты (tAIBE): APP-629 выше всего')
    expect(f.text.value).toBe('')
    expect(f.status.textContent).toContain('Отправлено во «Входящие» (' + id + ')')
    expect(f.status.className).toBe('pn-status')
    expect(f.send.disabled).toBe(false)
  })

  it('ответ потерялся — текст на месте и причина в статусе; повтор уходит тем же пунктом, второго нет', async () => {
    const f = mountForm({ view: 'hr-helper' })
    f.failNext('lose')
    await f.submit('Telegram ниже')
    expect(f.status.textContent).toContain('Не отправлено: Failed to fetch')
    expect(f.status.className).toBe('pn-status err')
    expect(f.text.value).toBe('Telegram ниже')
    await f.submit()
    expect(new Set(f.sets).size).toBe(1)
    expect(f.sets[0]!.startsWith('items/i-')).toBe(true)
    expect(f.docs.size).toBe(1)
    expect(f.status.textContent).toContain('Отправлено во «Входящие» (' + f.sets[0]!.slice('items/'.length) + ')')
  })

  it('сервер отказал не 409 — пункта нет, текст и кнопка на месте', async () => {
    const f = mountForm({ view: 'hr-helper' })
    f.failNext('refuse')
    await f.submit('APP-1 выше')
    expect(f.docs.size).toBe(0)
    expect(f.status.textContent).toContain('Не отправлено: Forbidden')
    expect(f.text.value).toBe('APP-1 выше')
    expect(f.send.disabled).toBe(false)
  })

  it('прошлая попытка дошла со старым текстом — сообщение владельцу, следующая отправка с новым id', async () => {
    const f = mountForm({ view: 'hr-helper' })
    f.failNext('lose')
    await f.submit('APP-1 выше')
    await f.submit('APP-1 выше, APP-2 ниже')
    expect(f.status.textContent).toContain('Прошлая попытка дошла: пункт ' + f.sets[0]!.slice('items/'.length))
    expect((f.docs.get(f.sets[0]!) as Created).inbox.text).toContain('APP-1 выше')
    await f.submit('APP-2 ниже')
    expect(f.sets.at(-1)).not.toBe(f.sets[0])
    expect(f.docs.size).toBe(2)
  })

  it('продукт сменили после сбоя — черновик заново, id в пространстве нового продукта', async () => {
    const product = { view: 'taibe' }
    const f = mountForm(product)
    f.failNext('refuse')
    await f.submit('APP-1 выше')
    product.view = 'hr-helper'
    await f.submit()
    expect(f.sets[0]!.startsWith('items/taibe-i-')).toBe(true)
    expect(f.sets[1]!.startsWith('items/i-')).toBe(true)
    expect(f.docs.size).toBe(1)
  })

  it('продукт не выбран — ничего не отправлено, подсказка выбрать продукт', async () => {
    const f = mountForm({ view: '' })
    await f.submit('APP-1 выше')
    expect(f.sets).toHaveLength(0)
    expect(f.status.textContent).toContain('Выберите продукт в шапке')
  })

  it('двойное «Отправить», пока первая запись в пути, — один пункт: вторая отправка не начинается', async () => {
    const f = mountForm({ view: 'hr-helper' })
    f.text.value = 'APP-1 выше'
    await new Promise((r) => setTimeout(r, 0))
    const first = f.form.listeners.submit!({ preventDefault: () => undefined }) as Promise<void>
    expect(f.send.disabled).toBe(true)
    await f.form.listeners.submit!({ preventDefault: () => undefined })
    await first
    expect(f.sets).toHaveLength(1)
    expect(f.docs.size).toBe(1)
  })

  it('пока запись в пути, поле только для чтения — правки не стираются успешной отправкой', async () => {
    const f = mountForm({ view: 'hr-helper' })
    f.text.value = 'APP-1 выше'
    await new Promise((r) => setTimeout(r, 0))
    const first = f.form.listeners.submit!({ preventDefault: () => undefined }) as Promise<void>
    expect(f.text.readOnly).toBe(true)
    await first
    expect(f.text.readOnly).toBe(false)
  })

  it('сводка — карточки строк плана в работе, без «из N» (предел WIP считается по доске)', () => {
    const work = [
      { id: 'w-a', version: 1, data: { title: 'A', status: 'doing', cards: [{ key: 'APP-1', ws: 'lavaeon', s: 'high', st: 'in-progress' }] } },
      { id: 'w-b', version: 1, data: { title: 'B', status: 'doing', cards: [{ key: 'APP-2', ws: 'lavaeon', s: 'low', st: 'to-do' }] } },
    ]
    const f = mountForm({ view: 'hr-helper' }, work)
    expect(f.sum.textContent).toContain('Открытых строк: 2 · в работе карточек плана: 1')
    expect(f.sum.textContent).not.toMatch(/из \d/)
  })
})

describe('пункт приоритетов tAIBE на сервере', () => {
  it('id taibe-i-…: создаётся только раз, относится к tAIBE, токену только HR не виден (линза GLM-5 #953, дельта)', async () => {
    const app = await freshApp()
    const owner = api(app, await login(app))
    const hrOnly = (await createToken('hr-agent', ['read', 'agent'])).token
    const taibeOnly = (await createToken('taibe-agent', ['read', 'agent'], { products: ['taibe'] })).token
    const path = '/oq/v1/db/items/taibe-i-20261208-120000-ab12'
    const get = (token: string) => app.request(`/api${path}`, { headers: { Authorization: `Bearer ${token}` } })
    const item = oqnItem('TB-270 выше', 'tAIBE', '2026-12-08T12:00:00.000Z')
    expect((await owner.put(path, { data: item, ifVersion: 0 })).status).toBe(200)
    expect((await owner.put(path, { data: { ...item, title: 'чужой' }, ifVersion: 0 })).status).toBe(409)
    const mine = await get(taibeOnly)
    expect(mine.status).toBe(200)
    expect(await mine.json()).toMatchObject({ product: 'taibe', data: { title: item.title } })
    expect((await get(hrOnly)).status).toBe(404)
  })
})
