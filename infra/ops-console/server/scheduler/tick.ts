/**
 * Один «тик» фоновой работы. Вызывается: локально — таймером процесса (server/local.ts);
 * на Vercel — /api/cron/tick (Vercel Cron, cron-job.org, GitHub Actions) и попутно из отчёта
 * агента. Периодичность задач держится отметками в БД, а не памятью процесса — serverless
 * не помнит прошлый вызов.
 */
import { and, lt, sql } from 'drizzle-orm'
import { z } from 'zod'
import { isBusyError } from '../db/busy'
import { getDb } from '../db/client'
import { activity, alerts, checkResults, checkRollups, deliveries, reports } from '../db/schema'
import { expireStaleCommands } from '../containers/commands'
import { runDueChecks } from '../monitors/checks'
import { checkTlsCertificates } from '../monitors/tls'
import { syncGithubDeploysOnce } from '../deploys/sync-once'
import { autoAssignRelease } from '../release/auto'
import { pruneDeployProgress } from '../deploys/progress'
import { evaluateDeploySlow } from '../deploys/alerts'
import { evaluateAgentSilence } from '../agents/silence'
import { pruneVpn } from '../agents/vpn'
import { pruneMetricSamples } from '../agents/metric-retention'
import { pruneAuthTables } from '../auth/session'
import { ensureBuiltinRules } from '../alerts/builtin'
import { pruneBusyEpisodes } from '../alerts/container-busy'
import { generateAndSend, redeliverReports, scheduledReportSince, sendDailyDigest } from '../reports/deliver'
import {
  getGeneralSettings,
  getReportSettings,
  getSentrySettings,
  readMarker,
  readReportPeriod,
  readSetting,
  writeMarker,
  writeReportPeriod,
  writeSetting,
} from '../settings/store'
import { releaseLease, tryAcquireLease } from './lease'
import { notifyStableFlaps } from '../alerts/store'
import { httpRequest } from '../lib/http'
import { getEgressAllowlist } from '../settings/store'
import { pruneTelegramTables, sweepSsoSubscriptions, telegramTick } from '../telegram/bot'
import { getEnv } from '../env'
import { signalRustFilesSweep, sweepFiles, sweepTmp } from '../queue/files/sweep'
import { rustFullProxyEnabled } from '../queue/rust-proxy'
import { hasMirror } from '../queue/qstore'
import { kickMirror, reconcileQueue } from '../queue/oq-mirror'
import { captureException } from '../lib/sentry'
import { dispatchSentrySession, fetchSentryIssues } from '../lib/sentry-api'
import { sentryApiToken } from '../sentry'

const sentrySeenSchema = z.object({ ids: z.array(z.string()).default([]) })

/**
 * Новая проблема из Sentry → одна новая сессия Capy (вебхук автоматии) за тик — «по очереди».
 * Уже виденные issue запоминаются; если новых больше — следующие разберутся на следующих тиках.
 */
async function syncSentryIssues(): Promise<string> {
  const token = await sentryApiToken()
  if (!token) return 'skipped: нет токена Sentry API'
  const settings = await getSentrySettings()
  const issues = await fetchSentryIssues(token, settings.org, settings.projects)
  const seen = new Set((await readSetting('sentry-seen', sentrySeenSchema)).ids)
  const fresh = issues.filter((i) => !seen.has(i.id))
  const issue = fresh[0]
  if (!issue) return 'ok'
  if (!settings.sessionWebhookUrl) return `новых issue: ${fresh.length}, вебхук сессий не задан`
  const sent = await dispatchSentrySession(settings.sessionWebhookUrl, issue)
  if (!sent) return `вебхук сессий ответил ошибкой (${issue.shortId})`
  await writeSetting('sentry-seen', { ids: [issue.id, ...seen].slice(0, 500) })
  return `сессия: ${issue.shortId}${fresh.length > 1 ? `, ещё ${fresh.length - 1}` : ''}`
}

/**
 * «Пульс» наружу (healthchecks.io и т. п.): консоль сама не может сообщить о своей смерти или
 * о падении сервера, на котором живёт. Внешний сервис ждёт пинг раз в минуту и бьёт тревогу,
 * если пингов нет.
 */
async function pingHeartbeat(): Promise<void> {
  const { heartbeatUrl } = await getGeneralSettings()
  if (!heartbeatUrl) return
  const res = await httpRequest(heartbeatUrl, { timeoutMs: 10_000, allowPrivateHosts: await getEgressAllowlist(), maxBytes: 4096 })
  if (res.status >= 400) throw new Error(`heartbeat: HTTP ${res.status}`)
}

