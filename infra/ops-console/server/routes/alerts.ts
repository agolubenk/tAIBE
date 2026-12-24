/** Алерты (подтверждение, тишина, ручное закрытие) и правила. */
import { Hono } from 'hono'
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, or, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client'
import { ALERT_RULE_KINDS, alertNotes, alertRules, alerts, deliveries } from '../db/schema'
import { apiError, type AppEnv } from '../http-types'
import { requireRole } from '../auth/middleware'
import { parseBody, parseId, parseQuery, patchOf } from '../lib/validate'
import { logActivity } from '../activity'
import { resolveAlert } from '../alerts/store'
import { ackAlert, addAlertNote, refreshCardsAfterAction, silenceAlert } from '../alerts/actions'
import { serializeAlert } from './serialize'
import { pageFields, pagingQuery } from '../lib/paging'
import { clampPage } from '../../shared/paging'

const listQuery = pagingQuery.extend({
  status: z.enum(['firing', 'resolved', 'all']).default('firing'),
  days: z.coerce.number().int().min(1).max(90).default(7),
  /** Только алерты хоста (страница хоста, вкладка «Алерты»). */
  agent: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/)
    .optional(),
  /** Фильтры страницы алертов (OPS-32): раньше считались в браузере по первым 100 строкам. */
  severity: z.enum(['critical', 'warning']).optional(),
  /** 'me' — мои, 'none' — не назначено, иначе email ответственного. */
  owner: z.string().trim().min(1).max(190).optional(),
  /** Алерт из ссылки (`/alerts?focus=`): ответ — страница, на которой он есть. */
  focus: z.coerce.number().int().positive().optional(),
})

const LEGACY_LIMIT = 100

const ruleSchema = z.object({
  name: z.string().trim().min(1).max(190),
  kind: z.enum(ALERT_RULE_KINDS),
  agentId: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/)
    .nullable()
    .default(null),
  metric: z
    .string()
    // Запятая — список сервисов «занят ≠ завис» у правила «Контейнер unhealthy» (diarization,whisper).
    .regex(/^[A-Za-z0-9_.:,-]{1,64}$/, 'метрика: латиница, цифры, _ . : , -')
    .nullable()
    .default(null),
  op: z.enum(['gt', 'lt']).default('gt'),
  threshold: z.number().finite().default(0),
  forSamples: z.number().int().min(1).max(60).default(1),
  severity: z.enum(['warning', 'critical']).default('warning'),
  repeatMin: z.number().int().min(0).max(10_080).default(240),
  enabled: z.boolean().default(true),
})

/**
 * Список через запятую — только у «Контейнер unhealthy» (пакетные сервисы «занят ≠ завис»). У правила по метрике
 * запятая — опечатка: такое правило молча не совпало бы ни с одной метрикой.
 */
function assertMetricList(kind: string, metric: string | null | undefined): void {
  if (metric?.includes(',') && kind !== 'container_unhealthy') {
    throw apiError(400, 'Запятая в поле «метрика» — только у правила «Контейнер unhealthy» (список сервисов)')
  }
}

/** Окно списка — состояние, дни, хост; без фильтров страницы (важность, ответственный). По нему же — ответственные. */
function alertsWindow(q: { status: 'firing' | 'resolved' | 'all'; days: number; agent?: string }): SQL | undefined {
  const since = new Date(Date.now() - q.days * 86_400_000)
  const byStatus =
    q.status === 'firing'
      ? eq(alerts.status, 'firing')
      : q.status === 'resolved'
        ? and(eq(alerts.status, 'resolved'), gte(alerts.startedAt, since))
        : gte(alerts.startedAt, since)
  return q.agent ? and(byStatus, eq(alerts.route, `/infrastructure/${q.agent}`)) : byStatus
}

