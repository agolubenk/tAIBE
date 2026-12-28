/**
 * OPS-85: выдача и отзыв VPN-профилей через ops-панель. Конфиг (приватный ключ) не попадает в список,
 * журнал и commands.output; отдаётся только владельцу и только пока профиль активен.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { desc, eq } from 'drizzle-orm'
import { api, freshApp, login, OWNER, report, signedAgentRequest } from './helpers'
import { getDb } from '../server/db/client'
import { commands, users, vpnProfiles } from '../server/db/schema'
import { hashPassword } from '../server/lib/crypto'

const CONFIG = '[Interface]\nPrivateKey = SECRET-PRIVATE-KEY-123\nAddress = 10.77.0.3/32\n\n[Peer]\nPublicKey = SERVER-KEY\nAllowedIPs = 10.77.0.0/24'

describe('VPN-профили (OPS-85)', () => {
  let app: Awaited<ReturnType<typeof freshApp>>
  let owner: ReturnType<typeof api>
  let operator: ReturnType<typeof api>
  let secret = ''
  const send = (body: unknown) => app.request('/api/agent/report', signedAgentRequest('wg', secret, body))

  async function deliverResult(id: number, status: 'succeeded' | 'failed', output: string) {
    const res = await send(report([], { commandResults: [{ id, status, output }] }))
    expect(res.status).toBe(200)
  }

  beforeAll(async () => {
    app = await freshApp()
    owner = api(app, await login(app))
    secret = (await owner.post('/admin/agents', { id: 'wg', name: 'wg', environment: 'production' })).json.secret
    await getDb()
      .insert(users)
      .values({ email: 'op@ops.test', name: 'O', role: 'operator', passwordHash: await hashPassword('op-password-123'), createdAt: new Date() })
    operator = api(app, await login(app, 'op@ops.test', 'op-password-123'))
  })

  it('владелец заказывает профиль, агент выдаёт, конфиг не светится в списке и журнале', async () => {
    const created = await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'anna', kind: 'internal' })
    expect(created.status).toBe(202)
    expect(created.json.profile).toMatchObject({ label: 'anna', kind: 'internal', status: 'pending' })

    const claim = (await (await send(report([]))).json()) as { commands: Array<{ id: number; type: string; target: string }> }
    const cmd = claim.commands.find((c) => c.type === 'vpn_issue_internal')!
    expect(cmd).toMatchObject({ target: 'anna' })

    await deliverResult(cmd.id, 'succeeded', JSON.stringify({ tunnelIp: '10.77.0.3', config: CONFIG }))

    const listed = await owner.get('/infra/vpn/profiles?agentId=wg')
    expect(listed.status).toBe(200)
    const profile = listed.json.profiles.find((p: { label: string }) => p.label === 'anna')
    expect(profile).toMatchObject({ status: 'active', tunnelIp: '10.77.0.3', hasConfig: true })
    expect(JSON.stringify(listed.json)).not.toContain('SECRET-PRIVATE-KEY-123')

    const row = await getDb().query.commands.findFirst({ where: eq(commands.id, cmd.id) })
    expect(row?.output).not.toContain('SECRET-PRIVATE-KEY-123')
    expect(row?.output).toContain('10.77.0.3')

    const saved = await getDb().query.vpnProfiles.findFirst({ where: eq(vpnProfiles.label, 'anna') })
    expect(saved?.configEnc).toBeTruthy()
    expect(saved?.configEnc).not.toContain('SECRET-PRIVATE-KEY-123')

    const cfg = await owner.get(`/infra/vpn/profiles/${profile.id}/config`)
    expect(cfg.status).toBe(200)
    expect(cfg.json.config).toBe(CONFIG)
  })

  it('только владелец: оператор получает 403 на всё', async () => {
    const anna = (await owner.get('/infra/vpn/profiles?agentId=wg')).json.profiles.find((p: { label: string }) => p.label === 'anna')
    expect((await operator.get('/infra/vpn/profiles?agentId=wg')).status).toBe(403)
    expect((await operator.post('/infra/vpn/profiles', { agentId: 'wg', label: 'x', kind: 'internal' })).status).toBe(403)
    expect((await operator.get(`/infra/vpn/profiles/${anna.id}/config`)).status).toBe(403)
    expect((await operator.del(`/infra/vpn/profiles/${anna.id}`)).status).toBe(403)
  })

  it('второй вид: internet — без доступа к ops/admin/queue/d4dev', async () => {
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'carol', kind: 'internet' })).status).toBe(202)
    const claim = (await (await send(report([]))).json()) as { commands: Array<{ id: number; type: string; target: string }> }
    const cmd = claim.commands.find((c) => c.type === 'vpn_issue_internet')!
    expect(cmd.target).toBe('carol')
    const cfg = '[Interface]\nPrivateKey = CAROL-KEY\nAddress = 10.77.0.4/32\nAllowedIPs = 0.0.0.0/0, ::/0'
    await deliverResult(cmd.id, 'succeeded', JSON.stringify({ tunnelIp: '10.77.0.4', config: cfg }))
    const listed = await owner.get('/infra/vpn/profiles?agentId=wg')
    expect(listed.json.profiles.find((p: { label: string }) => p.label === 'carol')).toMatchObject({ status: 'active', kind: 'internet' })
  })

  it('повторная доставка результата команды ничего не ломает', async () => {
    const cmd = await getDb().query.commands.findFirst({ where: eq(commands.target, 'anna'), orderBy: desc(commands.id) })
    expect(cmd?.status).toBe('succeeded')
    await deliverResult(cmd!.id, 'failed', 'повтор')
    const anna = (await owner.get('/infra/vpn/profiles?agentId=wg')).json.profiles.find((p: { label: string }) => p.label === 'anna')
    expect(anna).toMatchObject({ status: 'active', tunnelIp: '10.77.0.3' })
  })

  it('ошибка агента с ключом в тексте не попадает в профиль', async () => {
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'err', kind: 'internal' })).status).toBe(202)
    const claim = (await (await send(report([]))).json()) as { commands: Array<{ id: number; target: string }> }
    const cmd = claim.commands.find((c) => c.target === 'err')!
    await deliverResult(cmd.id, 'failed', '[Interface]\nPrivateKey = LEAKED-KEY\nAddress = 10.77.0.9/32\nне хватило адресов')
    const row = (await owner.get('/infra/vpn/profiles?agentId=wg')).json.profiles.find((p: { label: string }) => p.label === 'err')
    expect(row.status).toBe('failed')
    expect(row.error).toContain('не хватило адресов')
    expect(JSON.stringify(row)).not.toContain('LEAKED-KEY')
  })

  it('сбой отзыва не возвращает конфиг: профиль failed, повтор разрешён', async () => {
    const carol = (await owner.get('/infra/vpn/profiles?agentId=wg')).json.profiles.find((p: { label: string }) => p.label === 'carol')
    expect((await owner.del(`/infra/vpn/profiles/${carol.id}`)).status).toBe(202)
    let claim = (await (await send(report([]))).json()) as { commands: Array<{ id: number; type: string; target: string }> }
    let cmd = claim.commands.find((c) => c.type === 'vpn_revoke' && c.target === 'carol')!
    await deliverResult(cmd.id, 'failed', 'устройства нет')
    const failed = (await owner.get('/infra/vpn/profiles?agentId=wg')).json.profiles.find((p: { label: string }) => p.label === 'carol')
    expect(failed.status).toBe('failed')
    expect((await owner.get(`/infra/vpn/profiles/${carol.id}/config`)).status).toBe(409)
    expect((await owner.del(`/infra/vpn/profiles/${carol.id}`)).status).toBe(202)
    claim = (await (await send(report([]))).json()) as { commands: Array<{ id: number; type: string; target: string }> }
    cmd = claim.commands.find((c) => c.type === 'vpn_revoke' && c.target === 'carol')!
    await deliverResult(cmd.id, 'succeeded', JSON.stringify({ ok: true }))
    expect((await owner.get('/infra/vpn/profiles?agentId=wg&history=1')).json.profiles.find((p: { label: string }) => p.label === 'carol').status).toBe('revoked')
  })

  it('вход проверяется: имя устройства, вид, агент, дубль', async () => {
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'плохое имя', kind: 'internal' })).status).toBe(400)
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'bob', kind: 'other' })).status).toBe(400)
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'nope', label: 'bob', kind: 'internal' })).status).toBe(404)
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'anna', kind: 'internal' })).status).toBe(409)
  })

  it('неудачная выдача помечает профиль ошибкой — конфига нет', async () => {
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'bob', kind: 'internet' })).status).toBe(202)
    const claim = (await (await send(report([]))).json()) as { commands: Array<{ id: number; type: string; target: string }> }
    const cmd = claim.commands.find((c) => c.target === 'bob')!
    await deliverResult(cmd.id, 'failed', 'wg-issue.sh: в туннеле кончились адреса')
    const listed = await owner.get('/infra/vpn/profiles?agentId=wg')
    const bob = listed.json.profiles.find((p: { label: string }) => p.label === 'bob')
    expect(bob).toMatchObject({ status: 'failed' })
    expect(bob.error).toContain('кончились адреса')
    expect((await owner.get(`/infra/vpn/profiles/${bob.id}/config`)).status).toBe(409)
  })

  it('отзыв: команда агенту, профиль отозван, конфиг больше не отдаётся', async () => {
    const profile = (await owner.get('/infra/vpn/profiles?agentId=wg')).json.profiles.find((p: { label: string }) => p.label === 'anna')
    const rev = await owner.del(`/infra/vpn/profiles/${profile.id}`)
    expect(rev.status).toBe(202)
    expect(rev.json.profile.status).toBe('revoking')

    const claim = (await (await send(report([]))).json()) as { commands: Array<{ id: number; type: string; target: string }> }
    const cmd = claim.commands.find((c) => c.type === 'vpn_revoke')!
    expect(cmd).toMatchObject({ target: 'anna' })
    await deliverResult(cmd.id, 'succeeded', JSON.stringify({ ok: true }))

    const after = await getDb().query.vpnProfiles.findFirst({ where: eq(vpnProfiles.id, profile.id) })
    expect(after).toMatchObject({ status: 'revoked', configEnc: null })
    expect(after?.revokedAt).toBeTruthy()
    expect((await owner.get(`/infra/vpn/profiles/${profile.id}/config`)).status).toBe(409)

    const last = await getDb().query.commands.findFirst({ where: eq(commands.agentId, 'wg'), orderBy: desc(commands.id) })
    expect(last?.output).toContain('отозван')
  })

  it('удаление агента убирает его VPN-профили', async () => {
    expect((await owner.post('/admin/agents', { id: 'wg2', name: 'wg2', environment: 'production' })).status).toBe(201)
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg2', label: 'temp', kind: 'internal' })).status).toBe(202)
    expect((await owner.del('/admin/agents/wg2')).status).toBe(200)
    expect(await getDb().query.vpnProfiles.findFirst({ where: eq(vpnProfiles.agentId, 'wg2') })).toBeUndefined()
  })

  it('зависшая выдача истекает через 3 минуты и не блокирует новую', async () => {
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'stuck', kind: 'internal' })).status).toBe(202)
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'next', kind: 'internal' })).status).toBe(409)
    const old = new Date(Date.now() - 4 * 60_000)
    await getDb().update(vpnProfiles).set({ updatedAt: old }).where(eq(vpnProfiles.label, 'stuck'))
    await getDb().update(commands).set({ requestedAt: old }).where(eq(commands.target, 'stuck'))
    const listed = await owner.get('/infra/vpn/profiles?agentId=wg')
    const stuck = listed.json.profiles.find((p: { label: string }) => p.label === 'stuck')
    expect(stuck).toMatchObject({ status: 'failed' })
    expect(stuck.error).toContain('3 минуты')
    expect((await owner.post('/infra/vpn/profiles', { agentId: 'wg', label: 'next', kind: 'internal' })).status).toBe(202)
  })

  it('владелец в журнале — без ключей', async () => {
    expect(OWNER.email).toBe('owner@ops.test')
    const rows = await getDb().query.activity.findMany({ limit: 100 })
    expect(JSON.stringify(rows.map((r) => r.message))).not.toContain('SECRET-PRIVATE-KEY-123')
  })
})
