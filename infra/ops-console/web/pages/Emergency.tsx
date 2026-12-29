/**
 * Аварийный пульт (OPSP-13): составной монитор «всё или ноль», что поднять, и журнал перезапусков.
 * Кнопки ставят в очередь обычный перезапуск контейнера через агента — прямых команд на VPS нет.
 */
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useSession } from '../lib/session'
import { fullDateTime, timeAgo, timeShort } from '../lib/format'
import type { CompositeSignal, EmergencyCandidate, EmergencyResponse } from '../lib/types'
import { CommandBadge, ContainerStateBadge, HealthBadge, StatusBadge } from '../ui/Badge'
import { Button } from '../ui/Controls'
import { Empty, LoadError, PageHero, Panel, Skeleton } from '../ui/Glass'
import { RestartDialog } from './RestartDialog'
import ui from '../ui/styles'
import s from './pages.module.css'

const GROUPS: Array<{ id: CompositeSignal['group']; label: string }> = [
  { id: 'monitors', label: 'Внешние проверки' },
  { id: 'containers', label: 'Контейнеры стеков' },
  { id: 'agents', label: 'Хосты' },
  { id: 'relay', label: 'Автопередача' },
]

export function EmergencyPage() {
  const { can } = useSession()
  const [target, setTarget] = useState<EmergencyCandidate | null>(null)
  const q = useQuery({
    queryKey: ['emergency'],
    queryFn: () => api.get<EmergencyResponse>('/emergency'),
    refetchInterval: 15_000,
  })
  if (q.isError) return <LoadError error={q.error} onRetry={() => void q.refetch()} />
  const data = q.data
  const composite = data?.composite
  const candidates = data?.candidates ?? []
  const journal = data?.journal ?? []

  return (
    <>
      <PageHero
        eyebrow={composite ? `Аварийный пульт · проверено ${timeAgo(composite.at)}` : 'Аварийный пульт'}
        title={composite ? (composite.ok ? 'Всё' : 'Ноль') : 'Загрузка…'}
        titleAside={composite ? <StatusBadge status={composite.ok ? 'healthy' : 'critical'} label={composite.ok ? 'всё работает' : 'есть упавшее'} /> : null}
        lead={
          composite
            ? composite.ok
              ? `Все сигналы зелёные (${composite.total}) — аварийный перезапуск нужен только по решению оператора.`
              : `Не зелёные сигналы: ${composite.down.length} из ${composite.total} — сначала поднимите упавшее.`
            : ' '
        }
      />

      {!data ? (
        <Skeleton height={200} />
      ) : (
        <>
          <Panel title="Составной монитор «всё или ноль»" hint="Зелёный только когда зелёные все сигналы: проверки, контейнеры стеков, хосты и автопередача">
            {composite && composite.total === 0 ? (
              <Empty title="Сигналов пока нет" icon="pulse">
                Добавьте внешнюю проверку и подключите сервер — пульт возьмёт их в сводку.
              </Empty>
            ) : (
              GROUPS.map((g) => {
                const rows = (composite?.signals ?? []).filter((x) => x.group === g.id)
                if (!rows.length) return null
                return (
                  <div key={g.id}>
                    <div className={ui.small}>{g.label}</div>
                    <ul className={s.feed}>
                      {rows.map((sig) => (
                        <li key={sig.id} className={s.feedItem}>
                          <span className={sig.ok ? s.feedTime : `${s.feedTime} ${s.danger}`}>{sig.ok ? '✓' : '✗'}</span>
                          <span>
                            <strong className={sig.ok ? undefined : s.danger}>{sig.label}</strong>
                            <span className={s.feedActor}>{sig.detail}</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              })
            )}
          </Panel>

          <Panel
            title="Что поднять или перезапустить"
            hint="Порядок: фронтенд → бэкенд → остальное; упавшие контейнеры первыми. Команду забирает агент при следующем отчёте"
          >
            {candidates.length === 0 ? (
              <Empty title="Нет контейнеров основного стека" icon="box">
                Контейнеры появятся после отчёта агента.
              </Empty>
            ) : (
              <ul className={s.feed}>
                {candidates.map((c) => (
                  <li key={`${c.agentId}:${c.container}`} className={s.feedItem}>
                    <span>
                      <span className={ui.row}>
                        <strong className={c.down ? s.danger : undefined}>{c.container}</strong>
                        <ContainerStateBadge state={c.state} />
                        {c.health !== 'none' ? <HealthBadge health={c.health} /> : null}
                        <span className={s.feedActor}>{c.agentName}</span>
                      </span>
                      {c.down ? <span className={s.feedActor}>лежит — кнопка «Поднять» перезапустит его через агента</span> : null}
                    </span>
                    {can('operator') ? (
                      <Button
                        small
                        variant={c.down ? 'danger' : 'glass'}
                        icon="restart"
                        disabled={c.state === 'paused'}
                        onClick={() => setTarget(c)}
                      >
                        {c.down ? 'Поднять' : 'Перезапустить'}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {!can('operator') ? <p className={ui.muted}>Перезапуск из пульта доступен оператору и владельцу.</p> : null}
          </Panel>

          <Panel title="Журнал перезапусков" hint="Кто запросил, когда, статус и вывод команды агента">
            {journal.length === 0 ? (
              <Empty title="Перезапусков не было" icon="restart" />
            ) : (
              <ul className={s.feed}>
                {journal.map((c) => (
                  <li key={c.id} className={s.feedItem}>
                    <span className={s.feedTime} title={fullDateTime(c.requestedAt)}>
                      {timeShort(c.requestedAt)}
                    </span>
                    <span>
                      <span className={ui.row}>
                        <CommandBadge status={c.status} />
                        <strong>{c.target}</strong>
                        <span className={s.feedActor}>
                          {c.agentName} · {c.requestedBy}
                        </span>
                      </span>
                      <span className={s.feedActor}>
                        {c.reason}
                        {c.output ? ` → ${c.output}` : ''}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </>
      )}

      {target ? (
        <RestartDialog
          agentId={target.agentId}
          container={{ name: target.container, stateful: target.stateful }}
          onClose={() => setTarget(null)}
        />
      ) : null}
    </>
  )
}
