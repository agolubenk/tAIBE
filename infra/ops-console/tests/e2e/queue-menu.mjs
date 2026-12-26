/**
 * Браузерная проверка меню «Очередь» на /queue (Q-45): смена темы не закрывает меню, темы листаются подряд,
 * клик мимо и Esc закрывают. Строка «Тема» в меню видна на ширине 641–1399 px (на телефоне тема в шапке).
 * Страница собирается настоящим queuePageBuild(), внешние скрипты вставляются инлайном — сервер и сеть не нужны.
 * Запуск: npm run test:e2e:queue-menu (нужны браузеры: npx playwright install chromium webkit).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { queuePageBuild } from '../../server/queue/page.ts'

const built = queuePageBuild()
let html = built.html
for (const [name, body] of built.assets) {
  const tag = `<script src="/queue/assets/${name}"></script>`
  if (!html.includes(tag)) throw new Error(`в сборке нет тега ${tag}`)
  html = html.replace(tag, `<script>${body}</script>`)
}

// Страница должна прийти с настоящего origin: на about:blank localStorage недоступен.
const server = createServer((req, res) => {
  if (req.url === '/queue') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
  } else {
    res.writeHead(404)
    res.end()
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/queue`

const shots = mkdtempSync(join(tmpdir(), 'queue-menu-e2e-'))
const ROW = '#jump-queue .jump-act[data-proxy="theme-btn"]'
const state = (page) =>
  page.evaluate(() => {
    const menu = document.getElementById('jump-queue')
    const row = menu.querySelector('.jump-act[data-proxy="theme-btn"]')
    return {
      open: menu.open,
      theme: document.documentElement.getAttribute('data-theme') ?? 'auto',
      label: row.textContent,
      aria: document.getElementById('theme-btn').getAttribute('aria-label'),
      stored: localStorage.getItem('owner-queue-theme'),
    }
  })

async function check(browserName, type) {
  const browser = await type.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } })
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#jump-queue > summary')
    await page.click('#jump-queue > summary')

    for (const [theme, label] of [
      ['light', 'светлая'],
      ['dark', 'тёмная'],
      ['auto', 'авто'],
    ]) {
      await page.click(ROW)
      const s = await state(page)
      assert.equal(s.theme, theme, `${browserName}: тема после клика`)
      assert.equal(s.label, `Тема: ${label}`, `${browserName}: подпись строки`)
      assert.equal(s.open, true, `${browserName}: меню закрылось после смены темы`)
      assert.equal(s.stored, theme === 'auto' ? null : theme, `${browserName}: тема в localStorage`)
      assert.ok(s.aria.startsWith(`Тема: ${label}.`), `${browserName}: aria-label кнопки темы`)
    }
    await page.screenshot({ path: join(shots, `${browserName}-theme.png`) })

    await page.focus(ROW)
    await page.keyboard.press('Enter')
    let s = await state(page)
    assert.equal(s.theme, 'light', `${browserName}: Enter на строке темы меняет тему`)
    assert.equal(s.open, true, `${browserName}: Enter — меню остаётся открытым`)
    await page.keyboard.press('Space')
    s = await state(page)
    assert.equal(s.theme, 'dark', `${browserName}: Space на строке темы меняет тему`)
    assert.equal(s.open, true, `${browserName}: Space — меню остаётся открытым`)

    await page.click('h1')
    s = await state(page)
    assert.equal(s.open, false, `${browserName}: клик мимо меню закрывает его`)

    await page.click('#jump-queue > summary')
    assert.equal((await state(page)).open, true, `${browserName}: меню открывается снова`)
    await page.keyboard.press('Escape')
    assert.equal((await state(page)).open, false, `${browserName}: Esc закрывает меню`)
    await page.screenshot({ path: join(shots, `${browserName}-closed.png`) })

    console.log(`ok ${browserName}`)
  } finally {
    await browser.close()
  }
}

await check('chromium', chromium)
await check('webkit', webkit)
server.close()
writeFileSync(join(shots, 'README.txt'), 'Снимки меню «Очередь»: theme.png — меню открыто после смены темы, closed.png — после Esc.\n')
console.log(`снимки: ${shots}`)
