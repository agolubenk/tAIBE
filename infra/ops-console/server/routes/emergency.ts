/**
 * Аварийный пульт: составной монитор «всё или ноль», что можно поднять, и журнал перезапусков.
 * Сам перезапуск — существующая ручка `/api/infra/agents/:id/containers/:name/restart`:
 * роль оператора/владельца, причина, подтверждение stateful и вывод команды уже там.
 */
import { Hono } from 'hono'
import { desc } from 'drizzle-orm'
import { getDb } from '../db/client'
import { commands } from '../db/schema'
import type { AppEnv } from '../http-types'
import { loadEmergency } from '../emergency/status'

const ms = (d: Date | null | undefined) => (d ? d.getTime() : null)

export const emergencyRoutes = new Hono<AppEnv>().get('/', async (c) => {
  const db = getDb()
  const [{ composite, candidates }, recent, agentRows] = await Promise.all([
    loadEmergency(Date.now()),
    db.query.commands.findMany({ orderBy: desc(commands.requestedAt), limit: 20 }),
    db.query.agents.findMany({ limit: 50 }),
  ])
  const agentNames = new Map(agentRows.map((a) => [a.id, a.name]))
  return c.json({
    composite,
    candidates,
    journal: recent.map((r) => ({
      ...r,
      agentName: agentNames.get(r.agentId) ?? r.agentId,
      requestedAt: r.requestedAt.getTime(),
      claimedAt: ms(r.claimedAt),
      finishedAt: ms(r.finishedAt),
    })),
  })
})
