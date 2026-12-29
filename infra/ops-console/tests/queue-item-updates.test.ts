// Страница /queue: подсветка обновлений агента и история карточки: чистые функции из oq-pure и разметка окна.
import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { OPEN_RULE_JS } from '../server/queue/open-rule'
import { queuePageBuild } from '../server/queue/page'
import { PAGE_SCRIPT } from '../server/queue/page-script'

const html = queuePageBuild().html + '\n' + PAGE_SCRIPT
function pure() {
  const a = html.indexOf('/* oq-pure:start')
  const b = html.indexOf('/* oq-pure:end */')
  expect(a).toBeGreaterThan(0)
  expect(b).toBeGreaterThan(a)
  const ctx: Record<string, unknown> = createContext({ URL })
  runInContext(OPEN_RULE_JS, ctx)
  runInContext(html.slice(a, b), ctx)
  return ctx
}

describe('подсветка обновления карточки', () => {
  it('версия или updatedAt выросли — обновлено; без прошлой отметки или не выросли — нет', () => {
    const f = pure().itemSeenChanged as (prev: unknown, version: number, updatedAt: number) => boolean
    expect(f({ v: 1, at: 1000 }, 2, 2000)).toBe(true)
    expect(f({ v: 1, at: 1000 }, 1, 2000)).toBe(true)
    expect(f({ v: 1, at: 1000 }, 1, 1000)).toBe(false)
    expect(f(null, 2, 2000)).toBe(false)
    expect(f(5, 2, 2000)).toBe(false)
  })

  it('в странице есть окно истории, кнопка «История», метка «обновлено» и запрос /history/items/', () => {
    expect(html).toContain('id="oq-history"')
    expect(html).toContain('mini-btn hist-btn')
    expect(html).toContain('chip-updated')
    expect(html).toContain("/api/oq/v1/history/items/")
    expect(html).toContain('oq-item-seen')
  })

  it('у карточек есть мини-группа id/ссылки, режим уточнения и тост ответа', () => {
    expect(html).toContain('data-copy-id=')
    expect(html).toContain('data-copy-link=')
    expect(html).toContain('class="clarify-toggle"')
    expect(html).toContain('id="oq-toasts"')
    expect(html).toContain('На задачу «')
  })

  it('таймер исчезновения идёт по анимации: .melt-left, 10 с и «Ознакомился» с историей уточнений', () => {
    expect(html).toContain('class="melt-left"')
    expect(html).toContain('MELT_MS = 10000')
    expect(html).toContain('updateMeltCount')
    expect(html).toContain("ct.textContent = cAnswered ? 'Ознакомился' : 'Уточнить'")
    expect(html).toContain('.clarify-toggle.is-ack')
    expect(html).toContain('Прошлые уточнения · ')
    expect(html).toContain('clarifyLog')
  })

  it('в разделах «На сервере» и «Проверить руками» есть «Сохранить в памятки» и окно выбора', () => {
    expect(html).toContain('data-save-memo="server"')
    expect(html).toContain('data-save-memo="check"')
    expect(html).toContain('id="memo-save-dlg"')
    expect(html).toContain('Отправить агенту')
    expect(html).toContain('доработай текст промптом')
    expect(html).toContain('сессии-создателя пункта и Контроля')
  })

  it('поле выбора дат рисуется в карточке один раз (защита от дубля после синка)', () => {
    expect((html.match(/<fieldset class="dates">/g) ?? []).length).toBe(1)
  })
})

describe('изменённые поля версии', () => {
  it('сравнивает снимки и отдаёт изменившиеся поля; без снимка — null', () => {
    const f = pure().histChangedKeys as (after: unknown, prev: unknown) => string[] | null
    expect(f({ title: 'B', body: 'x', cmd: 'a' }, { title: 'A', body: 'x', cmd: 'a' })).toEqual(['title'])
    expect(f({ title: 'A', body: 'x' }, { title: 'A', body: 'x', pr: 5 })).toEqual(['pr'])
    expect(f({ title: 'A' }, { title: 'A' })).toEqual([])
    expect(f({ title: 'A' }, undefined)).toEqual(['title'])
    expect(f({ title: 'A' }, null)).toBeNull()
    expect(f({ truncated: true, head: '…' }, { title: 'A' })).toBeNull()
  })
})

describe('разметка текста карточки', () => {
  const textHtml = (input: string) => {
    const start = html.indexOf('  function inlineText(')
    const end = html.indexOf('\n  function safeLink(', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))
    const ctx: Record<string, unknown> = createContext({})
    runInContext(`function esc(s) { return (${esc.toString()})(s); }`, ctx)
    runInContext(html.slice(start, end), ctx)
    return (ctx.textToHtml as (t: string) => string)(input)
  }

  it('смешанные нумерованные и маркированные списки — отдельные ol/ul без сырых маркеров', () => {
    const out = textHtml('1. Проход по проду.\n- доска;\n- карточка;\n2. Второй шаг.')
    expect(out).toContain('<ol>')
    expect(out).toContain('<ul>')
    expect(out).toContain('<li>Проход по проду.</li>')
    expect(out).toContain('<li>доска;</li>')
    expect(out).not.toMatch(/<p>.*- доска/)
    // Нумерация после разрыва списка сохраняется: 2. не превращается в 1.
    expect(out).toContain('<ol start="2"><li>Второй шаг.</li></ol>')
  })

  it('SQL без ограды и код в ``` получают блок кода с кнопкой «Копировать»', () => {
    const sql = '2. Посчитать:\n\nWITH urls AS (\n  SELECT 1\n)\nSELECT * FROM urls;\n\nПосле.'
    const out = textHtml(sql)
    expect(out).toContain('<div class="cmd"><pre><code>WITH urls AS (')
    expect(out).toContain('<button class="copy" type="button">Копировать</button>')
    expect(out).toContain('<p>После.</p>')
    const fenced = textHtml('Команда:\n```bash\necho hi\n```')
    expect(fenced).toContain('<pre><code>echo hi</code></pre>')
    expect(fenced).not.toContain('```')
  })

  it('обычный текст с переносами остаётся абзацем', () => {
    const out = textHtml('Первая строка\nвторая строка')
    expect(out).toBe('<p>Первая строка<br>вторая строка</p>')
  })
})
