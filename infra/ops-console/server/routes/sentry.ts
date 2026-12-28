/** Sentry для ops-панели: незакрытые issue из Sentry API и ручной запуск сессии по проблеме. */
import { Hono } from 'hono'
import { z } from 'zod'
import { requireRole } from '../auth/middleware'
import { apiError, type AppEnv } from '../http-types'
import { parseBody } from '../lib/validate'
import { dispatchSentrySession, fetchSentryIssues, type SentryIssue } from '../lib/sentry-api'
import { getSentrySettings } from '../settings/store'
import { sentryApiToken } from '../sentry'

const issueBodySchema = z.object({
  id: z.string().min(1).max(100),
  shortId: z.string().min(1).max(100),
  project: z.string().min(1).max(100),
  title: z.string().max(500),
  culprit: z.string().max(500).nullable().default(null),
  level: z.string().max(30).default('error'),
  status: z.string().max(30).default('unresolved'),
  count: z.number().int().min(0).default(0),
  userCount: z.number().int().min(0).default(0),
  firstSeen: z.string().nullable().default(null),
  lastSeen: z.string().nullable().default(null),
  permalink: z.string().max(500).default(''),
})

export const sentryRoutes = new Hono<AppEnv>()
  .get('/issues', async (c) => {
    const settings = await getSentrySettings()
    const token = await sentryApiToken()
    if (!token) return c.json({ configured: false, org: settings.org, projects: settings.projects, issues: [] })
    try {
      const issues = await fetchSentryIssues(token, settings.org, settings.projects)
      return c.json({ configured: true, org: settings.org, projects: settings.projects, issues })
    } catch (err) {
      throw apiError(503, err instanceof Error ? err.message : 'Sentry недоступен')
    }
  })
  .post('/issues/session', requireRole('operator'), async (c) => {
    const issue = await parseBody(c, issueBodySchema)
    const settings = await getSentrySettings()
    if (!settings.sessionWebhookUrl) throw apiError(400, 'Не задан вебхук сессий Sentry (Настройки → Интеграции → Sentry)')
    let ok = false
    try {
      ok = await dispatchSentrySession(settings.sessionWebhookUrl, issue as SentryIssue)
    } catch (err) {
      throw apiError(503, err instanceof Error ? err.message : 'Вебхук сессий недоступен')
    }
    if (!ok) throw apiError(503, 'Вебхук сессий ответил ошибкой')
    return c.json({ ok: true })
  })
