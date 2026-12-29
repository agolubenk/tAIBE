/**
 * Sentry API: чтение незакрытых issue для ops-панели и запуск новой сессии на проблему
 * (POST в вебхук Capy-автоматии). Сеть — через httpRequest (таймаут, лимит тела, защита адресов).
 */
import { z } from 'zod'
import { httpRequest } from './http'

export interface SentryIssue {
  id: string
  shortId: string
  project: string
  title: string
  culprit: string | null
  level: string
  status: string
  count: number
  userCount: number
  firstSeen: string | null
  lastSeen: string | null
  permalink: string
}

const rawIssueSchema = z.object({
  id: z.union([z.string(), z.number()]),
  shortId: z.string().optional(),
  title: z.string().optional(),
  culprit: z.string().nullish(),
  level: z.string().optional(),
  status: z.string().optional(),
  count: z.union([z.string(), z.number()]).optional(),
  userCount: z.number().optional(),
  firstSeen: z.string().optional(),
  lastSeen: z.string().optional(),
  permalink: z.string().optional(),
  project: z.object({ slug: z.string(), name: z.string().optional() }).optional(),
})
const rawIssuesSchema = z.array(rawIssueSchema)

type RequestFn = typeof httpRequest

function normalize(raw: z.infer<typeof rawIssueSchema>, project: string): SentryIssue {
  return {
    id: String(raw.id),
    shortId: raw.shortId ?? String(raw.id),
    project: raw.project?.slug ?? project,
    title: raw.title ?? '(без заголовка)',
    culprit: raw.culprit ?? null,
    level: raw.level ?? 'error',
    status: raw.status ?? 'unresolved',
    count: Number(raw.count ?? 0) || 0,
    userCount: raw.userCount ?? 0,
    firstSeen: raw.firstSeen ?? null,
    lastSeen: raw.lastSeen ?? null,
    permalink: raw.permalink ?? '',
  }
}

/** Незакрытые issue по проектам организации, свежие первыми. */
export async function fetchSentryIssues(
  token: string,
  org: string,
  projects: string[],
  opts: { request?: RequestFn; limit?: number } = {},
): Promise<SentryIssue[]> {
  const request = opts.request ?? httpRequest
  const limit = opts.limit ?? 50
  const seen = new Map<string, SentryIssue>()
  for (const project of projects) {
    const url =
      `https://sentry.io/api/0/projects/${encodeURIComponent(org)}/${encodeURIComponent(project)}/issues/` +
      `?query=${encodeURIComponent('is:unresolved')}&sort=date&limit=${limit}`
    const res = await request(url, {
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: 10_000,
      maxBytes: 2_000_000,
    })
    if (!res.ok) throw new Error(`Sentry API: HTTP ${res.status} (${project})`)
    let data: unknown
    try {
      data = JSON.parse(res.text || '[]')
    } catch {
      throw new Error('Sentry API: ответ не JSON')
    }
    const parsed = rawIssuesSchema.safeParse(data)
    if (!parsed.success) throw new Error('Sentry API: неожиданный формат ответа')
    for (const raw of parsed.data) {
      const issue = normalize(raw, project)
      if (!seen.has(issue.id)) seen.set(issue.id, issue)
    }
  }
  return [...seen.values()].sort((a, b) => String(b.lastSeen ?? '').localeCompare(String(a.lastSeen ?? '')))
}

/** Текст события для сессии: короткая сводка issue. */
export function sentryIssueText(issue: SentryIssue): string {
  return [
    `Sentry issue ${issue.shortId} (${issue.project}): ${issue.title}`,
    issue.culprit ? `culprit: ${issue.culprit}` : '',
    `уровень: ${issue.level}, событий: ${issue.count}, последнее: ${issue.lastSeen ?? '—'}`,
    issue.permalink ? `ссылка: ${issue.permalink}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** POST в вебхук автоматии: новая сессия Capy на разбор issue. */
export async function dispatchSentrySession(
  webhookUrl: string,
  issue: SentryIssue,
  opts: { request?: RequestFn } = {},
): Promise<boolean> {
  const request = opts.request ?? httpRequest
  const res = await request(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'sentry', text: sentryIssueText(issue), issue }),
    timeoutMs: 15_000,
    maxBytes: 4096,
  })
  return res.ok
}
