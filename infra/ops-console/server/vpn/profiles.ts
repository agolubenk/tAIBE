/**
 * VPN-профили устройств (OPS-85): владелец выдаёт профиль одного из двух видов — с доступом к
 * ops/admin/queue/d4dev (internal) и без доступа к ним (internet). Консоль только ставит команду агенту
 * хоста (он вызывает корневой wg-issue.sh), а готовый конфиг хранит зашифрованным (OPS_ENCRYPTION_KEY) и
 * отдаёт владельцу отдельным запросом. В журнал и в commands.output ключи не попадают.
 */
import { and, desc, eq, inArray, like, lt, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { agents, commands, vpnProfiles } from '../db/schema'
import { apiError } from '../http-types'
import { decryptSecret, encryptSecret } from '../lib/crypto'
import { logActivity } from '../activity'

export const VPN_LABEL_RE = /^[A-Za-z0-9._-]{1,32}$/
export const VPN_KINDS = ['internal', 'internet'] as const
export type VpnKind = (typeof VPN_KINDS)[number]
export const VPN_PROFILE_TTL_MS = 3 * 60_000

export type VpnCommandType = 'vpn_issue_internal' | 'vpn_issue_internet' | 'vpn_revoke'

export function isVpnCommand(type: string | null | undefined): type is VpnCommandType {
  return type === 'vpn_issue_internal' || type === 'vpn_issue_internet' || type === 'vpn_revoke'
}

export const VPN_KIND_HINT: Record<VpnKind, string> = {
  internal: 'с доступом к ops, admin, queue и d4dev',
  internet: 'без доступа к ops, admin, queue и d4dev',
}

type ProfileRow = typeof vpnProfiles.$inferSelect
type ProfileView = Omit<ProfileRow, 'configEnc'> & { hasConfig: boolean | number }

export function serializeVpnProfile(row: ProfileRow | ProfileView) {
  return {
    id: row.id,
    agentId: row.agentId,
    label: row.label,
    kind: row.kind,
    status: row.status,
    tunnelIp: row.tunnelIp,
    error: row.error,
    requestedBy: row.requestedBy,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
    revokedAt: row.revokedAt?.getTime() ?? null,
    hasConfig: Boolean('hasConfig' in row ? row.hasConfig : row.configEnc),
  }
}

/** Есть ли у агента незавершённая команда по этому имени (pending/claimed). */
async function liveCommand(agentId: string, label: string): Promise<boolean> {
  const row = await getDb().query.commands.findFirst({
    where: and(
      eq(commands.agentId, agentId),
      eq(commands.target, label),
      like(commands.type, 'vpn_%'),
      inArray(commands.status, ['pending', 'claimed']),
    ),
  })
  return Boolean(row)
}

/** Зависшая выдача/отзыв не держит профиль в pending/revoking вечно: через 3 минуты — failed и команда expired. */
export async function expireStaleVpnProfiles(agentId?: string, now = Date.now()): Promise<void> {
  const db = getDb()
  const cutoff = new Date(now - VPN_PROFILE_TTL_MS)
  const scope = agentId ? eq(vpnProfiles.agentId, agentId) : undefined
  const rows = await db
    .select({ id: vpnProfiles.id, agentId: vpnProfiles.agentId, label: vpnProfiles.label })
    .from(vpnProfiles)
    .where(and(scope, inArray(vpnProfiles.status, ['pending', 'revoking']), lt(vpnProfiles.updatedAt, cutoff)))
  if (!rows.length) return
  const message = 'Агент не выполнил команду за 3 минуты — повторите'
  await db
    .update(vpnProfiles)
    .set({ status: 'failed', error: message, updatedAt: new Date(now) })
    .where(and(scope, inArray(vpnProfiles.status, ['pending', 'revoking']), lt(vpnProfiles.updatedAt, cutoff)))
  await db
    .update(commands)
    .set({ status: 'expired', output: message, finishedAt: new Date(now) })
    .where(
      and(
        inArray(commands.agentId, [...new Set(rows.map((r) => r.agentId))]),
        inArray(commands.target, [...new Set(rows.map((r) => r.label))]),
        like(commands.type, 'vpn_%'),
        inArray(commands.status, ['pending', 'claimed']),
      ),
    )
}

export async function listVpnProfiles(agentId?: string, opts: { includeRevoked?: boolean; limit?: number } = {}) {
  await expireStaleVpnProfiles(agentId)
  const db = getDb()
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100)
  const rows = await db
    .select({
      id: vpnProfiles.id,
      agentId: vpnProfiles.agentId,
      label: vpnProfiles.label,
      kind: vpnProfiles.kind,
      status: vpnProfiles.status,
      tunnelIp: vpnProfiles.tunnelIp,
      error: vpnProfiles.error,
      requestedBy: vpnProfiles.requestedBy,
      createdAt: vpnProfiles.createdAt,
      updatedAt: vpnProfiles.updatedAt,
      revokedAt: vpnProfiles.revokedAt,
      hasConfig: sql<number>`case when ${vpnProfiles.configEnc} is not null then 1 else 0 end`,
    })
    .from(vpnProfiles)
    .where(
      agentId
        ? and(eq(vpnProfiles.agentId, agentId), opts.includeRevoked ? undefined : sql`${vpnProfiles.status} != 'revoked'`)
        : opts.includeRevoked
          ? undefined
          : sql`${vpnProfiles.status} != 'revoked'`,
    )
    .orderBy(desc(vpnProfiles.createdAt))
    .limit(limit)
  return rows.map(serializeVpnProfile)
}

