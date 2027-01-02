/**
 * Сессии и агенты Mac для секции «Сессии» на /queue (OPS-107, решение владельца d-taibe-sessions-feed-0212 = a:
 * метаданные и карточка, субагенты числом). Снимок шлёт Нерв (eval/nerve/sessions_feed.py) из прохода системы: при
 * изменении или раз в 4 мин; ноль токенов модели.
 *
 * Хранится одной настройкой, как состояние команды (team.ts): не меняет ETag коллекций и не пишет журнал oq_events.
 * Схема строгая — только ключи, числа и строки по шаблонам: свободного текста (промптов, заметок, путей) в снимке быть
 * не может, лишнее поле — 400. Нерв шлёт срез каждого продукта его токеном: запись заменяет только видимые токену
 * продукты (у каждого своё время отметки), остальные остаются; продукт без отметки 7 дней уходит. Чтение — только
 * видимые актору продукты.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { readSetting, writeSetting } from '../settings/store'
import { canSee, PRODUCT_SLUG, visibilityKey, type Visibility } from './products'
import { SESSION_MAX } from './store'

const KEY = 'oq-sessions-mac'
const epoch = z.number().int().min(0).max(4_102_444_800).nullable()
const role = z.string().regex(/^[a-z][a-z0-9-]{1,20}$/)
const line = z.union([z.literal(''), z.string().regex(/^r(\.[a-z0-9]{1,12}){1,30}$/)])
const name = z.union([z.literal(''), z.string().regex(/^[a-z0-9][a-z0-9._-]{0,39}$/)])
const card = z.union([z.literal(''), z.string().regex(/^([A-Z]{2,6}-\d{1,6}|#\d{2,6})$/)])

const session = z
  .object({
    name,
    line,
    status: z.enum(['', 'busy', 'idle', 'waiting', 'shell']),
    /** Старт сессии и начало простоя (у работающей — null), с эпохи; часы Mac. */
    t0: epoch,
    t1: epoch,
    /** Доля контекста s (ctx_budget): 1 — точка автосжатия, передача — с 0,85; null — нет данных. */
    ctx: z.number().min(0).max(2).nullable(),
    /** Субагентов работает сейчас. */
    sub: z.number().int().min(0).max(99),
    /** Сессия закрыта (предшественник наследника), с эпохи; у живой — null. */
    end: epoch,
  })
  .strict()

const hand = z
  .object({
    at: epoch,
    /** ctx — у предшественника был порог контекста; '' — причина не известна. */
    why: z.enum(['', 'ctx']),
    /** ack — наследник принят; wait — предшественник ждёт приёма; gone — предшественник закрыт. */
    ack: z.enum(['ack', 'wait', 'gone']),
  })
  .strict()

const roleChain = z
  .object({ role, card, cardAt: epoch, chain: z.array(session).max(3), hand: z.array(hand).max(2) })
  .strict()
  .refine((r) => r.hand.length === Math.max(0, r.chain.length - 1), 'hand: по одной передаче между соседями цепочки')

/** OPS-129: открытые worktree копии продукта (предел — wt_gc.LIMIT) и открытые PR его репозитория (счёт последнего
 *  прохода GitHub Нерва, prsAt — когда). null — не прочиталось. Старый Нерв поля не шлёт — оно необязательное. */
const stats = z
  .object({
    wt: z.number().int().min(0).max(999).nullable(),
    wtLimit: z.number().int().min(1).max(99),
    prs: z.number().int().min(0).max(9999).nullable(),
    prsAt: epoch,
  })
  .strict()

const product = z
  .object({
    slug: z.string().regex(PRODUCT_SLUG),
    roles: z.array(roleChain).max(12),
    other: z.array(session).max(12),
    stats: stats.optional(),
  })
  .strict()

export const sessionsFeedSchema = z
  .object({ v: z.literal(1), products: z.array(product).max(8) })
  .strict()
  .refine((f) => new Set(f.products.map((p) => p.slug)).size === f.products.length, 'products: продукт повторяется')
export type SessionsFeed = z.infer<typeof sessionsFeedSchema>

const storedProduct = product.extend({ at: z.string(), by: z.string().max(SESSION_MAX) })
const storedSchema = z.union([z.object({ v: z.literal(1), products: z.array(storedProduct).max(8) }), z.object({}).strict()])
type StoredProduct = z.infer<typeof storedProduct>
export type SessionsView = { v?: 1; at?: string; products?: (SessionsFeed['products'][number] & { at: string })[] }
const KEEP_MS = 7 * 86_400_000

async function stored(): Promise<StoredProduct[]> {
  const st = await readSetting(KEY, storedSchema)
  return 'products' in st ? st.products : []
}

/** Снимок для актора: только его продукты, у каждого время отметки; `at` — самая свежая из них (для ETag). До первой
 *  отметки видимых продуктов — пустой объект. `by` (имя токена) не отдаётся. */
export async function readSessions(products: Visibility): Promise<SessionsView> {
  const mine = (await stored()).filter((p) => canSee(products, p.slug))
  if (!mine.length) return {}
  const at = mine.map((p) => p.at).reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a))
  return { v: 1, at, products: mine.map(({ by: _by, ...p }) => p) }
}

/** ETag снимка актора: время отметки и видимость (у токенов разных продуктов разные тела). */
export function sessionsTag(view: SessionsView, products: Visibility): string {
  const vis = createHash('sha256').update(visibilityKey(products)).digest('hex').slice(0, 8)
  return `W/"sess-${view.at ? Date.parse(view.at).toString(36) : 'none'}-${vis}"`
}

/** Отметка Нерва: заменяет видимые токену продукты среза, невидимые отбрасываются; время ставит сервер — часам Mac
 *  не верим. Ответ — время и принятые продукты (пусто — токен не видит ни одного: Нерв сообщит сбой).
 *  Чтение-изменение-запись идёт цепочкой: одновременные срезы двух продуктов иначе теряли один из них. */
let writeChain: Promise<unknown> = Promise.resolve()
export function writeSessions(feed: SessionsFeed, by: string, products: Visibility, now = new Date()) {
  const at = now.toISOString(), who = by.slice(0, SESSION_MAX)
  const run = writeChain.then(async () => {
    const fresh = feed.products.filter((p) => canSee(products, p.slug))
    const took = new Set(fresh.map((p) => p.slug))
    const kept = (await stored()).filter((p) => !took.has(p.slug) && now.getTime() - Date.parse(p.at) < KEEP_MS)
    const next = [...kept, ...fresh.map((p) => ({ ...p, at, by: who }))].sort((a, b) => a.slug.localeCompare(b.slug)).slice(0, 8)
    await writeSetting(KEY, { v: 1, products: next })
    return { at, products: [...took] }
  })
  writeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
