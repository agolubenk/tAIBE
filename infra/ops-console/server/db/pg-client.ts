/**
 * Подключение к Postgres досок для очереди владельца (TB-28, §5.2–5.3): пул ≤ 4, роль `oq_console` с таймаутами.
 * В режиме sqlite соединения нет вовсе: консоль от Postgres не зависит.
 */
import { Pool } from 'pg'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { getEnv } from '../env'
import { oqPgDocs, oqPgEvents, oqPgFiles } from './schema-queue-pg'

const schema = { oqDocs: oqPgDocs, oqEvents: oqPgEvents, oqFiles: oqPgFiles }
export type OqPgDb = NodePgDatabase<typeof schema>
export type OqPgPool = Pool

let pool: OqPgPool | null = null
let db: OqPgDb | null = null

export function getPgPool(): OqPgPool {
  if (pool) return pool
  const url = getEnv().oqPgUrl
  if (!url) throw new Error('OQ_PG_URL не задан — Postgres очереди недоступен')
  pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 30_000 })
  // Обрыв простаивающего соединения (перезапуск Postgres, сеть) приходит событием 'error'. Без обработчика Node
  // бросает uncaughtException и роняет консоль вместо ответа 503 (ревью TB-28, HIGH).
  pool.on('error', (err) => {
    console.error('[oq-pg] idle client error:', err.message)
  })
  return pool
}

export function getPgDb(): OqPgDb {
  if (db) return db
  db = drizzle(getPgPool(), { schema })
  return db
}

/** Только для тестов: закрыть пул. */
export async function resetPgForTests(): Promise<void> {
  const p = pool
  pool = null
  db = null
  if (p) await p.end().catch(() => undefined)
}
