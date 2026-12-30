/**
 * Страница очереди задач /queue — страница артефакта claude.ai (page.html), перенесённая как есть,
 * с базой консоли вместо базы артефакта (page-scripts.ts) и вложениями входящих (page-files.ts). Доступ — сессия
 * владельца или токен очереди (бот очереди открывает страницу с Bearer-заголовком на каждый запрос к консоли).
 *
 * Скрипты — внешними файлами /queue/assets/<имя>.<хэш содержимого>.js. Браузер кэширует их надолго (private,
 * immutable) и при повторном открытии не скачивает: раньше они шли инлайном под одноразовым nonce, около 68 КБ gzip
 * на каждое открытие. Порядок и места тегов прежние. CSP — без nonce и без unsafe-inline: script-src разрешает только
 * каталог /queue/assets/ этого хоста и хэш короткого скрипта темы в <head> (он срабатывает до первой отрисовки).
 * Каталог, а не 'self': файлы вложений отдаются с того же хоста с типом, который прислал загрузивший. Ассеты — с той
 * же авторизацией, что и страница: в коде страницы есть пункты-примеры владельца.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { SESSION_COOKIE } from '../auth/session'
import { notifyOnly, resolveActor } from './auth'
import { ENHANCE_JS, SHIM_JS } from './page-scripts'
import { FILES_JS } from './page-files'
import { LANES_JS } from './page-lanes'
import { PRODUCTS_JS } from './page-products'
import { REPORTS_JS } from './page-reports'
import { TEAM_JS } from './page-team'
import { SESSIONS_JS } from './page-sessions'
import { MEMOS_JS } from './page-memos'
import { PLAN_NOW_JS } from './page-plan-now'
import { PAGE_CSS_BASE } from './page-css-base'
import { PAGE_CSS_WORK } from './page-css-work'
import { PAGE_SCRIPT } from './page-script'
import { OPEN_RULE_JS } from './open-rule'
import { listDocs } from './list'
import type { Visibility } from './products'

export const QUEUE_ASSETS = '/queue/assets/'

type Built = { html: string; assets: Map<string, string>; themeHash: string }

let built: Built | null = null

function sha256(text: string, encoding: 'hex' | 'base64'): string {
  return createHash('sha256').update(text, 'utf8').digest(encoding)
}

/** Тег внешнего скрипта; имя несёт хэш содержимого — новая версия получает новый адрес, старый кэш не мешает. */
function scriptTag(assets: Map<string, string>, base: string, body: string): string {
  const name = `${base}.${sha256(body, 'hex').slice(0, 16)}.js`
  assets.set(name, body)
  return `<script src="${QUEUE_ASSETS}${name}"></script>`
}

export function queuePageBuild(): Built {
  if (built) return built
  const raw = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'page.html'), 'utf8')
  // В page.html один скрипт — тема в <head> (до первой отрисовки, DOM не трогает); стили и код страницы — в модулях
  // (page-css-*.ts, page-script.ts). Второй инлайн-скрипт был бы заблокирован CSP — поэтому отказ.
  const mainEnd = raw.indexOf('</main>')
  const styleAt = raw.indexOf('<!--PAGE_STYLE-->')
  const themeOpen = raw.indexOf('<script>')
  if (mainEnd < 0 || styleAt < 0 || styleAt > mainEnd || themeOpen < 0 || themeOpen > mainEnd) {
    throw new Error('page.html: нет стилей до </main> или скрипта темы в <head>')
  }
  if ((raw.match(/<script/g) ?? []).length !== 1) throw new Error('page.html: ожидался ровно один <script> (тема)')
  const html = raw.slice(0, styleAt) + '<style>\n' + PAGE_CSS_BASE + PAGE_CSS_WORK + '</style>' +
    raw.slice(styleAt + '<!--PAGE_STYLE-->'.length)
  const themeClose = html.indexOf('</script>', themeOpen)
  const end = html.lastIndexOf('</body>')
  if (themeClose < 0 || end < mainEnd) throw new Error('page.html: нет скрипта темы или </body>')
  const assets = new Map<string, string>()
  // Подмена базы, правило «открыт ли пункт» (oqItemState — то же, что у GET /db/items?open=1), вложения, данные и
  // группировка «Хода работ» — до кода страницы (она берёт window.__oqFiles, __oqReports и __oqLanes), кнопки мёржа — после.
  const page =
    html.slice(0, end) +
    scriptTag(assets, 'shim', SHIM_JS) + '\n' +
    scriptTag(assets, 'open-rule', OPEN_RULE_JS) + '\n' +
    scriptTag(assets, 'files', FILES_JS) + '\n' +
    scriptTag(assets, 'reports', REPORTS_JS) + '\n' +
    scriptTag(assets, 'lanes', LANES_JS) + '\n' +
    scriptTag(assets, 'page', PAGE_SCRIPT) + '\n' +
    scriptTag(assets, 'enhance', ENHANCE_JS) + '\n' +
    scriptTag(assets, 'products', PRODUCTS_JS) + '\n' +
    scriptTag(assets, 'team', TEAM_JS) + '\n' +
    scriptTag(assets, 'sessions', SESSIONS_JS) + '\n' +
    scriptTag(assets, 'memos', MEMOS_JS) + '\n' +
    scriptTag(assets, 'plan-now', PLAN_NOW_JS) + '\n' +
    html.slice(end)
  built = { html: page, assets, themeHash: sha256(html.slice(themeOpen + '<script>'.length, themeClose), 'base64') }
  return built
}

