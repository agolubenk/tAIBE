/** VPN-профили устройств (OPS-85) — только владелец: выдача, отзыв и скачивание конфига. */
import { Hono } from 'hono'
import { z } from 'zod'
import { apiError, type AppEnv } from '../http-types'
import { requireRole } from '../auth/middleware'
import { parseBody, parseId } from '../lib/validate'
import { createVpnProfile, listVpnProfiles, revokeVpnProfile, VPN_KINDS, VPN_LABEL_RE, vpnProfileConfig } from '../vpn/profiles'

const agentIdSchema = z.string().regex(/^[a-z0-9-]{2,64}$/, 'id: латиница в нижнем регистре, цифры, дефис (2–64)')

const createSchema = z.object({
  agentId: agentIdSchema,
  label: z.string().refine((s) => VPN_LABEL_RE.test(s), 'имя устройства — латиница, цифры, . _ - (1–32)'),
  kind: z.enum(VPN_KINDS),
})

export const vpnProfileRoutes = new Hono<AppEnv>()
  .use('*', async (c, next) => {
    if (!c.req.path.startsWith('/api/infra/vpn')) return next()
    return requireRole('owner')(c, next)
  })
  .get('/vpn/profiles', async (c) => {
    const agentId = c.req.query('agentId')
    if (agentId !== undefined && !agentIdSchema.safeParse(agentId).success) throw apiError(400, 'Некорректный id агента')
    const limitRaw = c.req.query('limit')
    const limit = limitRaw === undefined ? undefined : Number(limitRaw)
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw apiError(400, 'limit: положительное число')
    return c.json({ profiles: await listVpnProfiles(agentId, { includeRevoked: c.req.query('history') === '1', limit }) })
  })
  .post('/vpn/profiles', async (c) => {
    const body = await parseBody(c, createSchema)
    const profile = await createVpnProfile(c.get('user'), body)
    return c.json({ profile }, 202)
  })
  .get('/vpn/profiles/:id/config', async (c) => {
    const id = parseId(c.req.param('id'))
    const { label, config } = await vpnProfileConfig(id)
    c.header('Cache-Control', 'no-store')
    return c.json({ id, label, config })
  })
  .delete('/vpn/profiles/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    const profile = await revokeVpnProfile(c.get('user'), id)
    return c.json({ profile }, 202)
  })
