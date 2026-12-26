/**
 * Форма «Поставить задачу» на /queue: поведение в DOM (Q-20) — горячая клавиша отправки, старый Safari, фокус на
 * телефоне, черновик вкладки, итог прошлой отправки и предупреждение о дубле. Исполняется настоящий код из page.html,
 * вместо браузера — маленький DOM: кнопки берутся из разметки формы, события всплывают от элемента к форме.
 */
import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { OPEN_RULE_JS } from '../server/queue/open-rule'
import { queuePageBuild } from '../server/queue/page'
import { PAGE_SCRIPT } from '../server/queue/page-script'

const html = queuePageBuild().html + '\n' + PAGE_SCRIPT
const DRAFT_KEY = 'owner-queue-draft'

/** Кусок страницы между метками; нет метки — тест падает здесь, а не на непонятной ошибке ниже. */
function between(from: string, to: string): string {
  const a = html.indexOf(from)
  const b = html.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`в page.html нет «${from}» … «${to}»`)
  return html.slice(a, b + to.length)
}
const FORM_HTML = between('<form id="compose-form"', '</form>')
const COMPOSER_JS = between('var composer = (function () {', '\n  })();')
const LABELS_JS = between('var INBOX_TYPE = {', "low: 'низкая' };")
const PURE_JS = between('/* oq-pure:start', '/* oq-pure:end */')

type Ev = { type: string; target: El; prevented: boolean; preventDefault: () => void } & Record<string, unknown>
type Handler = (this: El, ev: Ev) => unknown

class El {
  value = ''
  title = ''
  innerHTML = ''
  textContent = ''
  className = ''
  disabled = false
  hidden = false
  readOnly = false
  children: El[] = []
  dataset: Record<string, string> = {}
  focused = 0
  requestSubmit?: () => void
  private attrs: Record<string, string> = {}
  private handlers: [string, Handler][] = []
  constructor(readonly parent: El | null = null) {
    parent?.children.push(this)
  }
  classList = {
    contains: (c: string) => this.className.split(' ').includes(c),
    add: (c: string) => {
      if (!this.classList.contains(c)) this.className += ` ${c}`
    },
  }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v) }
  getAttribute(k: string) { return this.attrs[k] ?? null }
  focus() { this.focused++ }
  click() { if (!this.disabled) void this.dispatch('click') }
  addEventListener(type: string, fn: Handler) { this.handlers.push([type, fn]) }
  /** Селекторы формы — только те, что в коде; незнакомый — ошибка, а не пустой ответ. */
  querySelectorAll(sel: string): El[] {
    const all = this.children.flatMap((c) => [c, ...c.children])
    if (sel === '.opt' || sel === '.compose-group .opt') return all.filter((e) => e.classList.contains('opt'))
    if (sel === '.compose-group') return all.filter((e) => e.classList.contains('compose-group'))
    const dim = /^\[data-dim="(\w+)"\]$/.exec(sel)?.[1]
    if (dim) return all.filter((e) => e.getAttribute('data-dim') === dim)
    throw new Error(`селектор «${sel}» тестовый DOM не знает`)
  }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null }
  closest(sel: string): El | null {
    const cls = sel.split('.').pop() ?? ''
    if (this.classList.contains(cls)) return this
    return this.parent?.closest(sel) ?? null
  }
  /** Событие идёт от элемента вверх; ждём и асинхронные обработчики (отправка). */
  async dispatch(type: string, init: Record<string, unknown> = {}): Promise<Ev> {
    const ev: Ev = { ...init, type, target: this, prevented: false, preventDefault() { ev.prevented = true } }
    const runs: unknown[] = []
    for (let at: El | null = this; at; at = at.parent) {
      for (const [t, fn] of at.handlers) if (t === type) runs.push(fn.call(at, ev))
    }
    await Promise.all(runs)
    return ev
  }
}

type Options = { coarse?: boolean; oldSafari?: boolean; storage?: Map<string, string> | 'denied'; loseFirst?: boolean }