const DAY = 86_400_000
const TICK_LEASE_MS = 55_000
/** При OQ_RUST_PROXY=full каталог вложений и tmp убирает queue-rust (files::sweep_loop) — правила одни, у Node своих нет. */
const OQ_FILES_SWEEP_IN_RUST = 'skipped: уборку вложений ведёт queue-rust (OQ_RUST_PROXY=full)'
/** Без внутреннего секрета итог уборки queue-rust не прочитан — не ошибка на каждом тике, а пропуск. */
const OQ_FILES_SIGNAL_NO_TOKEN = 'skipped: нет QUEUE_RUST_INTERNAL_TOKEN — итог уборки queue-rust не прочитан'

export interface TickSummary {
  ran: boolean
  checks: number
  tasks: Record<string, 'ok' | 'skipped' | string>
}

/**
 * Отметка и задача: отказ БД (в т. ч. SQLITE_BUSY от ночного бэкапа) не роняет весь тик, а остаётся статусом
 * задачи. Отметка не записана — задача повторится на следующем тике.
 */
export async function every(key: string, intervalMs: number, now: number, fn: () => Promise<unknown>): Promise<'ok' | 'skipped' | 'busy' | string> {
  try {
    if (now - (await readMarker(key)) < intervalMs) return 'skipped'
    await writeMarker(key, now)
  } catch (err) {
    if (isBusyError(err)) {
      console.warn(`[ops] task ${key}: база занята, повторим позже`)
      return 'busy'
    }
    const message = err instanceof Error ? err.message : String(err)
    console.warn(`[ops] task ${key} failed:`, message)
    return `error: ${message.slice(0, 200)}`
  }
  try {
    await fn()
    return 'ok'
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn(`[ops] task ${key} failed:`, message)
    return `error: ${message.slice(0, 200)}`
  }
}

