/**
 * Аудит ops-консоли: наблюдатель не видит секретные URL настроек и не запускает тяжёлый предпросмотр отчёта;
 * возврат после входа — только на свой путь (без открытого редиректа).
 */
import { describe, expect, it } from 'vitest'
import { api, freshApp, login } from './helpers'
import { safeLoginNext } from '../shared/login-next'

describe('аудит доступа и настроек', () => {
  it('наблюдатель не видит пути heartbeatUrl и не может запускать предпросмотр отчёта', async () => {
    const app = await freshApp()
    const owner = api(app, await login(app))
    const settings = (await owner.get('/settings')).json
    const saved = await owner.put('/settings/general', { ...settings.general, heartbeatUrl: 'https://hc-ping.com/secret-uuid' })
    expect(saved.status).toBe(200)
    expect((await owner.post('/admin/users', { email: 'view2@ops.test', role: 'viewer', password: 'viewer-password-1' })).status).toBe(201)

    const viewer = api(app, await login(app, 'view2@ops.test', 'viewer-password-1'))
    const seen = (await viewer.get('/settings')).json
    expect(seen.general.heartbeatUrl).toBe('https://hc-ping.com/…')
    expect(JSON.stringify(seen)).not.toContain('secret-uuid')
    expect((await viewer.post('/reports/preview', { period: 'daily' })).status).toBe(403)
  })

  it('safeLoginNext пускает только свой путь и не пускает чужой хост и /login', () => {
    expect(safeLoginNext('/alerts?tab=history')).toBe('/alerts?tab=history')
    expect(safeLoginNext('/queue')).toBe('/queue')
    expect(safeLoginNext('https://evil.example/')).toBeNull()
    expect(safeLoginNext('//evil.example/')).toBeNull()
    expect(safeLoginNext('/\\evil.example')).toBeNull()
    expect(safeLoginNext('/login')).toBeNull()
    expect(safeLoginNext('/api/settings')).toBeNull()
  })
})