function page({ coarse = false, oldSafari = false, storage = new Map(), loseFirst = false }: Options = {}) {
  const form = new El()
  const text = new El(form)
  const groups = [...FORM_HTML.matchAll(/<fieldset class="compose-group" data-dim="(\w+)"[\s\S]*?<\/fieldset>/g)].map((m) => {
    const group = new El(form)
    group.className = 'compose-group'
    group.setAttribute('data-dim', m[1]!)
    for (const o of m[0].matchAll(/data-val="(\w+)"/g)) {
      const opt = new El(group)
      opt.className = 'opt'
      opt.dataset.val = o[1]!
    }
    return group
  })
  if (groups.length !== 3) throw new Error('в форме ждём три группы: тип, срочность, важность')
  const send = new El(form)
  const ids: Record<string, El> = {
    'compose-form': form, 'compose-text': text, 'compose-send': send, 'compose-status': new El(form), 'compose-keys': new El(form),
    'compose-live': new El(form), 'compose-open': new El(),
  }

  // Отправка формы, как её делает браузер: через requestSubmit или нажатием кнопки submit.
  let submitting: Promise<unknown> = Promise.resolve()
  let submits = 0
  const submit = () => { submits++; submitting = form.dispatch('submit') }
  if (!oldSafari) form.requestSubmit = submit
  send.addEventListener('click', submit)

  const denied = () => { throw new Error('SecurityError') }
  const sessionStorage = storage === 'denied'
    ? { getItem: denied, setItem: denied, removeItem: denied }
    : {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
      }
  const ctx: Record<string, unknown> = createContext({
    URL, sessionStorage, crypto: globalThis.crypto, navigator: { platform: 'Win32' }, FILES: null, relay: null, relayLive: () => null,
    window: { matchMedia: (q: string) => ({ matches: q === '(pointer: coarse)' && coarse }) },
    document: { getElementById: (id: string) => ids[id] ?? null },
  })
  for (const js of [OPEN_RULE_JS, PURE_JS, LABELS_JS, COMPOSER_JS]) runInContext(js, ctx)

  // База как у сервера: занятый id — 409; loseFirst — первая запись дошла, а ответ потерялся.
  const docs = new Map<string, { inbox: { text: string } }>()
  let lose = loseFirst
  const db = {
    doc: (path: string) => ({
      set: async (data: { inbox: { text: string } }) => {
        if (docs.has(path)) throw Object.assign(new Error('Конфликт версии'), { status: 409 })
        docs.set(path, data)
        if (lose) { lose = false; throw new Error('Failed to fetch') }
      },
      get: async () => ({ data: docs.get(path) }),
    }),
  }
  ;(ctx.composer as { enable: (d: typeof db) => void }).enable(db)

  const opt = (val: string) => form.querySelectorAll('.opt').find((o) => o.dataset.val === val)!
  return {
    text, send, docs, opt,
    status: ids['compose-status']!, openBtn: ids['compose-open']!,
    submits: () => submits,
    sent: () => submitting,
    type: (value: string) => { text.value = value; return text.dispatch('input') },
    sentTexts: () => [...docs.values()].map((d) => d.inbox.text),
  }
}

