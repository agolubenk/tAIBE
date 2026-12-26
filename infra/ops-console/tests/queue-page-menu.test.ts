/**
 * Меню «Очередь» на /queue: смена темы не закрывает его (Q-45). Исполняется настоящий код из page-header.ts
 * (модуль PAGE_HEADER, из которого собран скрипт страницы), вместо браузера — маленький DOM: важно, что клик
 * всплывает до document, где стоит «клик мимо меню».
 */
import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { queuePageBuild } from '../server/queue/page'
import { PAGE_HEADER } from '../server/queue/page-header'

/** Кусок PAGE_HEADER между метками; нет метки — тест падает здесь, а не на непонятной ошибке ниже. */
function between(from: string, to: string): string {
  const a = PAGE_HEADER.indexOf(from)
  const b = PAGE_HEADER.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`в PAGE_HEADER нет «${from}» … «${to}»`)
  return PAGE_HEADER.slice(a, b)
}
const MENU_JS = between('function closeJumps(', "headBar.addEventListener('click'")
const THEME_JS = between('var THEME_KEY = ', '// Автопередача входящих')

type Ev = { type: string; target: El } & Record<string, unknown>

class El {
  textContent = ''
  title = ''
  open = false
  focused = 0
  dataset: Record<string, string> = {}
  private attrs = new Map<string, string>()
  private handlers: [string, (ev: Ev) => void][] = []
  constructor(
    readonly parent: El | null = null,
    readonly kind = '',
  ) {}
  setAttribute(k: string, v: string) { this.attrs.set(k, v) }
  removeAttribute(k: string) { this.attrs.delete(k) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  addEventListener(type: string, fn: (ev: Ev) => void) { this.handlers.push([type, fn]) }
  focus() { this.focused++ }
  click() { this.dispatch('click') }
  closest(sel: string): El | null { return this.kind === sel ? this : (this.parent?.closest(sel) ?? null) }
  dispatch(type: string, init: Record<string, unknown> = {}) {
    const ev: Ev = { ...init, type, target: this }
    for (let at: El | null = this; at; at = at.parent) for (const [t, fn] of at.handlers) if (t === type) fn(ev)
  }
}

function page() {
  const doc = new El()
  const menu = new El(doc, 'details.jump')
  const summary = new El(menu)
  const row = (proxy: string) => Object.assign(new El(menu, '.jump-act'), { dataset: { proxy } })
  const themeRow = row('theme-btn')
  const layoutRow = row('layout-btn')
  const themeBtn = new El(doc)
  const layoutBtn = new El(doc)
  const byId: Record<string, El> = { 'theme-btn': themeBtn, 'theme-icon': new El(), 'theme-text': new El(), 'layout-btn': layoutBtn }
  let layoutClicks = 0
  layoutBtn.addEventListener('click', () => { layoutClicks++ })
  const root = new El()
  const storage = new Map<string, string>()
  const jumps = (sel: string) => (sel === 'details.jump[open]' && !menu.open ? [] : [menu])
  Object.assign(menu, { querySelectorAll: () => [themeRow, layoutRow], querySelector: () => summary })
  Object.assign(doc, { getElementById: (id: string) => byId[id] ?? null, querySelectorAll: jumps, querySelector: (sel: string) => jumps(sel)[0] ?? null })
  const context = createContext({
    document: doc,
    jumpQ: menu,
    rootEl: root,
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v) },
      removeItem: (k: string) => { storage.delete(k) },
    },
    scheduleDash() {},
  })
  runInContext(`(function () { ${MENU_JS}\n${THEME_JS} })()`, context)
  menu.open = true
  menu.dispatch('toggle')
  return {
    doc,
    menu,
    summary,
    themeRow,
    layoutRow,
    themeBtn,
    theme: () => root.getAttribute('data-theme') ?? 'auto',
    stored: () => storage.get('owner-queue-theme') ?? null,
    layoutClicks: () => layoutClicks,
  }
}

describe('меню «Очередь» на /queue', () => {
  it('после смены темы остаётся открытым: темы листаются подряд, подпись строки и кнопки — новые', () => {
    const p = page()
    for (const [theme, label, aria] of [
      ['light', 'светлая', 'Тема: светлая. Нажмите — тёмная'],
      ['dark', 'тёмная', 'Тема: тёмная. Нажмите — авто'],
      ['auto', 'авто', 'Тема: авто. Нажмите — светлая'],
    ]) {
      p.themeRow.click()
      expect(p.theme()).toBe(theme)
      expect(p.themeRow.textContent).toBe(`Тема: ${label}`)
      expect(p.themeBtn.getAttribute('aria-label')).toBe(aria)
      expect(p.themeBtn.title).toContain(`Тема: ${label}`)
      expect(p.menu.open).toBe(true)
    }
  })

  it('выбор темы сохраняется в localStorage, авто — снимает сохранённый', () => {
    const p = page()
    p.themeRow.click()
    expect(p.stored()).toBe('light')
    p.themeRow.click()
    expect(p.stored()).toBe('dark')
    p.themeRow.click()
    expect(p.stored()).toBeNull()
  })

  it('другая строка нажимает свою кнопку один раз и закрывает меню', () => {
    const p = page()
    p.layoutRow.click()
    expect(p.layoutClicks()).toBe(1)
    expect(p.menu.open).toBe(false)
  })

  it('клик мимо меню, в том числе по кнопке темы в шапке, и Esc закрывают его', () => {
    const p = page()
    p.doc.click()
    expect(p.menu.open).toBe(false)
    p.menu.open = true
    p.themeBtn.click()
    expect([p.theme(), p.menu.open]).toEqual(['light', false])
    p.menu.open = true
    p.doc.dispatch('keydown', { key: 'Escape' })
    expect([p.menu.open, p.summary.focused]).toEqual([false, 1])
  })

  it('строка темы — настоящая кнопка: Enter и Space на ней браузер превращает в клик', () => {
    const html = queuePageBuild().html
    expect(html).toMatch(/<button[^>]*class="jump-act"[^>]*data-proxy="theme-btn"[^>]*>/)
    expect(html).toMatch(/<button[^>]*class="jump-act"[^>]*data-proxy="layout-btn"[^>]*>/)
  })
})
