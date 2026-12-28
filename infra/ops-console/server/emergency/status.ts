/**
 * Составной монитор «всё или ноль» и список аварийных действий (OPSP-13).
 *
 * «Всё» — каждый сигнал зелёный; «ноль» — хотя бы один нет, и пульт называет упавшие.
 * Сигналы: включённые внешние проверки (домены, health бэкенда, очередь), основные контейнеры
 * стеков, свежесть отчётов агентов и автопередача входящих. Техработы — пауза сигнала.
 * Кнопки пульта не выполняют команды на VPS напрямую: они используют тот же перезапуск через
 * очередь команд агенту (`server/containers/restart.ts`), с причиной, подтверждением и журналом.
 */
import { agents, containers, monitors } from '../db/schema'
import { getDb } from '../db/client'
import { activeWindows, windowFor, type MaintenanceRow } from '../maintenance/store'
import { getGeneralSettings } from '../settings/store'
import { readRelay } from '../queue/relay'
import { isContainerDown } from '../../shared/container-state'

export type CompositeGroup = 'monitors' | 'containers' | 'agents' | 'relay'

export interface CompositeSignal {
  id: string
  group: CompositeGroup
  label: string
  ok: boolean
  detail: string
}

export interface CompositeStatus {
  ok: boolean
  at: number
  total: number
  signals: CompositeSignal[]
  down: CompositeSignal[]
}

export interface EmergencyCandidate {
  agentId: string
  agentName: string
  container: string
  state: string
  health: string
  stateful: boolean
  /** Контейнер лежит или unhealthy — кнопка «Поднять». */
  down: boolean
  order: number
}

export interface CompositeInput {
  monitors: Array<{
    id: number
    name: string
    enabled: boolean
    lastOk: boolean | null
    lastCheckedAt: Date | null
    intervalSec: number
    lastError: string | null
    maintenance: boolean
  }>
  agents: Array<{
    id: string
    name: string
    enabled: boolean
    lastSeenAt: Date | null
    reportIntervalSec: number
    maintenance: boolean
  }>
  containers: Array<{
    agentId: string
    agentName: string
    name: string
    state: string
    health: string
    restartPolicy: string
    exitCode: number | null
    mainStack: boolean
    stateful: boolean
    restartable: boolean | null
    maintenance: boolean
  }>
  relay: { alive: boolean; sessions: number }
  silentAfterIntervals: number
  now: number
}

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000))

const isUnhealthy = (c: { state: string; health: string }) => c.state === 'running' && c.health === 'unhealthy'

/** Что «лежит»: остановлен по делу или unhealthy. */
export function isBadContainer(c: { state: string; health: string; restartPolicy: string; exitCode: number | null; mainStack?: boolean }): boolean {
  return isContainerDown(c) || isUnhealthy(c)
}

/** Порядок аварийных действий: сначала фронтенд, потом бэкенд, затем остальное (OPSP-13). */
export function containerOrder(c: { name: string; composeService?: string; image?: string }): number {
  const hay = `${c.name} ${c.composeService ?? ''} ${c.image ?? ''}`.toLowerCase()
  if (/front|nginx|web|client|\bui\b/.test(hay)) return 0
  if (/back|\bapi\b|server|\bapp\b/.test(hay)) return 1
  return 2
}