export async function createVpnProfile(actor: { email: string }, input: { agentId: string; label: string; kind: VpnKind }) {
  const db = getDb()
  if (!VPN_LABEL_RE.test(input.label)) {
    throw apiError(400, 'Имя устройства — латиница, цифры, точка, подчёркивание и дефис (1–32 символа)')
  }
  const agent = await db.query.agents.findFirst({ where: eq(agents.id, input.agentId) })
  if (!agent || !agent.enabled) throw apiError(404, 'Агент не найден или выключен')
  await expireStaleVpnProfiles(input.agentId)
  const busy = await db.query.vpnProfiles.findFirst({
    where: and(eq(vpnProfiles.agentId, input.agentId), inArray(vpnProfiles.status, ['pending', 'revoking'])),
  })
  if (busy) throw apiError(409, 'Предыдущая VPN-операция ещё выполняется — дождитесь результата')

  const previous = await db.query.vpnProfiles.findFirst({
    where: and(eq(vpnProfiles.agentId, input.agentId), eq(vpnProfiles.label, input.label)),
    orderBy: desc(vpnProfiles.createdAt),
  })
  if (previous?.status === 'active') throw apiError(409, 'Профиль с таким именем уже выдан — выберите другое имя или отзовите старый')
  if (previous && (previous.status === 'pending' || previous.status === 'revoking')) {
    if (await liveCommand(input.agentId, input.label)) throw apiError(409, 'Команда по этому профилю ещё выполняется')
    // Команда истекла (агент не забрал или не ответил): старая запись закрывается ошибкой.
    await db
      .update(vpnProfiles)
      .set({ status: 'failed', error: 'Команда истекла — повторите выдачу', updatedAt: new Date() })
      .where(eq(vpnProfiles.id, previous.id))
  }

  const type: VpnCommandType = input.kind === 'internal' ? 'vpn_issue_internal' : 'vpn_issue_internet'
  const now = new Date()
  let profile: typeof vpnProfiles.$inferSelect | undefined
  try {
    ;[profile] = await db
      .insert(vpnProfiles)
      .values({
        agentId: agent.id,
        label: input.label,
        kind: input.kind,
        status: 'pending',
        requestedBy: actor.email,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
  } catch (err) {
    const text = `${(err as { code?: unknown }).code ?? ''} ${err instanceof Error ? err.message : ''}`
    if (text.includes('UNIQUE') || text.includes('CONSTRAINT')) throw apiError(409, 'Профиль с таким именем уже выдан — выберите другое имя')
    throw err
  }
  if (!profile) throw apiError(500, 'Не удалось сохранить профиль')
  await db.insert(commands).values({
    agentId: agent.id,
    type,
    target: input.label,
    reason: `Выдан VPN-профиль (${VPN_KIND_HINT[input.kind]})`,
    requestedBy: actor.email,
    requestedAt: now,
  })
  try {
    await logActivity(
      'action',
      `Запрошен VPN-профиль «${input.label}» на ${agent.name} (${VPN_KIND_HINT[input.kind]})`,
      actor.email,
      `/infrastructure/${agent.id}`,
    )
  } catch (err) {
    console.warn('[vpn] профиль поставлен, но журнал не записался:', err instanceof Error ? err.message : err)
  }
  return serializeVpnProfile(profile)
}

export async function revokeVpnProfile(actor: { email: string }, id: number) {
  const db = getDb()
  const profile = await db.query.vpnProfiles.findFirst({ where: eq(vpnProfiles.id, id) })
  if (!profile) throw apiError(404, 'Профиль не найден')
  await expireStaleVpnProfiles(profile.agentId)
  const fresh = await db.query.vpnProfiles.findFirst({ where: eq(vpnProfiles.id, id) })
  if (!fresh) throw apiError(404, 'Профиль не найден')
  if (fresh.status === 'pending') throw apiError(409, 'Профиль ещё не выдан — отзыв невозможен')
  if (fresh.status === 'revoked') throw apiError(409, 'Профиль уже отозван')
  if (fresh.status === 'revoking' && (await liveCommand(fresh.agentId, fresh.label))) {
    throw apiError(409, 'Отзыв уже в очереди')
  }
  if (fresh.status !== 'active' && fresh.status !== 'revoking' && fresh.status !== 'failed') throw apiError(409, 'Профиль не выдан')

  const agent = await db.query.agents.findFirst({ where: eq(agents.id, fresh.agentId) })
  if (!agent || !agent.enabled) throw apiError(409, 'Агент хоста не найден или выключен')
  await db
    .update(vpnProfiles)
    .set({ status: 'revoking', error: '', updatedAt: new Date() })
    .where(and(eq(vpnProfiles.id, id), inArray(vpnProfiles.status, ['active', 'failed', 'revoking'])))
  await db.insert(commands).values({
    agentId: fresh.agentId,
    type: 'vpn_revoke',
    target: fresh.label,
    reason: `Отзыв VPN-профиля «${fresh.label}»`,
    requestedBy: actor.email,
    requestedAt: new Date(),
  })
  try {
    await logActivity(
      'action',
      `Запрошен отзыв VPN-профиля «${fresh.label}» на ${agent.name}`,
      actor.email,
      `/infrastructure/${fresh.agentId}`,
    )
  } catch (err) {
    console.warn('[vpn] отзыв поставлен, но журнал не записался:', err instanceof Error ? err.message : err)
  }
  return serializeVpnProfile({ ...fresh, status: 'revoking' })
}

/** Готовый конфиг — только владельцу и только пока профиль активен. */
export async function vpnProfileConfig(id: number): Promise<{ label: string; config: string }> {
  const row = await getDb().query.vpnProfiles.findFirst({ where: eq(vpnProfiles.id, id) })
  if (!row) throw apiError(404, 'Профиль не найден')
  if (row.status !== 'active' || !row.configEnc) throw apiError(409, 'Конфиг доступен только у активного профиля')
  return { label: row.label, config: decryptSecret(row.configEnc) }
}

/** Текст ошибки агента — без строк конфига: ключи не должны попасть в БД, API и журнал. */
function safeError(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !/^(privatekey|presharedkey|publickey|endpoint|allowedips|\[interface\]|\[peer\]|address\s*=|dns\s*=|mtu\s*=|persistentkeepalive)/i.test(l) &&
        !/[█\x1b]/.test(l),
    )
    .map((l) => l.replace(/[A-Za-z0-9+/]{43}=/g, '[ключ]'))
  return (lines.join(' ') || 'агент вернул ошибку').slice(0, 200)
}

interface AgentProfileResult {
  tunnelIp: string
  config: string
}

function parseIssueOutput(text: string): AgentProfileResult | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const { tunnelIp, config } = data as { tunnelIp?: unknown; config?: unknown }
  if (typeof tunnelIp !== 'string' || !/^10\.77\.0\.\d{1,3}$/.test(tunnelIp)) return null
  if (typeof config !== 'string' || !config.includes('[Interface]') || !config.includes('PrivateKey = ')) return null
  if (config.length > 3500) return null
  return { tunnelIp, config }
}

