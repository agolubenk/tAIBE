/** Q-47: `oq-cli move-plan-docs` переносит старые строки `work` в полосу своего продукта (TB-211). */
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { freshApp } from './helpers'
import { getDb } from '../server/db/client'
import { oqDocs } from '../server/db/schema'
import { createToken } from '../server/queue/auth'
import { type Actor, movePlanDocs } from '../server/queue/store'

const OWNER: Actor = { name: 'oq-cli', scopes: ['owner'], products: '*' }

describe('move-plan-docs', () => {
  it('переносит старые строки плана, фокус и направления в продукт по id; dry-run ничего не меняет', async () => {
    const app = await freshApp()
    const both = (await createToken('mover', ['read', 'agent'], { products: ['hr-helper', 'taibe'] })).token
    const put = async (id: string, data: Record<string, unknown>) => {
      const res = await app.request(`/api/oq/v1/db/work/${id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${both}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data }),
      })
      expect(res.status).toBe(200)
    }
    await put('w-taibe-old', { title: 'Старая строка', status: 'planned', cards: [] })
    await put('focus-taibe', { kind: 'focus', rows: [] })
    await put('track-taibe-goals', { kind: 'track', name: 'Цели' })
    await put('w-hr-old', { title: 'Строка HR', status: 'planned', cards: [] })
    const db = getDb()
    for (const id of ['w-taibe-old', 'focus-taibe', 'track-taibe-goals']) {
      await db.update(oqDocs).set({ product: 'hr-helper' }).where(and(eq(oqDocs.collection, 'work'), eq(oqDocs.id, id)))
    }
    const productOf = async (id: string) =>
      (await db.select().from(oqDocs).where(and(eq(oqDocs.collection, 'work'), eq(oqDocs.id, id))))[0]?.product

    expect((await movePlanDocs(OWNER, { dryRun: true })).map((m) => m.id).sort())
      .toEqual(['focus-taibe', 'track-taibe-goals', 'w-taibe-old'])
    expect(await productOf('w-taibe-old')).toBe('hr-helper')

    expect((await movePlanDocs(OWNER, { dryRun: false })).map((m) => m.id).sort())
      .toEqual(['focus-taibe', 'track-taibe-goals', 'w-taibe-old'])
    for (const id of ['focus-taibe', 'track-taibe-goals', 'w-taibe-old']) expect(await productOf(id)).toBe('taibe')
    expect(await productOf('w-hr-old')).toBe('hr-helper')
    expect(await movePlanDocs(OWNER, { dryRun: false })).toEqual([])
  })
})
