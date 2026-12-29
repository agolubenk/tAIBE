/**
 * PII-маскер (IDEA-66): два встроенных правила по счётчикам маскера из журнала AI-вызовов —
 * «в enforce нет детекций» и «подозрительный всплеск детекций». Сквозь приём отчёта агента
 * с бизнес-метриками, на настоящей БД.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { api, freshApp, login, report, signedAgentRequest } from './helpers'
import { getDb } from '../server/db/client'
import { alertRules } from '../server/db/schema'
import { ensureBuiltinRules } from '../server/alerts/builtin'

const SILENT_NAME = 'PII-маскер: в enforce нет детекций'
const SPIKE_NAME = 'PII-маскер: подозрительный всплеск детекций'

let app: Awaited<ReturnType<typeof freshApp>>
let owner: ReturnType<typeof api>
let secret = ''
let at = 1_900_000_000

const ctr = (name: string) => ({ name, image: `${name}:1`, state: 'running', health: 'healthy', status: 'Up', restartCount: 0, composeService: name, restartPolicy: 'unless-stopped' })
const healthy = [ctr('backend')]
/** Один замер бизнес-метрик (раз в 5 минут), повторённый в двух отчётах агента. */
const measure = async (business: Record<string, number>) => {
  at += 300
  for (let i = 0; i < 2; i += 1) await app.request('/api/agent/report', signedAgentRequest('prod', secret, report(healthy, { business, businessAt: at, businessFailed: [] })))
}
const firing = async () => ((await owner.get('/alerts?status=firing')).json.alerts as Array<{ title: string }>)
const rule = (name: string) => getDb().query.alertRules.findFirst({ where: and(eq(alertRules.builtin, true), eq(alertRules.name, name)) })

beforeAll(async () => {
  app = await freshApp()
  owner = api(app, await login(app))
  secret = (await owner.post('/admin/agents', { id: 'prod', name: 'Contabo · prod' })).json.secret
  await ensureBuiltinRules()
})

describe('PII-маскер: алерты по счётчикам', () => {
  it('встроенные правила v7 на месте', async () => {
    expect(await rule(SILENT_NAME)).toMatchObject({ metric: 'biz_pii_mask_enforce_silent', op: 'gt', threshold: 0, forSamples: 2, severity: 'critical' })
    expect(await rule(SPIKE_NAME)).toMatchObject({ metric: 'biz_pii_mask_spike', op: 'gt', threshold: 0, forSamples: 1, severity: 'warning' })
  })

  it('enforce с вызовами и без детекций — тревога на втором замере; детекции вернулись — закрывается', async () => {
    for (let i = 0; i < 2; i += 1) await measure({ pii_mask_enforce_silent: 0, pii_mask_spike: 0 })
    expect((await firing()).find((a) => a.title === SILENT_NAME)).toBeUndefined()
    await measure({ pii_mask_enforce_silent: 1, pii_mask_spike: 0 })
    expect((await firing()).find((a) => a.title === SILENT_NAME)).toBeUndefined()
    await measure({ pii_mask_enforce_silent: 1, pii_mask_spike: 0 })
    expect((await firing()).find((a) => a.title === SILENT_NAME)).toBeDefined()
    for (let i = 0; i < 2; i += 1) await measure({ pii_mask_enforce_silent: 0, pii_mask_spike: 0 })
    expect((await firing()).find((a) => a.title === SILENT_NAME)).toBeUndefined()
  })

  it('подозрительный всплеск — тревога с первого замера; стих — закрывается', async () => {
    await measure({ pii_mask_enforce_silent: 0, pii_mask_spike: 0 })
    expect((await firing()).find((a) => a.title === SPIKE_NAME)).toBeUndefined()
    await measure({ pii_mask_enforce_silent: 0, pii_mask_spike: 1 })
    expect((await firing()).find((a) => a.title === SPIKE_NAME)).toBeDefined()
    await measure({ pii_mask_enforce_silent: 0, pii_mask_spike: 0 })
    expect((await firing()).find((a) => a.title === SPIKE_NAME)).toBeUndefined()
  })
})