/**
 * Хост для CSP — как его прислал браузер, с портом (localhost:8797 в разработке): источник без порта совпадает только
 * с портом схемы по умолчанию. Заголовок попадает в CSP, поэтому только имя и порт; иначе — 'self'.
 */
function cspHost(c: Context): string {
  const host = (c.req.header('host') ?? '').trim().toLowerCase()
  return /^([a-z0-9-]+(\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(:\d{1,5})?$/.test(host) ? host : "'self'"
}

export function queueCsp(host: string, themeHash: string, frameOrigins: string[] = [], connectOrigins: string[] = []): string {
  const scripts = host === "'self'" ? "'self'" : `${host}${QUEUE_ASSETS}`
  return [
    "default-src 'none'",
    `script-src ${scripts} 'sha256-${themeHash}'`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    `connect-src 'self'${connectOrigins.length ? ' ' + connectOrigins.join(' ') : ''}`,
    `frame-src ${frameOrigins.length ? frameOrigins.join(' ') : "'none'"}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}

/** Источники прототипов из видимых пунктов: iframe разрешён только им, а не всему https. */
async function prototypeOrigins(products: Visibility): Promise<string[]> {
  const origins = new Set<string>()
  for (const d of (await listDocs('items', products)).docs) {
    if (!Array.isArray(d.data.prototypes)) continue
    for (const p of d.data.prototypes) {
      const href = p && typeof p === 'object' ? (p as { href?: unknown }).href : undefined
      if (typeof href !== 'string' || !/^https:\/\//.test(href)) continue
      try { origins.add(new URL(href).origin) } catch { /* некорректный адрес — не источник */ }
    }
  }
  return [...origins].slice(0, 50)
}

export async function queuePage(c: Context) {
  const actor = await resolveActor(c.req.header('authorization'), getCookie(c, SESSION_COOKIE))
  if (!actor) return c.redirect('/login?next=%2Fqueue', 302)
  if (notifyOnly(actor)) return c.text('Forbidden', 403, { 'Cache-Control': 'no-store' })
  const { html, themeHash } = queuePageBuild()
  const origins = await prototypeOrigins(actor.products).catch(() => [])
  c.header('Content-Security-Policy', queueCsp(cspHost(c), themeHash, origins))
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Frame-Options', 'DENY')
  return c.html(html)
}

export async function queueAsset(c: Context) {
  const actor = await resolveActor(c.req.header('authorization'), getCookie(c, SESSION_COOKIE))
  if (!actor || notifyOnly(actor)) return c.text('Unauthorized', 401, { 'Cache-Control': 'no-store' })
  const name = c.req.param('name') ?? ''
  let body = queuePageBuild().assets.get(name)
  if (body === undefined) {
    const { pultPageBuild } = await import('./pult')
    body = pultPageBuild().assets.get(name)
  }
  if (body === undefined) return c.text('Not Found', 404, { 'Cache-Control': 'no-store' })
  return c.body(body, 200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cache-Control': 'private, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  })
}
