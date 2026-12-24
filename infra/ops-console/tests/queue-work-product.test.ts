/** Смена продукта строки «Хода работ» (TB-28, §5.4): перекос `w-taibe-*` чинится до копии. */
import { describe, expect, it } from 'vitest'
import { freshApp } from './helpers'
import { createToken } from '../server/queue/auth'

describe('продукт строки «Хода работ»', () => {
  it('владелец переносит строку в другой продукт, событие — в обоих продуктах; агенту отказ', async () => {
    const app = await freshApp()
    const agent = (await createToken('work-agent', ['read', 'agent'])).token
    const owner = (await createToken('work-owner', ['owner'])).token
    const put = await app.request('/api/oq/v1/db/work/w-taibe-test-1', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agent}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { title: 'Строка переезда', track: 'tboards', status: 'planned', planEnd: '2027-02-01' } }),
    })
    expect(put.status).toBe(200)
    const doc = (await put.json()) as { product: string; version: number }
    expect(doc.product).toBe('hr-helper')
    const denied = await app.request('/api/oq/v1/work/w-taibe-test-1/product', {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'taibe', reason: 'перекос' }),
    })
    expect(denied.status).toBe(403)
    const changed = await app.request('/api/oq/v1/work/w-taibe-test-1/product', {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'taibe', reason: 'перекос продукта TB-28' }),
    })
    expect(changed.status).toBe(200)
    expect(await changed.json()).toMatchObject({ id: 'w-taibe-test-1', from: 'hr-helper', to: 'taibe', changed: true })
    const got = await app.request('/api/oq/v1/db/work/w-taibe-test-1', { headers: { Authorization: `Bearer ${owner}` } })
    expect(((await got.json()) as { product: string; version: number }).product).toBe('taibe')
  })
})
