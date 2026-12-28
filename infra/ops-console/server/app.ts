/**
 * HTTP-приложение консоли (Hono): одно и то же для локального сервера (server/local.ts)
 * и для Vercel Function (api/[[...route]].ts).
 */
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { secureHeaders } from 'hono/secure-headers'
import { hostAllowed, isQueueAliasHost, QUEUE_ALIAS_PATH_RE, requestHost, type AppEnv } from './http-types'
import { isBusyError, isDbUnavailableError } from './db/busy'
import { getEnv } from './env'
import { requireSession } from './auth/middleware'
import { authRoutes } from './routes/auth'
import { agentInstallRoutes, agentRoutes, cronRoutes } from './routes/agent'
import { overviewRoutes } from './routes/overview'
import { infraRoutes } from './routes/infra'
import { emergencyRoutes } from './routes/emergency'
import { vpnProfileRoutes } from './routes/vpn-profiles'
import { monitorRoutes } from './routes/monitors'
import { alertRoutes } from './routes/alerts'
import { incidentRoutes } from './routes/incidents'
import { channelRoutes } from './routes/channels'
import { adminRoutes } from './routes/admin'
import { settingsRoutes } from './routes/settings'
import { reportRoutes } from './routes/reports'
import { eventRoutes } from './routes/events'
import { releaseRoutes } from './routes/release'
import { publicRoutes } from './routes/public'
import { publicPrototype } from './routes/prototype'
import { telegramPublicRoutes, telegramRoutes } from './routes/telegram'
import { maintenanceRoutes } from './routes/maintenance'
import { MINI_APP_HTML } from './telegram/miniapp'
import { queueRoutes } from './routes/queue'
import { queueRustProxy, queueRustRoutes } from './routes/queue-rust'
import { queueAsset, queuePage } from './queue/page'
import { pultPage } from './queue/pult'
import { mirrorFailCount, mirrorIsDisabled } from './queue/oq-mirror'
import { oqStoreMode } from './queue/qstore'
import { captureException, sentryEnabled, withSpan, type SentryTarget } from './lib/sentry'
import { sentryRoutes } from './routes/sentry'

/** Имя маршрута для замеров без идентификаторов (длинные сегменты и числа — как :id/:n). */
function routeName(path: string): string {
  return path.replace(/(?<=\/)(?:[0-9a-f]{8,}|[^/]{24,})(?=\/|$)/gi, ':id').replace(/\/\d+(?=\/|$)/g, '/:n')
}

/** Ручки очереди задач идут в приёмник очереди, остальные ручки консоли — в приёмник ops-панели. */
function targetOf(path: string): SentryTarget {
  return path.startsWith('/api/oq/') || path === '/queue' || path.startsWith('/queue/') ? 'queue' : 'ops'
}