describe('форма «Поставить задачу»: клавиша отправки', () => {
  it.each([['Ctrl', { ctrlKey: true }], ['⌘', { metaKey: true }]])('%s+Enter отправляет и из поля, и с кнопки типа', async (_name, mod) => {
    for (const from of ['text', 'button'] as const) {
      const p = page()
      await p.type('Проверить деплой')
      const ev = await (from === 'text' ? p.text : p.opt('idea')).dispatch('keydown', { key: 'Enter', code: 'Enter', ...mod })
      await p.sent()
      expect(ev.prevented).toBe(true)
      expect(p.sentTexts()).toEqual(['Проверить деплой'])
    }
  })

  it('просто Enter — новая строка; пустая форма по Ctrl+Enter не уходит', async () => {
    const p = page()
    await p.text.dispatch('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true })
    await p.type('Проверить деплой')
    const ev = await p.text.dispatch('keydown', { key: 'Enter', code: 'Enter' })
    expect(ev.prevented).toBe(false)
    expect(p.submits()).toBe(0)
  })

  it('Safari младше 16 без requestSubmit — отправляет через кнопку, один раз', async () => {
    const p = page({ oldSafari: true })
    await p.type('Проверить деплой')
    await p.text.dispatch('keydown', { key: 'Enter', code: 'Enter', metaKey: true })
    await p.sent()
    expect(p.submits()).toBe(1)
    expect(p.sentTexts()).toEqual(['Проверить деплой'])
  })
})

describe('форма «Поставить задачу»: фокус после отправки', () => {
  it.each([[true, 0], [false, 1]])('сенсорный экран: %s — фокус в поле возвращается %i раз', async (coarse, times) => {
    const p = page({ coarse })
    await p.type('Проверить деплой')
    p.send.click()
    await p.sent()
    expect(p.docs.size).toBe(1)
    expect(p.text.focused).toBe(times)
  })
})

describe('форма «Поставить задачу»: черновик', () => {
  it('перезагрузка возвращает текст и свой выбор; угаданное по тексту не закрепляется', async () => {
    const storage = new Map<string, string>()
    const before = page({ storage })
    await before.type('Добавить поле')
    await before.opt('now').dispatch('click')

    const after = page({ storage })
    expect(after.text.value).toBe('Добавить поле')
    expect(after.openBtn.getAttribute('data-draft')).toBe('1')
    expect(after.opt('now').getAttribute('aria-pressed')).toBe('true')
    // Тип не выбирали — он по-прежнему идёт за текстом, а выбранная срочность держится.
    await after.type('Идея: экспорт')
    expect(after.opt('idea').getAttribute('aria-pressed')).toBe('true')
    expect(after.opt('now').getAttribute('aria-pressed')).toBe('true')
  })

  it('после сбоя черновик остаётся вместе с текстом, после отправки его нет', async () => {
    const storage = new Map<string, string>()
    const p = page({ storage, loseFirst: true })
    await p.type('Проверить деплой')
    p.send.click()
    await p.sent()
    expect(p.text.value).toBe('Проверить деплой')
    expect(storage.get(DRAFT_KEY)).toContain('Проверить деплой')
    p.send.click()
    await p.sent()
    expect(p.text.value).toBe('')
    expect(storage.has(DRAFT_KEY)).toBe(false)
    expect(p.docs.size).toBe(1)
  })

  it.each([
    ['не JSON', '{'],
    ['не та форма', '{"text":7}'],
    ['чужое значение', '{"text":"Поле","draft":{"type":"constructor"},"manual":{"type":true}}'],
  ])('испорченный черновик (%s) форму не ломает', async (_name, saved) => {
    const p = page({ storage: new Map([[DRAFT_KEY, saved]]) })
    expect(p.opt('task').getAttribute('aria-pressed')).toBe('true')
    await p.type('Проверить деплой')
    expect(p.send.disabled).toBe(false)
  })

  it('хранилище закрыто (приватное окно) — форма печатает и отправляет', async () => {
    const p = page({ storage: 'denied' })
    await p.type('Проверить деплой')
    p.send.click()
    await p.sent()
    expect(p.sentTexts()).toEqual(['Проверить деплой'])
    expect(p.status.classList.contains('ok')).toBe(true)
  })
})

describe('форма «Поставить задачу»: подписи и итог', () => {
  it('итог с «Копировать» остаётся при вводе следующей задачи — только приглушён', async () => {
    const p = page()
    await p.type('На проде 502 у всех')
    p.send.click()
    await p.sent()
    expect(p.status.innerHTML).toContain('>Копировать</button>')
    await p.type('Д')
    expect(p.status.innerHTML).toContain('>Копировать</button>')
    expect(p.status.classList.contains('prev')).toBe(true)
  })

  it('первая попытка дошла со старым текстом — предупреждает о дубле, дописанное не теряет', async () => {
    const p = page({ loseFirst: true })
    await p.type('Проверить деплой')
    p.send.click()
    await p.sent()
    await p.type('Проверить деплой и пробу')
    p.send.click()
    await p.sent()
    expect(p.status.innerHTML).toContain('Получится дубль')
    expect(p.text.value).toBe('Проверить деплой и пробу')
    expect(p.sentTexts()).toEqual(['Проверить деплой'])
  })

  it('подпись формы говорит, что тип, срочность и важность подобраны', () => {
    expect(html).toContain('Тип, срочность и важность подобраны по тексту: поправьте, если не так.')
  })
})
