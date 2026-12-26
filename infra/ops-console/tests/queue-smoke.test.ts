/**
 * Браузерный smoke /queue на 390, 1280 и 1400 px: шапка, модалки, «К решениям ↓», фокус, тема и раскладка.
 * Страница собирается тем же queuePageBuild(), что отдаёт прод; API отвечает заглушками — сеть и база не нужны.
 * Нужен установленный Chrome/Chromium (путь — CHROME_PATH или стандартные места).
 */
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright-core'
import { queuePageBuild } from '../server/queue/page'

const built = queuePageBuild()
let server: Server
let browser: Browser
let port: number

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  '/usr/local/bin/google-chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter((p): p is string => !!p)

function chromePath(): string {
  const found = CHROME_CANDIDATES.find((p) => existsSync(p))
  if (!found) throw new Error(`queue smoke: не найден Chrome/Chromium (проверены пути: ${CHROME_CANDIDATES.join(', ')})`)
  return found
}

async function visible(page: Page, selector: string): Promise<boolean> {
  return page.locator(selector).first().evaluate((el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0
  }).catch(() => false)
}

async function open(width: number, height: number) {
  const ctx = await browser.newContext({ viewport: { width, height } })
  const page = await ctx.newPage()
  page.setDefaultTimeout(5_000)
  await page.goto(`http://127.0.0.1:${port}/queue`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#head-bar')
  await page.waitForTimeout(300)
  return { ctx, page }
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const json = (body: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (path === '/queue' || path === '/queue/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(built.html)
      return
    }
    if (path.startsWith('/queue/assets/')) {
      const body = built.assets.get(path.slice('/queue/assets/'.length))
      if (body === undefined) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
      res.end(body)
      return
    }
    if (path === '/api/oq/v1/products') return json({ products: [{ slug: 'hr-helper', name: 'HR Helper' }], default: 'hr-helper' })
    if (path === '/api/oq/v1/sessions') return json({ products: [] })
    if (path === '/api/oq/v1/relay') return json({})
    if (path.startsWith('/api/oq/v1/prs') || path.startsWith('/api/oq/v1/team')) return json(path.startsWith('/api/oq/v1/team') ? null : {})
    if (path.startsWith('/api/oq/v1/db/work/')) return json({ doc: { data: {} } })
    if (path.startsWith('/api/oq/v1/db/')) return json({ docs: [] })
    return json({})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  browser = await chromium.launch({ executablePath: chromePath(), args: ['--no-sandbox'] })
}, 30_000)

afterAll(async () => {
  await browser?.close()
  await new Promise<void>((resolve) => server?.close(() => resolve()))
})

describe('smoke /queue в браузере', () => {
  it('390 px: тема в шапке, модалки «Отчёты» и «Поставить задачу», Esc/✕, фокус, тема помнится', async () => {
    const { ctx, page } = await open(390, 844)
    try {
      expect(await visible(page, '#compose-open')).toBe(true)
      expect(await visible(page, '#reports-open')).toBe(true)
      expect(await visible(page, '#theme-btn')).toBe(true)
      await page.waitForSelector('#memos-open', { state: 'attached' }).catch(() => {})
      expect(await visible(page, '#memos-open')).toBe(false)
      expect(await visible(page, '.page-head .lede')).toBe(false)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

      await page.locator('#reports-open').click()
      await page.waitForSelector('#reports-dlg[open]')
      expect(await page.evaluate(() => document.getElementById('reports-dlg')!.contains(document.activeElement))).toBe(true)
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !(document.getElementById('reports-dlg') as HTMLDialogElement | null)?.open)
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('reports-open')

      await page.locator('#reports-open').click()
      await page.waitForSelector('#reports-dlg[open]')
      const canScroll = await page.locator('#reports-dlg').evaluate((el) => el.scrollHeight > el.clientHeight + 100)
      if (canScroll) {
        await page.evaluate(() => {
          const d = document.getElementById('reports-dlg')!
          d.scrollTop = 200
          d.dispatchEvent(new Event('scroll'))
        })
        await page.locator('#reports-dlg [data-close]').click()
        await page.waitForFunction(() => !(document.getElementById('reports-dlg') as HTMLDialogElement | null)?.open)
        await page.locator('#reports-open').click()
        await page.waitForSelector('#reports-dlg[open]')
        expect(await page.locator('#reports-dlg').evaluate((el) => el.scrollTop)).toBeGreaterThan(150)
        await page.locator('#reports-dlg [data-close]').click()
      } else {
        await page.locator('#reports-dlg [data-close]').click()
      }

      await page.locator('#compose-open').click()
      await page.waitForSelector('#compose[open]')
      expect(await page.evaluate(() => document.getElementById('compose')!.contains(document.activeElement))).toBe(true)
      await page.locator('#compose [data-close]').click()
      await page.waitForFunction(() => !(document.getElementById('compose') as HTMLDialogElement | null)?.open)

      await page.locator('#jump-queue > summary').click()
      expect(await visible(page, '.jump-memos .jump-act')).toBe(true)
      expect(await page.locator('.jump-memos .jump-act').textContent()).toBe('Памятки')
      await page.keyboard.press('Escape')

      const before = await page.evaluate(() => document.documentElement.getAttribute('data-theme') ?? 'auto')
      await page.locator('#theme-btn').click()
      const after = await page.evaluate(() => document.documentElement.getAttribute('data-theme') ?? 'auto')
      expect(after).not.toBe(before)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForSelector('#head-bar')
      expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme') ?? 'auto')).toBe(after)
    } finally {
      await ctx.close()
    }
  }, 30_000)

  it('1280 px: отчёты в странице, «К решениям ↓» в липкой шапке ведёт к решениям', async () => {
    const { ctx, page } = await open(1280, 900)
    try {
      expect(await visible(page, '#reports-col')).toBe(true)
      expect(await visible(page, '#reports-open')).toBe(false)
      expect(await visible(page, '.hb-to-dec')).toBe(true)
      expect(await page.locator('#head-bar').evaluate((el) => getComputedStyle(el).position)).toBe('sticky')
      await page.locator('.hb-to-dec').click()
      await page.waitForTimeout(200)
      expect(await page.evaluate(() => location.hash)).toBe('#sec-decision')
    } finally {
      await ctx.close()
    }
  }, 30_000)

  it('1400 px: две колонки, «К решениям ↓» скрыта, тема в шапке', async () => {
    const { ctx, page } = await open(1400, 900)
    try {
      expect(await visible(page, '#reports-col')).toBe(true)
      expect(await visible(page, '.hb-to-dec')).toBe(false)
      expect(await visible(page, '#theme-btn')).toBe(true)
      expect(await page.locator('.cols').evaluate((el) => getComputedStyle(el).display)).toBe('grid')
    } finally {
      await ctx.close()
    }
  }, 30_000)
})