export const alertRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const { status, days, agent, severity, owner, focus, ...paging } = parseQuery(c, listQuery)
    const base = alertsWindow({ status, days, agent })
    const byOwner =
      owner === undefined
        ? undefined
        : owner === 'none'
          ? isNull(alerts.acknowledgedBy)
          : eq(alerts.acknowledgedBy, owner === 'me' ? c.get('user').email : owner)
    const where = and(base, severity ? eq(alerts.severity, severity) : undefined, byOwner)
    const db = getDb()
    const size = paging.pageSize
    let page = paging.page
    if (size && focus) {
      const f = await db.query.alerts.findFirst({ where: and(where, eq(alerts.id, focus)), columns: { id: true, startedAt: true } })
      if (f) {
        // Порядок списка — startedAt ↓, id ↓: перед алертом стоят те, что начались позже, и равные с большим id.
        const newer: SQL | undefined = or(gt(alerts.startedAt, f.startedAt), and(eq(alerts.startedAt, f.startedAt), gt(alerts.id, f.id)))
        const [before] = await db.select({ n: count() }).from(alerts).where(and(where, newer))
        page = Math.floor((before?.n ?? 0) / size) + 1
      }
    }
    // Страница — в пределах списка: ?page=100000 не уводит OFFSET за конец (линза ресурсов #952).
    const total = size ? ((await db.select({ n: count() }).from(alerts).where(where))[0]?.n ?? 0) : null
    if (size && total !== null) page = clampPage(page, total, size)
    const rows = await db.query.alerts.findMany({
      where,
      orderBy: [desc(alerts.startedAt), desc(alerts.id)],
      limit: size ?? LEGACY_LIMIT,
      offset: size ? (page - 1) * size : 0,
    })
    const notes = rows.length
      ? await getDb()
          .select({ id: alertNotes.alertId, n: count() })
          .from(alertNotes)
          .where(inArray(alertNotes.alertId, rows.map((r) => r.id)))
          .groupBy(alertNotes.alertId)
      : []
    const noteCount = new Map(notes.map((r) => [r.id, r.n]))
    return c.json({
      alerts: rows.map((a) => ({ ...serializeAlert(a), notes: noteCount.get(a.id) ?? 0 })),
      ...pageFields({ ...paging, page }, total ?? rows.length),
    })
  })
  /**
   * Ответственные для фильтра — по всему окну, а не по открытой странице. Отдельный запрос: страница алертов берёт его
   * раз в 5 минут и после «Взять в работу», а не с каждым опросом списка (линза ресурсов #952).
   */
  .get('/owners', async (c) => {
    const { status, days, agent } = parseQuery(c, listQuery)
    const rows = await getDb()
      .selectDistinct({ email: alerts.acknowledgedBy })
      .from(alerts)
      .where(and(alertsWindow({ status, days, agent }), isNotNull(alerts.acknowledgedBy)))
      .limit(50)
    return c.json({ owners: rows.flatMap((r) => (r.email ? [r.email] : [])).sort() })
  })
  .get('/deliveries', async (c) => {
    const rows = await getDb().query.deliveries.findMany({ orderBy: desc(deliveries.createdAt), limit: 100 })
    return c.json({ deliveries: rows.map((d) => ({ ...d, createdAt: d.createdAt.getTime() })) })
  })
  .post('/:id/ack', requireRole('operator'), async (c) => {
    const done = await ackAlert(parseId(c.req.param('id')), c.get('user').email)
    if (!done) throw apiError(404, 'Активный алерт не найден')
    if (!done.already) await refreshCardsAfterAction(done.row)
    return c.json({ alert: serializeAlert(done.row) })
  })
  /** Заметки дежурных к алерту: «что уже проверили». */
  .get('/:id/notes', async (c) => {
    const id = parseId(c.req.param('id'))
    const rows = await getDb().query.alertNotes.findMany({ where: eq(alertNotes.alertId, id), orderBy: asc(alertNotes.createdAt), limit: 100 })
    return c.json({ notes: rows.map((n) => ({ ...n, createdAt: n.createdAt.getTime() })) })
  })
  .post('/:id/notes', requireRole('operator'), async (c) => {
    const id = parseId(c.req.param('id'))
    const { message } = await parseBody(c, z.object({ message: z.string().trim().min(1).max(2000) }))
    const user = c.get('user')
    const alert = await getDb().query.alerts.findFirst({ where: eq(alerts.id, id) })
    if (!alert) throw apiError(404, 'Алерт не найден')
    await addAlertNote(alert, message, user.email)
    return c.json({ ok: true }, 201)
  })
  .post('/:id/silence', requireRole('operator'), async (c) => {
    const id = parseId(c.req.param('id'))
    const { minutes, reason } = await parseBody(
      c,
      z.object({ minutes: z.number().int().min(0).max(10_080), reason: z.string().trim().max(500).default('') }),
    )
    const done = await silenceAlert(id, minutes, c.get('user').email)
    if (done && reason) await addAlertNote(done.row, `Тишина ${minutes} мин: ${reason}`, c.get('user').email)
    if (!done) throw apiError(404, 'Активный алерт не найден')
    await refreshCardsAfterAction(done.row)
    return c.json({ alert: serializeAlert(done.row) })
  })
  .post('/:id/resolve', requireRole('operator'), async (c) => {
    const id = parseId(c.req.param('id'))
    const user = c.get('user')
    const row = await getDb().query.alerts.findFirst({ where: and(eq(alerts.id, id), eq(alerts.status, 'firing')) })
    if (!row) throw apiError(404, 'Активный алерт не найден')
    // Если условие всё ещё выполняется, следующий отчёт/проверка поднимет алерт снова — это честно.
    await resolveAlert(row, `закрыт вручную (${user.email})`, user.email)
    return c.json({ ok: true })
  })
  .get('/rules', async (c) => {
    const rows = await getDb().query.alertRules.findMany({ orderBy: [alertRules.kind, alertRules.id], limit: 200 })
    return c.json({ rules: rows.map((r) => ({ ...r, createdAt: r.createdAt.getTime() })) })
  })
  .post('/rules', requireRole('operator'), async (c) => {
    const body = await parseBody(c, ruleSchema)
    if (body.kind === 'host_metric' && !body.metric) throw apiError(400, 'Для правила по метрике укажите метрику')
    assertMetricList(body.kind, body.metric)
    const [row] = await getDb()
      .insert(alertRules)
      .values({ ...body, builtin: false, createdAt: new Date() })
      .returning()
    await logActivity('config', `Правило алерта «${body.name}» создано`, c.get('user').email, '/alerts?tab=rules')
    return c.json({ rule: row }, 201)
  })
  .patch('/rules/:id', requireRole('operator'), async (c) => {
    const id = parseId(c.req.param('id'))
    const body = await parseBody(c, patchOf(ruleSchema.omit({ kind: true })))
    if (body.metric?.includes(',')) {
      const current = await getDb().query.alertRules.findFirst({ where: eq(alertRules.id, id), columns: { kind: true } })
      if (current) assertMetricList(current.kind, body.metric)
    }
    const [row] = await getDb().update(alertRules).set(body).where(eq(alertRules.id, id)).returning()
    if (!row) throw apiError(404, 'Правило не найдено')
    await logActivity(
      'config',
      `Правило «${row.name}» изменено${body.enabled === false ? ' (выключено)' : ''}`,
      c.get('user').email,
      '/alerts?tab=rules',
    )
    if (body.enabled === false) {
      // Выключенное правило не должно оставлять «вечно горящие» алерты.
      const open = await getDb().query.alerts.findMany({ where: and(eq(alerts.ruleId, id), eq(alerts.status, 'firing')), limit: 100 })
      for (const a of open) await resolveAlert(a, 'правило выключено', c.get('user').email)
    }
    return c.json({ rule: row })
  })
  .delete('/rules/:id', requireRole('operator'), async (c) => {
    const id = parseId(c.req.param('id'))
    const db = getDb()
    const rule = await db.query.alertRules.findFirst({ where: eq(alertRules.id, id) })
    if (!rule) throw apiError(404, 'Правило не найдено')
    if (rule.builtin) throw apiError(409, 'Встроенное правило нельзя удалить — выключите его')
    const open = await db.query.alerts.findMany({ where: and(eq(alerts.ruleId, id), inArray(alerts.status, ['firing'])), limit: 100 })
    for (const a of open) await resolveAlert(a, 'правило удалено', c.get('user').email)
    await db.delete(alertRules).where(eq(alertRules.id, id))
    await logActivity('config', `Правило «${rule.name}» удалено`, c.get('user').email, '/alerts?tab=rules')
    return c.json({ ok: true })
  })