export function createApp() {
  const app = new Hono<AppEnv>()

  // Только свои имена: по IP сервера или чужому домену консоль не открывается (421).
  app.use('*', async (c, next) => {
    const { allowedHosts } = getEnv()
    if (!hostAllowed(requestHost(c), allowedHosts)) return c.text('Misdirected Request', 421)
    await next()
  })
  // Короткий адрес очереди — только очередь и вход, даже если путь прошёл nginx: Node разбирает «\» как «/» и
  // сворачивает «..», nginx — нет, и одного списка nginx для защиты мало.
  app.use('*', async (c, next) => {
    const { allowedHosts, publicUrl } = getEnv()
    if (isQueueAliasHost(requestHost(c), allowedHosts, publicUrl) && !QUEUE_ALIAS_PATH_RE.test(c.req.path)) return c.notFound()
    await next()
  })
  app.get('/api/public/prototypes/:name', publicPrototype)
  app.use('/api/*', secureHeaders({ crossOriginResourcePolicy: 'same-origin' }))
  app.use('/api/*', async (c, next) => {
    await next()
    c.header('Cache-Control', c.res.headers.get('Cache-Control') ?? 'no-store')
  })
  // Замеры Sentry: каждая ручка /api — транзакция http.server (при включённой трассировке).
  app.use('/api/*', async (c, next) => {
    if (!sentryEnabled()) return next()
    const tags: Record<string, string> = { 'http.method': c.req.method }
    try {
      await withSpan(
        { op: 'http.server', name: `${c.req.method} ${routeName(c.req.path)}`, tags, target: targetOf(c.req.path) },
        async () => {
          await next()
          tags['http.status_code'] = String(c.res.status)
        },
      )
    } catch (err) {
      tags['http.status_code'] = '500'
      throw err
    }
  })

  // Здоровье: в режимах с зеркалом видны его сбои (oq_mirror_fail был только в логах — ревью TB-28); в sqlite ответ
  // прежний, {ok: true}. Секретов здесь нет.
  app.get('/api/health', (c) => {
    const mode = oqStoreMode()
    // Провенанс образа (OPSP-35): коммит tAIBE, из которого собран образ (TAIBE_SHA из CI); в локальной сборке пусто.
    const sha = process.env.TAIBE_SHA?.trim()
    const prov = sha ? { taibeSha: sha } : {}
    if (mode === 'sqlite') return c.json({ ok: true, ...prov })
    return c.json({ ok: true, ...prov, oqStore: { mode, mirrorFail: mirrorFailCount(), mirrorDisabled: mirrorIsDisabled() } })
  })
  // Mini App ввода пароля бота — своя лёгкая страница, не SPA (см. server/telegram/miniapp.ts).
  app.get('/tg/password', (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    return c.html(MINI_APP_HTML)
  })
  app.route('/api/auth', authRoutes)
  app.route('/api/agent', agentRoutes)
  app.route('/agent', agentInstallRoutes)
  app.route('/api/cron', cronRoutes)
  app.route('/api/public', publicRoutes)
  // Вебхук Telegram и ввод пароля из Mini App — до api: requireSession их бы закрыл (401 → ретраи).
  app.route('/api/telegram', telegramPublicRoutes)
  // Очередь задач — до api: туда ходят и агенты/бот по токену, без сессии консоли.
  app.use('/api/oq/v1/*', queueRustProxy)
  app.route('/api/oq/v1', queueRustRoutes)
  app.route('/api/oq/v1', queueRoutes)
  app.get('/queue', pultPage)
  app.get('/queue/classic', queuePage)
  app.get('/queue/pult', (c) => c.redirect('/queue', 301))
  app.get('/queue/assets/:name', queueAsset)

  const api = new Hono<AppEnv>()
  api.use('*', requireSession)
  api.route('/overview', overviewRoutes)
  api.route('/infra', vpnProfileRoutes)
  api.route('/infra', infraRoutes)
  api.route('/emergency', emergencyRoutes)
  api.route('/monitors', monitorRoutes)
  api.route('/alerts', alertRoutes)
  api.route('/incidents', incidentRoutes)
  api.route('/channels', channelRoutes)
  api.route('/admin', adminRoutes)
  api.route('/settings', settingsRoutes)
  api.route('/sentry', sentryRoutes)
  api.route('/reports', reportRoutes)
  api.route('/events', eventRoutes)
  api.route('/release', releaseRoutes)
  api.route('/telegram', telegramRoutes)
  api.route('/maintenance', maintenanceRoutes)
  app.route('/api', api)

  // code: неизвестный путь — общий сбой клиента очереди, а не отказ по одному документу (TB-335).
  app.notFound((c) => c.json({ error: 'Не найдено', code: 'not_found' }, 404))
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status)
    if (isBusyError(err)) {
      console.error('[ops] db busy', c.req.method, c.req.path, err)
      return c.json({ error: 'База консоли занята — запрос не выполнен, повторите позже' }, 503, { 'Retry-After': '60' })
    }
    if (isDbUnavailableError(err)) {
      console.error('[ops] db unavailable', c.req.method, c.req.path, err)
      return c.json({ error: 'Хранилище очереди временно недоступно — повторите позже' }, 503, { 'Retry-After': '5' })
    }
    console.error('[ops] unhandled', c.req.method, c.req.path, err)
    captureException(err, {
      tags: { 'http.method': c.req.method, 'http.route': routeName(c.req.path) },
      target: targetOf(c.req.path),
    })
    return c.json({ error: 'Внутренняя ошибка консоли' }, 500)
  })
  return app
}