/**
 * Результат команды выдачи/отзыва: обновляет профиль и возвращает строку для commands.output и журнала —
 * без ключей и адресов пиров.
 */
export async function applyVpnCommandResult(
  cmd: { agentId: string; type: string; target: string },
  status: 'succeeded' | 'failed',
  rawOutput: string,
): Promise<string> {
  const db = getDb()
  if (cmd.type === 'vpn_revoke') {
    const row = await db.query.vpnProfiles.findFirst({
      where: and(eq(vpnProfiles.agentId, cmd.agentId), eq(vpnProfiles.label, cmd.target), eq(vpnProfiles.status, 'revoking')),
      orderBy: desc(vpnProfiles.createdAt),
    })
    if (!row) return 'Отзыв VPN-профиля: профиль уже не в очереди'
    if (status === 'succeeded') {
      const [done] = await db
        .update(vpnProfiles)
        .set({ status: 'revoked', configEnc: null, revokedAt: new Date(), error: '', updatedAt: new Date() })
        .where(and(eq(vpnProfiles.id, row.id), eq(vpnProfiles.status, 'revoking')))
        .returning({ id: vpnProfiles.id })
      return done ? `VPN-профиль «${row.label}» отозван` : 'VPN-профиль: команда уже обработана'
    }
    const msg = safeError(rawOutput)
    const [failed] = await db
      .update(vpnProfiles)
      .set({ status: 'failed', error: msg, updatedAt: new Date() })
      .where(and(eq(vpnProfiles.id, row.id), eq(vpnProfiles.status, 'revoking')))
      .returning({ id: vpnProfiles.id })
    return failed ? `❌ Не удалось отозвать VPN-профиль «${row.label}»: ${msg}` : 'VPN-профиль: команда уже обработана'
  }

  const row = await db.query.vpnProfiles.findFirst({
    where: and(eq(vpnProfiles.agentId, cmd.agentId), eq(vpnProfiles.label, cmd.target), eq(vpnProfiles.status, 'pending')),
    orderBy: desc(vpnProfiles.createdAt),
  })
  if (!row) return 'VPN-профиль: запись уже не в ожидании'
  if (status !== 'succeeded') {
    const msg = safeError(rawOutput)
    const [failed] = await db
      .update(vpnProfiles)
      .set({ status: 'failed', error: msg, updatedAt: new Date() })
      .where(and(eq(vpnProfiles.id, row.id), eq(vpnProfiles.status, 'pending')))
      .returning({ id: vpnProfiles.id })
    return failed ? `❌ Не удалось выдать VPN-профиль «${row.label}»: ${msg}` : 'VPN-профиль: команда уже обработана'
  }
  const parsed = parseIssueOutput(rawOutput)
  if (!parsed) {
    await db
      .update(vpnProfiles)
      .set({ status: 'failed', error: 'Агент вернул неожиданный ответ', updatedAt: new Date() })
      .where(and(eq(vpnProfiles.id, row.id), eq(vpnProfiles.status, 'pending')))
    return `❌ Не удалось выдать VPN-профиль «${row.label}»: агент вернул неожиданный ответ`
  }
  const [done] = await db
    .update(vpnProfiles)
    .set({
      status: 'active',
      tunnelIp: parsed.tunnelIp,
      configEnc: encryptSecret(parsed.config),
      error: '',
      updatedAt: new Date(),
    })
    .where(and(eq(vpnProfiles.id, row.id), eq(vpnProfiles.status, 'pending')))
    .returning({ id: vpnProfiles.id })
  return done ? `VPN-профиль «${row.label}» выдан: ${parsed.tunnelIp}` : 'VPN-профиль: команда уже обработана'
}
