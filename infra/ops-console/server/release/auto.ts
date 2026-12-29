/**
 * Автоназначение версии продукта (OPSP-28, ответ владельца `d-ops28-autover-2011` = auto 20.11: «автоматически все,
 * кроме главной версии»): каждый успешный деплой main на прод получает следующую версию по тому же правилу, что и
 * предложение (IS-263, B — по модулям feature). Первую версию по-прежнему задают вручную; ручная правка владельца
 * остаётся и имеет приоритет — автоназначение отталкивается от сохранённой версии и её SHA.
 *
 * Деплои, пришедшие между опросами, обрабатываются по границам (от старых к новым): каждый успешный деплой — своя
 * версия, как если бы опрос был после каждого. Идемпотентность — по номеру запуска: назначенная версия помнит `runKey`,
 * повторный опрос того же запуска шага не даёт. Упавший, отменённый, идущий или ручной запуск (привязка `confirm`)
 * версию не назначает.
 */
import { logActivity } from '../activity'
import { computeBinding, deployStartedAt, goodDeployRuns, loadDeployRows } from './binding'
import { nextReleaseState, readRelease, writeRelease } from './store'
import { suggestRelease } from './suggest'
import type { ReleaseEntry } from '../../shared/release'

export type AutoAssignOutcome =
  | 'assigned'
  | 'no_current'
  | 'not_auto'
  | 'same_deploy'
  | 'no_suggestion'
  | 'conflict'

export interface AutoAssignResult {
  outcome: AutoAssignOutcome
  /** Причина, когда версия не назначена (`no_suggestion` — текст правила/сбоя GitHub). */
  reason?: string
  version?: string
}

/** Назначает следующую версию за успешными деплоями main. Вызывает тик сразу после удачного опроса деплоев GitHub. */
export async function autoAssignRelease(now = Date.now()): Promise<AutoAssignResult> {
  const snap = await readRelease()
  const cur = snap.state.current
  if (!cur) return { outcome: 'no_current' }
  const rows = await loadDeployRows()
  const binding = computeBinding(rows)
  if (binding.mode !== 'auto') return { outcome: 'not_auto', reason: binding.reason }
  const good = goodDeployRuns(rows)
  const at = good.findIndex((r) => r.runKey === cur.runKey || (cur.sha.length >= 7 && (r.headSha.startsWith(cur.sha) || cur.sha.startsWith(r.headSha))))
  // Деплой текущей версии не нашёлся (SHA вставлен владельцем): применяем только последний успешный.
  const pending = at === -1 ? (binding.sha === cur.sha ? [] : good.slice(-1)) : good.slice(at + 1)
  if (pending.length === 0) return { outcome: 'same_deploy' }
  let state = snap.state
  let current = cur
  let assigned: string | undefined
  let lastError = ''
  for (const run of pending) {
    if (run.headSha === current.sha) continue
    const baseAt = (await deployStartedAt(current.sha)) ?? current.setAt
    const r = await suggestRelease({ currentVersion: current.version, base: current.sha, head: run.headSha, baseAt })
    if (!r.ok) {
      lastError = r.error
      if (r.transient) break
      continue
    }
    const entry: ReleaseEntry = {
      version: r.suggestion.version,
      sha: run.headSha,
      setAt: now,
      setBy: 'авто',
      note: '',
      runKey: run.runKey,
    }
    state = nextReleaseState(state, entry)
    current = entry
    assigned = entry.version
  }
  if (!assigned) return { outcome: 'no_suggestion', reason: lastError }
  const ok = await writeRelease(snap, state)
  if (!ok) return { outcome: 'conflict' }
  await logActivity(
    'config',
    `Версия продукта ${assigned} → ${current.sha.slice(0, 7)} (авто, было ${cur.version})`,
    'system',
    '/deploys',
  )
  return { outcome: 'assigned', version: assigned }
}
