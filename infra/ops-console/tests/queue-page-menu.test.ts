/**
 * Меню «Очередь» на /queue: смена темы не закрывает его (Q-45). Исполняется настоящий код из page.html, вместо
 * браузера — маленький DOM: важно, что клик всплывает до document, где стоит «клик мимо меню».
 */
import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { queuePageBuild } from '../server/queue/page'
import { PAGE_SCRIPT } from '../server/queue/page-script'

const html = queuePageBuild().html + '\n' + PAGE_SCRIPT

/** Кусок страницы между метками; нет метки — тест падает здесь, а не на непонятной ошибке ниже. */
function between(from: string, to: string): string {
  const a = html.indexOf(from)
  const b = html.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`в page.html нет «${from}» … «${to}»`)
  return html.slice(a, b)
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
  const jumps = (sel: string) => (sel === 'details.jump[open]' && !menu.open ? [] : [menu])
  Object.assign(menu, { querySelectorAll: () => [themeRow, layoutRow], querySelector: () => summary })
  Object.assign(doc, { getElementById: (id: string) => byId[id] ?? null, querySelectorAll: jumps, querySelector: (sel: string) => jumps(sel)[0] ?? null })
  const context = createContext({
    document: doc,
    jumpQ: menu,
    rootEl: root,
    localStorage: { setItem() {}, removeItem() {} },
    scheduleDash() {},
  })
  runInContext(`(function () { ${MENU_JS}\n${THEME_JS} })()`, context)
  menu.open = true
  menu.dispatch('toggle')
  return { doc, menu, summary, themeRow, layoutRow, themeBtn, theme: () => root.getAttribute('data-theme') ?? 'auto', layoutClicks: () => layoutClicks }
}

describe('меню «Очередь» на /queue', () => {
  it('после смены темы остаётся открытым: темы листаются подряд, подпись строки — новая', () => {
    const p = page()
    for (const [theme, label] of [['light', 'светлая'], ['dark', 'тёмная'], ['auto', 'авто']]) {
      p.themeRow.click()
      expect(p.theme()).toBe(theme)
      expect(p.themeRow.textContent).toBe(`Тема: ${label}`)
      expect(p.menu.open).toBe(true)
    }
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
})
