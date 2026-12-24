/**
 * «Связанные факты» инцидента — наблюдения, а не выводы: что менялось рядом по времени. Идущий деплой
 * (статус, шаг, сколько идёт) — первым, затем завершившиеся за час до начала (и в первые 15 мин), ручные
 * перезапуски в окне инцидента, сбои доставки уведомлений по его алертам. Тот же расчёт — для колонки
 * «Связь» в деплоях.
 */
import { and, desc, eq, gte, inArray, isNull, lte } from 'drizzle-orm'
import { getDb } from '../db/client'
import { commands, deliveries, deployProgress, deploys, incidents } from '../db/schema'
import { humanDuration } from '../lib/time'
import { parseSummary, STALE_AFTER_MS } from '../deploys/card'
import { DEPLOY_PHASE_LABEL } from '../../shared/deploy-events-contract'

const MIN = 60_000
/** Деплой «рядом» с инцидентом: закончился не раньше чем за час до начала и не позже 15 мин после. */
export const DEPLOY_BEFORE_MS = 60 * MIN
export const DEPLOY_AFTER_MS = 15 * MIN
/** Идущий деплой не старше — иначе это зависший запуск, а не идущий рядом с инцидентом. */
export const DEPLOY_RUNNING_BEFORE_MS = 3 * 60 * MIN
/** Статусы GitHub Actions до завершения запуска. */
const RUNNING_STATUS = ['in_progress', 'queued'] as const

export interface IncidentFact {
  kind: 'deploy' | 'restart' | 'delivery'
  text: string
  /** Минуты от начала инцидента (отрицательные — до). */
  offsetMin: number
  tone: 'neutral' | 'bad'
  url?: string
}

export async function incidentFacts(inc: { startedAt: Date; resolvedAt: Date | null }, alertIds: number[]): Promise<IncidentFact[]> {
  const db = getDb()
  const start = inc.startedAt.getTime()
  const end = inc.resolvedAt?.getTime() ?? Date.now()
  const [deployRows, runningRows, progressRows, restartRows, failed] = await Promise.all([
    db.query.deploys.findMany({
      where: and(gte(deploys.finishedAt, new Date(start - DEPLOY_BEFORE_MS)), lte(deploys.finishedAt, new Date(start + DEPLOY_AFTER_MS))),
      orderBy: desc(deploys.finishedAt),
      limit: 5,
    }),
    db.query.deploys.findMany({
      where: and(
        isNull(deploys.finishedAt),
        inArray(deploys.status, RUNNING_STATUS),
        gte(deploys.startedAt, new Date(start - DEPLOY_RUNNING_BEFORE_MS)),
        lte(deploys.startedAt, new Date(end)),
      ),
      orderBy: desc(deploys.startedAt),
      limit: 3,
    }),
    db.query.deployProgress.findMany({
      where: and(eq(deployProgress.status, 'running'), isNull(deployProgress.finishedAt)),
      orderBy: desc(deployProgress.startedAt),
      limit: 5,
    }),
    db.query.commands.findMany({
      where: and(gte(commands.requestedAt, new Date(start - 30 * MIN)), lte(commands.requestedAt, new Date(end))),
      orderBy: desc(commands.requestedAt),
      limit: 10,
    }),
    alertIds.length
      ? db.query.deliveries.findMany({
          where: and(inArray(deliveries.alertId, alertIds), eq(deliveries.ok, false)),
          orderBy: desc(deliveries.createdAt),
          limit: 5,
        })
      : Promise.resolve([]),
  ])
  const off = (d: Date | null) => Math.round(((d?.getTime() ?? start) - start) / MIN)
  const rel = (m: number) => (m < 0 ? `за ${-m} мин до начала` : m === 0 ? 'в момент начала' : `через ${m} мин после начала`)
  const facts: IncidentFact[] = []
  // Идущий деплой — первым: что он делает и сколько уже тянется, виднее всего при разборе инцидента.
  const running: IncidentFact[] = []
  const stepOf = (headSha: string) => {
    const p = headSha.length >= 7 ? progressRows.find((r) => r.sha.startsWith(headSha)) : undefined
    if (!p || end - p.lastEventAt.getTime() > STALE_AFTER_MS) return null
    const phase = parseSummary(p.summaryJson).phases.find((x) => x.status === 'running')
    return phase ? (DEPLOY_PHASE_LABEL[phase.key] ?? phase.key) : null
  }
  for (const d of runningRows) {
    const name = d.title || d.workflow
    const took = humanDuration(Math.max(0, end - (d.startedAt?.getTime() ?? start)))
    const step = d.status === 'in_progress' ? stepOf(d.headSha) : null
    running.push({
      kind: 'deploy',
      text:
        d.status === 'queued'
          ? `Деплой «${name}» в очереди ${took}`
          : `Деплой «${name}» идёт ${took}${step ? ` — шаг: ${step}` : ''}`,
      offsetMin: off(d.startedAt),
      tone: 'neutral',
      url: d.url || undefined,
    })
  }
  for (const d of deployRows) {
    const m = off(d.finishedAt)
    const ok = d.conclusion === 'success'
    facts.push({
      kind: 'deploy',
      text: `Деплой «${d.title || d.workflow}» ${ok ? 'завершился' : `завершился с ошибкой (${d.conclusion ?? 'неизвестно'})`} ${rel(m)}`,
      offsetMin: m,
      tone: ok ? 'neutral' : 'bad',
      url: d.url || undefined,
    })
  }
  for (const c of restartRows) {
    const m = off(c.requestedAt)
    facts.push({ kind: 'restart', text: `Перезапуск ${c.target} (${c.requestedBy}) ${rel(m)} → ${c.status}`, offsetMin: m, tone: c.status === 'failed' ? 'bad' : 'neutral' })
  }
  for (const f of failed) {
    const m = off(f.createdAt)
    facts.push({ kind: 'delivery', text: `Уведомление не доставлено: ${f.target} — ${f.error ?? 'ошибка'}`, offsetMin: m, tone: 'bad' })
  }
  const byTime = (a: IncidentFact, b: IncidentFact) => a.offsetMin - b.offsetMin
  return [...running.sort(byTime), ...facts.sort(byTime)]
}