export function reportPeriodKey(period: 'daily' | 'weekly', now: Date): string {
  const day = now.toISOString().slice(0, 10)
  if (period === 'daily') return `daily:${day}`
  // ISO-неделя: четверг этой недели определяет год и номер.
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const dow = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dow)
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1)
  const week = Math.ceil(((d.getTime() - yearStart) / DAY + 1) / 7)
  return `weekly:${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

async function maybeSendScheduledReport(now: Date): Promise<'ok' | 'skipped' | string> {
  const cfg = await getReportSettings()
  if (!cfg.enabled || now.getUTCHours() < cfg.hourUtc) return 'skipped'
  if (cfg.period === 'weekly' && now.getUTCDay() !== 1) return 'skipped'
  const key = reportPeriodKey(cfg.period, now)
  // Ключ периода — в своей записи: форма владельца сохраняет «reports» целиком и не должна его затирать.
  if (((await readReportPeriod()) || cfg.lastPeriodKey) === key) return 'skipped'
  // Отметка — после того, как отчёт сохранён: перезапуск посреди сборки не теряет период. Перезапуск между
  // записью отчёта и отметкой ловит таблица отчётов, и период не собирается дважды. Окно периода начинается
  // сегодня в 00:00 UTC: недельный отчёт собирается только по понедельникам. Недоставленный повторяет
  // redeliverReports.
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  if (!(await scheduledReportSince(cfg.period, periodStart))) {
    const res = await generateAndSend(cfg.period, 'scheduler')
    await writeReportPeriod(key)
    return res.status === 'failed' ? `error: ${res.error}` : 'ok'
  }
  await writeReportPeriod(key)
  return 'skipped'
}

async function cleanup(): Promise<void> {
  const db = getDb()
  const g = await getGeneralSettings()
  const now = Date.now()
  await db.delete(checkResults).where(lt(checkResults.createdAt, new Date(now - g.checkRetentionDays * DAY)))
  await db.delete(checkRollups).where(lt(checkRollups.bucketStart, now - g.rollupRetentionDays * DAY))
  // Последний замер счётчика перезапусков каждого существующего контейнера остаётся, сколько бы ему ни было.
  await pruneMetricSamples(db, new Date(now - g.metricRetentionDays * DAY))
  // Доставки горящего алерта не удаляем: по ним находится карточка Telegram (ответы в ветку,
  // переписывание итога). Срок хранения можно опустить до 7 дней, а алерт горит дольше.
  await db
    .delete(deliveries)
    .where(
      and(
        lt(deliveries.createdAt, new Date(now - g.deliveryRetentionDays * DAY)),
        sql`not exists (select 1 from ${alerts} where ${alerts.id} = ${deliveries.alertId} and ${alerts.status} = 'firing')`,
      ),
    )
  await db.delete(activity).where(lt(activity.createdAt, new Date(now - g.activityRetentionDays * DAY)))
  // Отчёты по умолчанию собираются каждый день — история полгода, дальше не нужна ни совету, ни людям.
  await db.delete(reports).where(lt(reports.createdAt, new Date(now - 180 * DAY)))
  await pruneVpn(now)
  await pruneDeployProgress(now)
  await pruneBusyEpisodes(now)
  await pruneAuthTables()
  await pruneTelegramTables()
}

/**
 * `light` — попутный тик из отчёта агента (serverless): только проверки доступности, «агент молчит»
 * и срок жизни команд. Остальное (GitHub, TLS, ретенция, дайджест, отчёт) — в полном тике от cron:
 * отчёт агента не должен ждать медленных внешних API и упираться в таймаут функции.
 */
export async function runTick(opts: { light?: boolean } = {}): Promise<TickSummary> {
  if (!(await tryAcquireLease('tick', TICK_LEASE_MS))) return { ran: false, checks: 0, tasks: {} }
  const started = Date.now()
  const now = started
  const tasks: TickSummary['tasks'] = {}
  let checks = 0
  try {
    await ensureBuiltinRules()
    try {
      checks = await runDueChecks(now)
      tasks.checks = 'ok'
    } catch (err) {
      tasks.checks = `error: ${err instanceof Error ? err.message : String(err)}`
    }
    tasks.agents = await evaluateAgentSilence().then(
      () => 'ok',
      (err: unknown) => `error: ${err instanceof Error ? err.message : String(err)}`,
    )
    tasks.deploySlow = await evaluateDeploySlow(now).then(
      () => 'ok',
      (err: unknown) => `error: ${err instanceof Error ? err.message : String(err)}`,
    )
    await expireStaleCommands(undefined, now)
    tasks.flaps = await notifyStableFlaps().then(
      () => 'ok',
      (err: unknown) => `error: ${err instanceof Error ? err.message : String(err)}`,
    )
    tasks.heartbeat = await every('heartbeat', 55_000, now, pingHeartbeat)
    if (!opts.light) {
      tasks.github = await every('github', 120_000, now, async () => {
        const r = await syncGithubDeploysOnce()
        // Автоназначение — только по свежему успешному опросу: устаревшая таблица может не знать о ручном откате.
        if (r === 'ok') await autoAssignRelease(now)
      })
      tasks.tls = await every('tls', 6 * 3_600_000, now, checkTlsCertificates)
      tasks.cleanup = await every('cleanup', DAY, now, cleanup)
      tasks.oqFiles = rustFullProxyEnabled() ? OQ_FILES_SWEEP_IN_RUST : await every('oq-files', DAY, now, () => sweepFiles(now))
      tasks.oqFilesTmp = rustFullProxyEnabled() ? OQ_FILES_SWEEP_IN_RUST : await every('oq-files-tmp', 3_600_000, now, () => sweepTmp(now))
      if (hasMirror()) {
        // Зеркало очереди (TB-28, §5.3–5.4): догон по журналу событий, сверка окна раз в 15 мин, полная — раз в сутки.
        tasks.oqMirror = await every('oq-mirror', 5_000, now, () => kickMirror())
        tasks.oqReconcile = await every('oq-reconcile', 15 * 60_000, now, () => reconcileQueue('window'))
        tasks.oqReconcileFull = await every('oq-reconcile-full', DAY, now, () => reconcileQueue('full'))
      }
      tasks.oqFilesSignal = !rustFullProxyEnabled()
        ? 'skipped'
        : !getEnv().queueRustInternalToken
          ? OQ_FILES_SIGNAL_NO_TOKEN
          : await every('oq-files-signal', 3_600_000, now, () => signalRustFilesSweep(now))
      tasks.telegram = await every('telegram', 5 * 60_000, now, telegramTick)
      tasks.telegramSso = await every('telegram-sso', 15 * 60_000, now, sweepSsoSubscriptions)
      const hourOk = new Date(now).getUTCHours() >= (await getReportSettings()).hourUtc
      tasks.digest = hourOk ? await every('digest', DAY - 30 * 60_000, now, sendDailyDigest) : 'skipped'
      tasks.report = await maybeSendScheduledReport(new Date(now)).catch(
        (err: unknown) => `error: ${err instanceof Error ? err.message : String(err)}`,
      )
      tasks.redeliver = await every('report-redeliver', 5 * 60_000, now, () => redeliverReports(now))
      tasks.sentry = await every('sentry', 2 * 60_000, now, syncSentryIssues)
    }
    await writeMarker('tick', now)
  } catch (err) {
    if (isBusyError(err)) {
      console.warn('[ops] tick отложен: база консоли занята')
    } else {
      captureException(err, { tags: { where: 'scheduler.tick' }, target: 'ops' })
    }
    throw err
  } finally {
    await releaseLease('tick')
  }
  return { ran: true, checks, tasks }
}
