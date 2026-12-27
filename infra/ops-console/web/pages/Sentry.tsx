import { useQuery } from '@tanstack/react-query'
import { api } from '../lib/api'
import { timeAgo } from '../lib/format'
import { useAction } from '../lib/hooks'
import { useSession } from '../lib/session'
import { Button, LinkButton } from '../ui/Controls'
import { Empty, LoadError, PageHero, Panel, Skeleton } from '../ui/Glass'
import ui from '../ui/styles'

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

interface SentryIssuesResponse {
  configured: boolean
  org: string
  projects: string[]
  issues: SentryIssue[]
}

const levelLabel: Record<string, string> = { fatal: 'fatal', error: 'ошибка', warning: 'предупреждение', info: 'инфо', debug: 'debug' }

/** Sentry: незакрытые issue проекта ops-панели и очереди задач; по новой проблеме — сессия Capy. */
export function SentryPage() {
  const { can } = useSession()
  const q = useQuery({
    queryKey: ['sentry', 'issues'],
    queryFn: () => api.get<SentryIssuesResponse>('/sentry/issues'),
    refetchInterval: 60_000,
  })
  const startSession = useAction((issue: SentryIssue) => api.post('/sentry/issues/session', issue), {
    success: 'Сессия разбора запущена',
    invalidate: [['sentry']],
  })
  return (
    <>
      <PageHero
        eyebrow="Sentry"
        title="Проблемы из Sentry"
        lead="Незакрытые issue проектов ops-панели и очереди задач. Новая проблема автоматически поднимает отдельную сессию разбора (по одной за тик — по очереди)."
        actions={
          <>
            <Button icon="refresh" busy={q.isFetching} onClick={() => void q.refetch()}>
              Обновить
            </Button>
            {can('owner') ? (
              <LinkButton to="/settings?tab=integrations" icon="settings">
                Настройки Sentry
              </LinkButton>
            ) : null}
          </>
        }
      />
      {q.isError ? <LoadError error={q.error} onRetry={() => void q.refetch()} /> : null}
      {q.data && !q.data.configured ? (
        <Panel title="Sentry не подключён">
          <p style={{ margin: 0, color: 'var(--lg-text-2)' }}>
            Укажите Sentry API-токен и проекты в «Настройки → Интеграции → Sentry» — здесь появятся незакрытые проблемы
            и кнопка запуска сессии.
          </p>
        </Panel>
      ) : null}
      {!q.data && !q.isError ? <Skeleton height={240} /> : null}
      {q.data?.configured ? (
        <Panel title={`Незакрытые issue · ${q.data.org}`} hint={`Проекты: ${q.data.projects.join(', ')}`} flush>
          {!q.data.issues.length ? (
            <Empty title="Незакрытых проблем нет" />
          ) : (
            <div className={ui.tableWrap}>
              <table className={ui.table}>
                <thead>
                  <tr>
                    <th>Проблема</th>
                    <th>Уровень</th>
                    <th>Событий</th>
                    <th>Последнее</th>
                    <th aria-label="Действия" />
                  </tr>
                </thead>
                <tbody>
                  {q.data.issues.map((it) => (
                    <tr key={it.id}>
                      <td>
                        <span className={ui.cellMain}>
                          {it.permalink ? (
                            <a href={it.permalink} target="_blank" rel="noreferrer">
                              {it.title}
                            </a>
                          ) : (
                            it.title
                          )}
                        </span>
                        <span className={ui.cellSub}>
                          {it.shortId} · {it.project}
                          {it.culprit ? ` · ${it.culprit}` : ''}
                        </span>
                      </td>
                      <td>{levelLabel[it.level] ?? it.level}</td>
                      <td className={ui.num}>{it.count}</td>
                      <td className={ui.num}>{it.lastSeen && !Number.isNaN(Date.parse(it.lastSeen)) ? timeAgo(Date.parse(it.lastSeen)) : '—'}</td>
                      <td>
                        {can('operator') ? (
                          <Button
                            small
                            variant="ghost"
                            busy={startSession.isPending && startSession.variables?.id === it.id}
                            onClick={() => startSession.mutate(it)}
                          >
                            Новая сессия
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      ) : null}
    </>
  )
}
