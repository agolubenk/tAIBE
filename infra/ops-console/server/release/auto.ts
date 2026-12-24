/**
 * Автоназначение версии продукта (OPSP-28, ответ владельца `d-ops28-autover-2011` = auto 20.11: «автоматически все,
 * кроме главной версии»): каждый успешный деплой main на прод получает следующую версию по тому же правилу, что и
 * предложение (IS-263, B — по модулям feature). Первую версию по-прежнему задают вручную; ручная правка владельца
 * остаётся и имеет приоритет — автоназначение отталкивается от сохранённой версии и её SHA.
 *
 * Идемпотентность — по номеру запуска деплоя: назначенная версия помнит `runKey`, повторный опрос того же запуска
 * шага не даёт. Упавший, отменённый, идущий или ручной запуск (привязка `confirm`) версию не назначает.
 */
import { logActivity } from '../activity'
import { computeBinding, deployStartedAt, loadDeployRows } from './binding'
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

/** Назначает следующую версию за успешным деплоем main. Вызывает тик после опроса деплоев GitHub. */
export async function autoAssignRelease(now = Date.now()): Promise<AutoAssignResult> {
  const snap = await readRelease()
  const cur = snap.state.current
  if (!cur) return { outcome: 'no_current' }
  const binding = computeBinding(await loadDeployRows())
  if (binding.mode !== 'auto') return { outcome: 'not_auto', reason: binding.reason }
  if (binding.sha === cur.sha || cur.runKey === binding.run.runKey) return { outcome: 'same_deploy' }
  const baseAt = (await deployStartedAt(cur.sha)) ?? cur.setAt
  const r = await suggestRelease({ currentVersion: cur.version, base: cur.sha, head: binding.sha, baseAt })
  if (!r.ok) return { outcome: 'no_suggestion', reason: r.error }
  const entry: ReleaseEntry = {
    version: r.suggestion.version,
    sha: binding.sha,
    setAt: now,
    setBy: 'авто',
    note: '',
    runKey: binding.run.runKey,
  }
  const ok = await writeRelease(snap, nextReleaseState(snap.state, entry))
  if (!ok) return { outcome: 'conflict' }
  await logActivity(
    'config',
    `Версия продукта ${entry.version} → ${binding.sha.slice(0, 7)} (авто, было ${cur.version})`,
    'system',
    '/deploys',
  )
  return { outcome: 'assigned', version: entry.version }
}
