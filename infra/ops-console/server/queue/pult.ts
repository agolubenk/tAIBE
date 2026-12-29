/**
 * Страница очереди «Пульт» — боевой перенос согласованного прототипа (tAIBE #944) на живые данные.
 * Разметка и стили — из прототипа (server/queue/pult.html), клиент — server/queue/pult.js (внешний ассет
 * /queue/assets/pult.<хэш>.js, как у прежней страницы: CSP без inline-скриптов, кроме хэша темы).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { SESSION_COOKIE } from '../auth/session'
import { notifyOnly, resolveActor } from './auth'
import { QUEUE_ASSETS, queueCsp } from './page'

type Built = { html: string; assets: Map<string, string>; themeHash: string }

let built: Built | null = null

function sha256(text: string, encoding: 'hex' | 'base64'): string {
  return createHash('sha256').update(text, 'utf8').digest(encoding)
}

export function pultPageBuild(): Built {
  if (built) return built
  const dir = dirname(fileURLToPath(import.meta.url))
  const raw = readFileSync(join(dir, 'pult.html'), 'utf8')
  const js = readFileSync(join(dir, 'pult-client.js'), 'utf8')
  const themeOpen = raw.indexOf('<script>')
  const themeClose = raw.indexOf('</script>', themeOpen)
  const marker = raw.indexOf('<!--PULT_SCRIPT-->')
  const bodyEnd = raw.lastIndexOf('</body>')
  if (themeOpen < 0 || themeClose < 0 || marker < 0 || bodyEnd < themeOpen) {
    throw new Error('pult.html: нет скрипта темы, метки скрипта или </body>')
  }
  const name = `pult.${sha256(js, 'hex').slice(0, 16)}.js`
  const assets = new Map<string, string>([[name, js]])
  const html = raw.slice(0, marker) + `<script src="${QUEUE_ASSETS}${name}"></script>` + raw.slice(marker + '<!--PULT_SCRIPT-->'.length)
  const themeHash = sha256(html.slice(themeOpen + '<script>'.length, html.indexOf('</script>', themeOpen)), 'base64')
  built = { html, assets, themeHash }
  return built
}

export async function pultPage(c: Context) {
  const actor = await resolveActor(c.req.header('authorization'), getCookie(c, SESSION_COOKIE))
  if (!actor) return c.redirect('/login?next=%2Fqueue', 302)
  if (notifyOnly(actor)) return c.text('Forbidden', 403, { 'Cache-Control': 'no-store' })
  const { html, themeHash } = pultPageBuild()
  const host = (c.req.header('host') ?? '').trim().toLowerCase()
  const cspHost = /^([a-z0-9-]+(\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(:\d{1,5})?$/.test(host) ? host : "'self'"
  c.header('Content-Security-Policy', queueCsp(cspHost, themeHash, [], ['https://api.github.com']))
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Frame-Options', 'DENY')
  return c.html(html)
}