/** Для деплоев: инцидент, начавшийся в течение часа после деплоя, — «INC-024 · +4 мин». */
export async function incidentsAfterDeploys(
  rows: Array<{ id: number; finishedAt: Date | null }>,
): Promise<Map<number, { incidentId: number; afterMin: number }>> {
  const done = rows.filter((r) => r.finishedAt)
  if (!done.length) return new Map()
  const times = done.map((r) => r.finishedAt!.getTime())
  // Окно растёт со страницей деплоев (до 500 строк): иначе у старых строк большой страницы пропала бы связь.
  const limit = Math.min(1000, Math.max(100, done.length * 2))
  const incs = await getDb().query.incidents.findMany({
    where: and(gte(incidents.startedAt, new Date(Math.min(...times) - DEPLOY_AFTER_MS)), lte(incidents.startedAt, new Date(Math.max(...times) + DEPLOY_BEFORE_MS))),
    orderBy: desc(incidents.startedAt),
    limit,
    columns: { id: true, startedAt: true },
  })
  // Усечение — новые инциденты окна в лимите, у самых старых деплоев страницы связь может пропасть: видно в журнале.
  if (incs.length === limit) console.warn(`[ops] incidentsAfterDeploys: ${limit} incidents in the window of ${done.length} deploys — truncated`)
  // Самый ранний инцидент окна деплоя — бинарным поиском по отсортированным: O((деплои + инциденты) · log), а не
  // деплои × инциденты на каждый опрос страницы в 500 строк (линза ресурсов #952).
  const starts = incs.map((i) => ({ id: i.id, at: i.startedAt.getTime() })).sort((a, b) => a.at - b.at || a.id - b.id)
  const out = new Map<number, { incidentId: number; afterMin: number }>()
  for (const d of done) {
    const t = d.finishedAt!.getTime()
    let lo = 0
    let hi = starts.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (starts[mid]!.at < t - DEPLOY_AFTER_MS) lo = mid + 1
      else hi = mid
    }
    const hit = starts[lo]
    if (hit && hit.at <= t + DEPLOY_BEFORE_MS) out.set(d.id, { incidentId: hit.id, afterMin: Math.round((hit.at - t) / MIN) })
  }
  return out
}
