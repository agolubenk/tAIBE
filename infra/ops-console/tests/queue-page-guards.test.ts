/**
 * Стража страницы /queue: модули после сплита Q-17 не растут без предела, собранный код остаётся валидным JS,
 * а разметка сохраняет базовые вещи доступности. Бюджет gzip — по замерам 01.01.2027: JS 98,6 КБ, CSS 16,0 КБ
 * (снимок состояния и шаги пункта: state и steps в карточке, 30.12; до этого 27.12 — JS 96,3 КБ с очередью задач и
 * номером версии, OPS-77, и 91,7 КБ с фазами и версиями, d-verphases-2612), CSS 15,1 КБ.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { queuePageBuild } from '../server/queue/page'
import { PAGE_SCRIPT } from '../server/queue/page-script'
import { PAGE_CSS_BASE } from '../server/queue/page-css-base'
import { PAGE_CSS_WORK } from '../server/queue/page-css-work'

const DIR = join(__dirname, '../server/queue')
const MONTHLY_GZIP_BUDGET = { js: 100_000, css: 17_000 }

describe('модули страницы /queue', () => {
  it('каждый page-модуль — не больше 500 строк: сплит Q-17 не размывается', () => {
    const over = readdirSync(DIR)
      .filter((f) => /^page-.*\.ts$/.test(f))
      .map((f) => [f, readFileSync(join(DIR, f), 'utf8').split('\n').length] as const)
      .filter(([, lines]) => lines > 500)
    expect(over).toEqual([])
  })

  it('PAGE_SCRIPT собирается в валидный JS и стили подставлены в страницу', () => {
    expect(() => new Function(PAGE_SCRIPT)).not.toThrow()
    const built = queuePageBuild()
    expect(built.html).toContain('<style>')
    expect(built.html).not.toContain('<!--PAGE_STYLE-->')
    expect(built.assets.size).toBeGreaterThan(0)
  })

  it('бюджет сжатых ассетов: JS и CSS не растут бесконтрольно', () => {
    const css = PAGE_CSS_BASE + PAGE_CSS_WORK
    expect(gzipSync(PAGE_SCRIPT).length).toBeLessThanOrEqual(MONTHLY_GZIP_BUDGET.js)
    expect(gzipSync(css).length).toBeLessThanOrEqual(MONTHLY_GZIP_BUDGET.css)
  })
})

describe('доступность разметки страницы /queue', () => {
  const raw = readFileSync(join(DIR, 'page.html'), 'utf8')

  it('у документа задан язык', () => {
    expect(raw).toMatch(/<html[^>]*\blang="ru"/)
  })

  it('у каждой кнопки есть доступное имя: текст, aria-label или title', () => {
    const missing: string[] = []
    for (const m of raw.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
      const attrs = m[1] ?? ''
      const text = (m[2] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      const hasName = text || /\baria-label="[^"]+"/.test(attrs) || /\btitle="[^"]+"/.test(attrs)
      if (!hasName) missing.push(attrs.trim())
    }
    expect(missing).toEqual([])
  })

  it('у каждого диалога есть подпись', () => {
    for (const m of raw.matchAll(/<dialog\b([^>]*)>/g)) {
      expect(m[1], m[0]).toMatch(/\baria-(?:label|labelledby)="[^"]+"/)
    }
  })
})
