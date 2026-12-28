/**
 * OPSP-13: составной монитор «всё или ноль» и аварийный пульт.
 * Чистая логика сводки — на входе, сквозной сценарий — на временной БД через настоящие ручки.
 */
import { describe, expect, it, beforeAll } from 'vitest'
import { api, freshApp, login, OWNER, report, signedAgentRequest } from './helpers'
import { buildComposite, buildCandidates, containerOrder, isBadContainer, type CompositeInput } from '../server/emergency/status'

const now = Date.UTC(2026, 11, 28, 12, 0, 0)
const ago = (ms: number) => new Date(now - ms)

function input(over: Partial<CompositeInput> = {}): CompositeInput {
  return {
    monitors: [
      {
        id: 1,
        name: 'Сайт и health бэкенда',
        enabled: true,
        lastOk: true,
        lastCheckedAt: ago(10_000),
        intervalSec: 60,
        lastError: null,
        maintenance: false,
      },
    ],
    agents: [
      { id: 'vps', name: 'main-vps', enabled: true, lastSeenAt: ago(5_000), reportIntervalSec: 15, maintenance: false },
    ],
    containers: [
      {
        agentId: 'vps',
        agentName: 'main-vps',
        name: 'backend',
        state: 'running',
        health: 'healthy',
        restartPolicy: 'unless-stopped',
        exitCode: null,
        mainStack: true,
        stateful: false,
        restartable: true,
        maintenance: false,
      },
    ],
    relay: { alive: true, sessions: 1 },
    silentAfterIntervals: 4,
    now,
    ...over,
  }
}

describe('составной монитор «всё или ноль»', () => {
  it('всё зелёное — «всё»; один упавший сигнал — «ноль» и он в списке упавших', () => {
    const all = buildComposite(input())
    expect(all.ok).toBe(true)
    expect(all.down).toEqual([])
    expect(all.signals.map((s) => s.id)).toContain('relay')

    const badMonitor = buildComposite(
      input({
        monitors: [
          {
            id: 1,
            name: 'Очередь',
            enabled: true,
            lastOk: false,
            lastCheckedAt: ago(5_000),
            intervalSec: 60,
            lastError: 'HTTP 503',
            maintenance: false,
          },
        ],
      }),
    )
    expect(badMonitor.ok).toBe(false)
    expect(badMonitor.down.map((s) => s.id)).toEqual(['monitor:1'])
    expect(badMonitor.down[0]?.detail).toBe('HTTP 503')
  })

  it('техработы снимают сигнал с проверки; без сигналов пульт не говорит «всё»', () => {
    const maintained = buildComposite(
      input({
        monitors: [
          {
            id: 1,
            name: 'Очередь',
            enabled: true,
            lastOk: false,
            lastCheckedAt: ago(5_000),
            intervalSec: 60,
            lastError: 'HTTP 503',
            maintenance: true,
          },
        ],
        agents: [],
        containers: [],
        relay: { alive: false, sessions: 0 },
      }),
    )
    expect(maintained.signals).toEqual([])
    expect(maintained.ok).toBe(false)
  })

  it('залежавшаяся проверка, молчащий агент, упавший контейнер и мёртвая автопередача считаются «ноль»', () => {
    const stale = buildComposite(
      input({
        monitors: [
          {
            id: 1,
            name: 'Health',
            enabled: true,
            lastOk: true,
            lastCheckedAt: ago(20 * 60_000),
            intervalSec: 60,
            lastError: null,
            maintenance: false,
          },
        ],
        agents: [{ id: 'vps', name: 'main-vps', enabled: true, lastSeenAt: ago(10 * 60_000), reportIntervalSec: 15, maintenance: false }],
        containers: [
          {
            agentId: 'vps',
            agentName: 'main-vps',
            name: 'frontend',
            state: 'exited',
            health: 'none',
            restartPolicy: 'unless-stopped',
            exitCode: 1,
            mainStack: true,
            stateful: false,
            restartable: true,
            maintenance: false,
          },
        ],
        relay: { alive: false, sessions: 1 },
      }),
    )
    expect(stale.ok).toBe(false)
    expect(stale.down.map((s) => s.id).sort()).toEqual(['agent:vps', 'container:vps:frontend', 'monitor:1', 'relay'])
  })
})