export function buildComposite(input: CompositeInput): CompositeStatus {
  const signals: CompositeSignal[] = []
  for (const m of input.monitors) {
    if (!m.enabled || m.maintenance) continue
    const staleAfter = Math.max(m.intervalSec * 3, 180) * 1000
    const age = m.lastCheckedAt ? input.now - m.lastCheckedAt.getTime() : null
    let ok = false
    let detail = m.lastOk ? 'отвечает' : m.lastError || 'проверка не прошла'
    if (m.lastCheckedAt === null) detail = 'ещё не проверялся'
    else if (age !== null && age > staleAfter) detail = `нет свежей проверки ${minutes(age)} мин`
    else ok = m.lastOk === true
    signals.push({ id: `monitor:${m.id}`, group: 'monitors', label: m.name, ok, detail })
  }
  for (const c of input.containers) {
    if (!c.mainStack || c.maintenance) continue
    if (c.state === 'running') {
      if (!isUnhealthy(c)) {
        signals.push({
          id: `container:${c.agentId}:${c.name}`,
          group: 'containers',
          label: `${c.name} · ${c.agentName}`,
          ok: true,
          detail: 'работает',
        })
      } else {
        signals.push({
          id: `container:${c.agentId}:${c.name}`,
          group: 'containers',
          label: `${c.name} · ${c.agentName}`,
          ok: false,
          detail: 'unhealthy',
        })
      }
      continue
    }
    if (!isContainerDown(c)) continue
    signals.push({
      id: `container:${c.agentId}:${c.name}`,
      group: 'containers',
      label: `${c.name} · ${c.agentName}`,
      ok: false,
      detail: `остановлен (${c.state})`,
    })
  }
  for (const a of input.agents) {
    if (!a.enabled || a.maintenance) continue
    let ok = false
    let detail: string
    if (!a.lastSeenAt) detail = 'ещё не присылал отчёт'
    else {
      const age = input.now - a.lastSeenAt.getTime()
      const staleAfter = a.reportIntervalSec * input.silentAfterIntervals * 1000
      if (age > staleAfter) detail = `молчит ${minutes(age)} мин`
      else {
        ok = true
        detail = 'на связи'
      }
    }
    signals.push({ id: `agent:${a.id}`, group: 'agents', label: a.name, ok, detail })
  }
  if (input.relay.sessions > 0) {
    signals.push({
      id: 'relay',
      group: 'relay',
      label: 'Автопередача входящих',
      ok: input.relay.alive,
      detail: input.relay.alive ? 'сессия отмечается' : 'отметки нет дольше 3 минут',
    })
  }
  const down = signals.filter((s) => !s.ok)
  return { ok: signals.length > 0 && down.length === 0, at: input.now, total: signals.length, signals, down }
}

export function buildCandidates(input: Pick<CompositeInput, 'containers'>): EmergencyCandidate[] {
  const rows: EmergencyCandidate[] = []
  for (const c of input.containers) {
    if (!c.mainStack || c.maintenance || c.restartable === false) continue
    rows.push({
      agentId: c.agentId,
      agentName: c.agentName,
      container: c.name,
      state: c.state,
      health: c.health,
      stateful: c.stateful,
      down: isBadContainer(c),
      order: containerOrder(c),
    })
  }
  return rows.sort(
    (a, b) =>
      Number(b.down) - Number(a.down) ||
      a.order - b.order ||
      a.container.localeCompare(b.container) ||
      a.agentName.localeCompare(b.agentName),
  )
}

export async function loadEmergency(now = Date.now()): Promise<{ composite: CompositeStatus; candidates: EmergencyCandidate[] }> {
  const db = getDb()
  const [monitorRows, agentRows, containerRows, windows, general, relay] = await Promise.all([
    db.query.monitors.findMany({ orderBy: [monitors.sortOrder, monitors.id], limit: 100 }),
    db.query.agents.findMany({ orderBy: agents.name, limit: 50 }),
    db.query.containers.findMany({ orderBy: [containers.agentId, containers.name], limit: 2000 }),
    activeWindows(now),
    getGeneralSettings(),
    readRelay('*', now),
  ])
  const agentById = new Map(agentRows.map((a) => [a.id, a]))
  const maintenanceFor = (windows: MaintenanceRow[], agentId: string) => Boolean(windowFor(windows, 'agent', agentId))
  const agentInput = agentRows.map((a) => ({
    id: a.id,
    name: a.name,
    enabled: a.enabled,
    lastSeenAt: a.lastSeenAt,
    reportIntervalSec: a.reportIntervalSec,
    maintenance: maintenanceFor(windows, a.id),
  }))
  const containerInput = containerRows
    .filter((c) => agentById.get(c.agentId)?.enabled)
    .map((c) => ({
      agentId: c.agentId,
      agentName: agentById.get(c.agentId)?.name ?? c.agentId,
      name: c.name,
      state: c.state,
      health: c.health,
      restartPolicy: c.restartPolicy,
      exitCode: c.exitCode,
      mainStack: c.mainStack,
      stateful: c.stateful,
      restartable: c.restartable,
      maintenance: maintenanceFor(windows, c.agentId),
    }))
  const composite = buildComposite({
    monitors: monitorRows.map((m) => ({
      id: m.id,
      name: m.name,
      enabled: m.enabled,
      lastOk: m.lastOk,
      lastCheckedAt: m.lastCheckedAt,
      intervalSec: m.intervalSec,
      lastError: m.lastError,
      maintenance: Boolean(windowFor(windows, 'monitor', String(m.id))),
    })),
    agents: agentInput,
    containers: containerInput,
    relay: { alive: relay.alive, sessions: relay.sessions.length },
    silentAfterIntervals: general.agentSilentAfterIntervals,
    now,
  })
  return { composite, candidates: buildCandidates({ containers: containerInput }) }
}
