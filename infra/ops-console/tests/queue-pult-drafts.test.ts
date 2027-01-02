/**
 * «Пульт»: live-обновление перерисовывает колонки целиком. Черновик поля и фокус должны пережить перерисовку,
 * иначе набранный комментарий/уточнение пропадает на каждом опросе (раз в 12–60 с) и WS-событии.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const clientJs = readFileSync(join(process.cwd(), 'server/queue/pult-client.js'), 'utf8')

type Field = {
  value: string
  dataset: Record<string, string>
  matches(sel: string): boolean
  closest(sel: string): { dataset: Record<string, string> } | null
  dispatchEvent(): void
  focus(): void
  setSelectionRange(): void
  selectionStart: number
  selectionEnd: number
}

function field(id: string, kind: 'note' | 'clarify' | 'gcustom' | 'date', extra = ''): Field {
  const attr = kind === 'note' ? '[data-note]' : kind === 'clarify' ? '[data-clarify-text]' : kind === 'gcustom' ? '.gcustom' : '[data-date-part]'
  const dataset: Record<string, string> = { id }
  if (kind === 'gcustom') dataset.gcustom = extra
  if (kind === 'date') dataset.datePart = extra
  return {
    value: '',
    dataset,
    selectionStart: 0,
    selectionEnd: 0,
    matches: (sel: string) => sel.split(',').map((s) => s.trim()).includes(attr),
    closest: (sel: string) => (sel === '[data-id]' ? { dataset: { id } } : null),
    dispatchEvent: () => {},
    focus: () => {},
    setSelectionRange: () => {},
  }
}

function loadHelpers(fields: Field[]) {
  const start = clientJs.indexOf('/* Live-обновление перерисовывает')
  const end = clientJs.indexOf('function renderWorkspace()')
  if (start < 0 || end < 0) throw new Error('В pult-client.js нет блока черновиков')
  const block = clientJs.slice(start, end)
  let current = fields
  const wsEl = { querySelectorAll: () => current }
  const document = { activeElement: null as Field | null }
  class FakeEvent {
    constructor(public type: string, public opts?: unknown) {}
  }
  const api = new Function('wsEl', 'document', 'Event', `${block}; return { captureDrafts, restoreDrafts, clearDrafts };`)(wsEl, document, FakeEvent) as {
    captureDrafts(): void
    restoreDrafts(): void
    clearDrafts(id: string): void
  }
  return {
    ...api,
    setFields(next: Field[]) {
      current = next
    },
    setActive(el: Field | null) {
      document.activeElement = el
    },
    active: () => document.activeElement,
  }
}

describe('«Пульт»: черновики переживают live-перерисовку', () => {
  it('набранный текст и фокус возвращаются после новой отрисовки карточки', () => {
    const before = loadHelpers([])
    const oldNote = field('d-1', 'note')
    oldNote.value = 'частичный ответ'
    const oldCustom = field('d-1', 'gcustom', '1')
    oldCustom.value = 'свой вариант'
    before.setFields([oldNote, oldCustom])
    before.setActive(oldCustom)
    before.captureDrafts()

    const newNote = field('d-1', 'note')
    const newCustom = field('d-1', 'gcustom', '1')
    newCustom.focus = () => before.setActive(newCustom)
    const other = field('d-2', 'note')
    before.setFields([newNote, newCustom, other])
    before.setActive(null)
    before.restoreDrafts()

    expect(newNote.value).toBe('частичный ответ')
    expect(newCustom.value).toBe('свой вариант')
    expect(other.value).toBe('')
    expect(before.active()).toBe(newCustom)
  })

  it('после сохранения ответа черновик очищается и не всплывает снова', () => {
    const h = loadHelpers([])
    const old = field('d-2', 'note')
    old.value = 'уже отправил'
    h.setFields([old])
    h.setActive(old)
    h.captureDrafts()
    h.clearDrafts('d-2')

    const fresh = field('d-2', 'note')
    h.setFields([fresh])
    h.restoreDrafts()
    expect(fresh.value).toBe('')
  })

  it('renderWorkspace снимает черновики до перерисовки и возвращает после', () => {
    expect(clientJs).toContain('captureDrafts();')
    expect(clientJs).toContain('restoreDrafts();')
    expect(clientJs.indexOf('captureDrafts();')).toBeLessThan(clientJs.indexOf('restoreDrafts();'))
  })

  it('«Пульт» не качает всю очередь на каждом опросе: полный снимок /changes и дельта по курсору', () => {
    expect(clientJs).toContain("'/api/oq/v1/changes?col=items,checks,work'")
    expect(clientJs).toContain('function fetchQueueDelta')
    expect(clientJs).toContain('&since=')
    expect(clientJs).toContain('err.status === 410')
    expect(clientJs).not.toContain("apiFetch('/api/oq/v1/db/items')")
    expect(clientJs).not.toContain("apiFetch('/api/oq/v1/db/checks')")
    expect(clientJs).not.toContain("apiFetch('/api/oq/v1/db/work')")
  })
})