describe('аварийные действия', () => {
  it('порядок фронтенд → бэкенд → остальное; упавшие первыми', () => {
    expect(containerOrder({ name: 'frontend' })).toBe(0)
    expect(containerOrder({ name: 'nginx' })).toBe(0)
    expect(containerOrder({ name: 'backend' })).toBe(1)
    expect(containerOrder({ name: 'worker' })).toBe(2)

    const rows = buildCandidates({
      containers: [
        {
          agentId: 'vps',
          agentName: 'main-vps',
          name: 'backend',
          state: 'running',
          health: 'healthy',
          restartPolicy: 'unless-stopped',
          exitCode: null,
          mainStack: true,
          stateful: false,
          restartable: true,
          maintenance: false,
        },
        {
          agentId: 'vps',
          agentName: 'main-vps',
          name: 'frontend',
          state: 'exited',
          health: 'none',
          restartPolicy: 'unless-stopped',
          exitCode: 137,
          mainStack: true,
          stateful: false,
          restartable: true,
          maintenance: false,
        },
        {
          agentId: 'vps',
          agentName: 'main-vps',
          name: 'postgres',
          state: 'exited',
          health: 'none',
          restartPolicy: 'unless-stopped',
          exitCode: 1,
          mainStack: true,
          stateful: true,
          restartable: true,
          maintenance: false,
        },
      ],
    })
    expect(rows.map((r) => r.container)).toEqual(['frontend', 'postgres', 'backend'])
    expect(rows.find((r) => r.container === 'frontend')?.down).toBe(true)
    expect(rows.find((r) => r.container === 'backend')?.down).toBe(false)
    expect(isBadContainer({ state: 'running', health: 'unhealthy', restartPolicy: 'always', exitCode: null })).toBe(true)
  })
})

describe('API пульта', () => {
  type App = Awaited<ReturnType<typeof freshApp>>
  let app: App
  let owner: ReturnType<typeof api>
  let secret = ''
  const ctr = (name: string, over: Record<string, unknown> = {}) => ({
    name,
    image: `${name}:latest`,
    state: 'running',
    health: 'healthy',
    status: 'Up 1 hour',
    restartCount: 0,
    composeService: name,
    restartPolicy: 'unless-stopped',
    ...over,
  })
  const send = (body: unknown) => app.request('/api/agent/report', signedAgentRequest('main-vps', secret, body))

  beforeAll(async () => {
    app = await freshApp()
    owner = api(app, await login(app))
    const created = await owner.post('/admin/agents', { id: 'main-vps', name: 'main-vps', environment: 'production' })
    secret = created.json.secret
  })

  it('пульт отдаёт сводку, порядок действий и журнал перезапусков', async () => {
    await send(report([ctr('frontend'), ctr('backend')]))
    let res = await owner.get('/emergency')
    expect(res.status).toBe(200)
    expect(res.json.composite.ok).toBe(true)
    expect(res.json.candidates.map((c: any) => c.container)).toEqual(['frontend', 'backend'])

    await send(report([ctr('frontend'), ctr('backend', { state: 'exited', exitCode: 137 })]))
    res = await owner.get('/emergency')
    expect(res.json.composite.ok).toBe(false)
    expect(res.json.composite.down.map((s: any) => s.id)).toContain('container:main-vps:backend')
    const backend = res.json.candidates.find((c: any) => c.container === 'backend')
    expect(backend).toMatchObject({ down: true, agentName: 'main-vps' })

    const queued = await owner.post('/infra/agents/main-vps/containers/backend/restart', { reason: 'авария: бэкенд лежит' })
    expect(queued.status).toBe(202)
    res = await owner.get('/emergency')
    expect(res.json.journal[0]).toMatchObject({ target: 'backend', reason: 'авария: бэкенд лежит', requestedBy: OWNER.email, status: 'pending' })
  })
})
