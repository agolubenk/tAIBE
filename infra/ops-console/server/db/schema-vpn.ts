/**
 * Схема: WireGuard хоста для владельца (часть server/db/schema.ts). Пиры без внешних адресов лежат в снимке хоста —
 * его видят все роли; здесь то, что видит только владелец: внешние адреса пиров и куда они ходили.
 */
import { sql } from 'drizzle-orm'
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { now, ts } from './columns'

/** Одна строка на агента, переписывается с каждым новым снимком сборщика (раз в ~30 с). */
export const agentVpn = sqliteTable('agent_vpn', {
  agentId: text('agent_id').primaryKey(),
  /** [{ ip, name, endpoint }] — внешний адрес каждого пира. */
  endpointsJson: text('endpoints_json').notNull().default('[]'),
  /** { h1, h24 } — top направлений за час и за сутки (agentVpnSchema.destinations без at). */
  destinationsJson: text('destinations_json').notNull().default('{}'),
  /** Время снимка сборщика, из которого посчитаны окна. */
  capturedAt: ts('captured_at'),
  updatedAt: ts('updated_at').notNull().default(now),
})

/**
 * Выданные владельцем VPN-профили устройств (OPS-85). Вид: internal — доступ к ops/admin/queue/d4dev через туннель,
 * internet — выход в интернет через VPS без доступа к ним. Конфиг с приватным ключом хранится только зашифрованным
 * (OPS_ENCRYPTION_KEY), в журнале и в ответе агента — без ключей.
 */
export const vpnProfiles = sqliteTable(
  'vpn_profiles',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    agentId: text('agent_id').notNull(),
    /** Имя устройства в wg0.conf: латиница, цифры, . _ - (1–32), уникально среди живых профилей агента. */
    label: text('label').notNull(),
    kind: text('kind', { enum: ['internal', 'internet'] }).notNull(),
    status: text('status', { enum: ['pending', 'active', 'failed', 'revoking', 'revoked'] })
      .notNull()
      .default('pending'),
    tunnelIp: text('tunnel_ip'),
    /** Готовый WireGuard-конфиг (AES-256-GCM); показывается владельцу по отдельному запросу. */
    configEnc: text('config_enc'),
    error: text('error').notNull().default(''),
    requestedBy: text('requested_by').notNull().default(''),
    createdAt: ts('created_at').notNull().default(now),
    updatedAt: ts('updated_at').notNull().default(now),
    revokedAt: ts('revoked_at'),
  },
  (t) => [
    index('idx_vpn_profiles_agent').on(t.agentId, t.status),
    uniqueIndex('idx_vpn_profiles_live')
      .on(t.agentId, t.label)
      .where(sql`${t.status} in ('pending', 'active', 'revoking')`),
  ],
)
