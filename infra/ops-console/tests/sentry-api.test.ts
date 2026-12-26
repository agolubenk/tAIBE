import { describe, expect, it } from 'vitest'
import { dispatchSentrySession, fetchSentryIssues, sentryIssueText } from '../server/lib/sentry-api'

const ISSUES = [
  {
    id: '1001',
    shortId: 'TAIBE-OPS-CONSOLE-1',
    title: 'TypeError: cannot read x',
    culprit: 'GET /api/overview',
    level: 'error',
    status: 'unresolved',
    count: '12',
    userCount: 3,
    firstSeen: '2026-12-26T10:00:00Z',
    lastSeen: '2026-12-26T11:00:00Z',
    permalink: 'https://hrhelper-1s.sentry.io/issues/1001/',
    project: { slug: 'taibe-ops-console', name: 'tAIBE Ops Console' },
  },
]

function fakeRequest(responses: Record<string, { status: number; text: string }>) {
  const calls: Array<{ url: string; opts: any }> = []
  const request = (async (url: string, opts: any = {}) => {
    calls.push({ url, opts })
    const r = responses[url.split('?')[0]!] ?? { status: 404, text: '{}' }
    return { status: r.status, ok: r.status >= 200 && r.status < 300, text: r.text, latencyMs: 1 }
  }) as any
  return { calls, request }
}

describe('Sentry API: чтение issue', () => {
  it('запрашивает незакрытые issue по проектам с Bearer-токеном и нормализует ответ', async () => {
    const base = 'https://sentry.io/api/0/projects/hrhelper-1s'
    const { calls, request } = fakeRequest({
      [`${base}/taibe-ops-console/issues/`]: { status: 200, text: JSON.stringify(ISSUES) },
      [`${base}/taibe-owner-queue/issues/`]: { status: 200, text: JSON.stringify([{ ...ISSUES[0], id: '1002', shortId: 'Q-2', lastSeen: '2026-12-26T12:00:00Z' }]) },
    })
    const issues = await fetchSentryIssues('tok', 'hrhelper-1s', ['taibe-ops-console', 'taibe-owner-queue'], { request })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.opts.headers.Authorization).toBe('Bearer tok')
    expect(calls[0]!.url).toContain('query=is%3Aunresolved')
    expect(issues.map((i) => i.id)).toEqual(['1002', '1001'])
    expect(issues[1]).toMatchObject({
      shortId: 'TAIBE-OPS-CONSOLE-1',
      project: 'taibe-ops-console',
      title: 'TypeError: cannot read x',
      level: 'error',
      count: 12,
      permalink: 'https://hrhelper-1s.sentry.io/issues/1001/',
    })
  })

  it('дубли id между проектами схлопываются, последнее не уступает первому', async () => {
    const base = 'https://sentry.io/api/0/projects/hrhelper-1s'
    const { request } = fakeRequest({
      [`${base}/taibe-ops-console/issues/`]: { status: 200, text: JSON.stringify(ISSUES) },
      [`${base}/taibe-owner-queue/issues/`]: { status: 200, text: JSON.stringify(ISSUES) },
    })
    const issues = await fetchSentryIssues('tok', 'hrhelper-1s', ['taibe-ops-console', 'taibe-owner-queue'], { request })
    expect(issues).toHaveLength(1)
  })

  it('HTTP-ошибка Sentry API пробрасывается с кодом проекта, без тела ответа', async () => {
    const { request } = fakeRequest({
      'https://sentry.io/api/0/projects/hrhelper-1s/taibe-ops-console/issues/': { status: 403, text: '{"detail":"secret"}' },
    })
    await expect(fetchSentryIssues('tok', 'hrhelper-1s', ['taibe-ops-console'], { request })).rejects.toThrow('Sentry API: HTTP 403 (taibe-ops-console)')
  })
})

describe('Sentry API: сессия на проблему', () => {
  const issue = {
    id: '1001',
    shortId: 'TAIBE-OPS-CONSOLE-1',
    project: 'taibe-ops-console',
    title: 'TypeError: cannot read x',
    culprit: 'GET /api/overview',
    level: 'error',
    status: 'unresolved',
    count: 12,
    userCount: 3,
    firstSeen: null,
    lastSeen: '2026-12-26T11:00:00Z',
    permalink: 'https://hrhelper-1s.sentry.io/issues/1001/',
  }

  it('POST в вебхук с текстом и данными issue', async () => {
    const { calls, request } = fakeRequest({ 'https://api.capy.ai/webhooks/automations/x': { status: 200, text: '{}' } })
    expect(await dispatchSentrySession('https://api.capy.ai/webhooks/automations/x', issue, { request })).toBe(true)
    expect(calls[0]!.opts.method).toBe('POST')
    const body = JSON.parse(calls[0]!.opts.body)
    expect(body.source).toBe('sentry')
    expect(body.issue.id).toBe('1001')
    expect(body.text).toContain('TAIBE-OPS-CONSOLE-1')
    expect(body.text).toContain('https://hrhelper-1s.sentry.io/issues/1001/')
    expect(sentryIssueText(issue)).toContain('culprit: GET /api/overview')
  })

  it('ошибка вебхука — false, а не исключение', async () => {
    const { request } = fakeRequest({ 'https://api.capy.ai/webhooks/automations/x': { status: 502, text: '' } })
    expect(await dispatchSentrySession('https://api.capy.ai/webhooks/automations/x', issue, { request })).toBe(false)
  })
})
