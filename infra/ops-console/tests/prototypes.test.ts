import { beforeEach, describe, expect, it } from 'vitest'
import { freshApp } from './helpers'

let app: Awaited<ReturnType<typeof freshApp>>
beforeEach(async () => {
  app = await freshApp()
})

describe('прототипы grilling-карточек', () => {
  it('отдаёт HTML без входа и не отдаёт чужие имена', async () => {
    const ok = await app.request('/api/public/prototypes/se34.html')
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toContain('text/html')
    expect(ok.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(await ok.text()).toContain('SE-34')
    expect((await app.request('/api/public/prototypes/..%2F..%2Fsecret.html')).status).toBe(404)
    expect((await app.request('/api/public/prototypes/unknown.html')).status).toBe(404)
  })
  it('отдаёт прототип редизайна очереди «Пульт»', async () => {
    const res = await app.request('/api/public/prototypes/queue-redesign.html')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    expect(html).toContain('«Пульт»')
    expect(html).toContain('Поставить задачу')
  })

})
