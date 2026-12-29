/**
 * API очереди задач: /api/oq/v1. Документы в формате базы артефакта (страница /queue, агенты, бот),
 * журнал, мёрж и деплой. Доступ — токен очереди или сессия владельца консоли (server/queue/auth.ts).
 */
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { upgradeWebSocket } from '@hono/node-server'
import { z } from 'zod'
import { apiError } from '../http-types'
import { parseBody } from '../lib/validate'
import { requireQueueActor, requireScope, type QueueEnv } from '../queue/auth'
import { subscribeQueue } from '../queue/events'
import { mergeInfo, mergeItem, redeploy } from '../queue/github'
import { beatProduct, beatRelay, readRelay, relayBeatSchema } from '../queue/relay'
import { acceptNotify, notifySchema } from '../queue/notify'
import { throttleNotify, throttleWrite, writeCounted } from '../queue/throttle'
import { beatTeam, readTeam, readTeamCloud, setTeamCloud, teamBeatSchema, teamCloudSchema } from '../queue/team'
import { readSessions, sessionsFeedSchema, sessionsTag, writeSessions } from '../queue/sessions'
import { filesRoutes } from './queue-files'
import { bearerToken, rustReadEnabled, rustRpc, rustWriteEnabled } from '../queue/rust-proxy'
import { etagMatches } from '../queue/etag'
import { acceptsGzip, GZIP_MIN_BYTES, gzipJson, gzipListOnce } from '../queue/list-gzip'
import { collectionTag, listDocs, listOpenItems, openItemsTag, type DocList } from '../queue/list'
import { changesSince, CURSOR, cursorEpoch, eventCursor, listsWithCursor } from '../queue/changes'
import { changesPage } from '../queue/changes-pages'
import { changeItemProduct, changeWorkProduct } from '../queue/product-change'
import { historyQuery, historyReplyBody } from '../queue/history-view'
import { recentPrs } from '../queue/prs'
import { canSee, DEFAULT_PRODUCT, listProducts, PRODUCT_BOARDS, PRODUCT_SLUG, visibilityKey, type Visibility } from '../queue/products'
import { COLLECTIONS, SESSION_MAX, deleteDoc, docHistory, getDoc, isCollection, writeDoc, type Collection } from '../queue/store'

const writeSchema = z.object({
  data: z.record(z.string(), z.unknown()),
  ifVersion: z.number().int().nonnegative().optional(),
  ifAnswerAt: z.string().max(40).optional(),
  /** Входящее: перехват захвата у названной сессии (наследник) и отпуск своего захвата (queue/store.ts). */
  takeover: z.string().min(1).max(SESSION_MAX).optional(),
  release: z.boolean().optional(),
})
const mergeSchema = z.object({ sha: z.string(), version: z.number().int().nonnegative().optional() })
const productChangeSchema = z.object({ to: z.string().regex(PRODUCT_SLUG), reason: z.string().max(500).optional() })

function withProductFilter(products: Visibility, slug: string | undefined): Visibility {
  if (slug === undefined || slug === '') return products
  return PRODUCT_SLUG.test(slug) && canSee(products, slug) ? [slug] : []
}


function collectionOf(raw: string): Collection {
  if (!isCollection(raw)) throw apiError(404, 'Нет такой коллекции: checks, items, work')
  return raw
}

export const queueRoutes = new Hono<QueueEnv>()
queueRoutes.use('*', requireQueueActor)

/**
 * Живые события очереди (docs/specs/queue-rust.md, фаза 2): страница /queue слушает WebSocket вместо опроса раз в 4 с,
 * бот — тот же канал. Авторизация та же, что у API: токен очереди (Bearer или ?token=) либо сессия владельца.
 * Сервер шлёт `queue.ready` сразу после подключения и `queue.changed` на каждую запись oqWrite (server/queue/events.ts).
 */
queueRoutes.get(
  '/ws',
  upgradeWebSocket((c) => {
    const actor = c.get('oqActor')
    let unsubscribe: (() => void) | null = null
    let open = true
    const send = (ws: { send: (data: string) => void }, body: unknown) => {
      if (!open) return
      try {
        ws.send(JSON.stringify(body))
      } catch {
        // клиент уже отвалился; отписку сделает onClose
      }
    }
    return {
      onOpen(_evt, ws) {
        send(ws, { jsonrpc: '2.0', method: 'queue.ready', params: { actor: actor.name, products: actor.products } })
        unsubscribe = subscribeQueue((event) => {
          send(ws, { jsonrpc: '2.0', method: 'queue.changed', params: event })
        })
      },
      onMessage(evt, ws) {
        if (typeof evt.data !== 'string') return
        let msg: { method?: string; id?: unknown }
        try {
          msg = JSON.parse(evt.data) as { method?: string; id?: unknown }
        } catch {
          return
        }
        if (msg?.method === 'queue.ping') send(ws, { jsonrpc: '2.0', id: msg.id ?? null, result: { pong: true } })
      },
      onClose() {
        open = false
        unsubscribe?.()
        unsubscribe = null
      },
      onError() {
        open = false
        unsubscribe?.()
        unsubscribe = null
      },
    }
  }),
)

// Области — и на маршруте, и в хранилище (server/queue/store.ts): одна проверка не держится на другой.
/** Обрезка потолком — полями рядом с docs и только когда она была: без обрезки JSON прежний, только { docs }. */
const listBody = ({ docs, capped }: DocList) => (capped ? { docs, truncated: true, total: capped.total, limit: capped.limit } : { docs })

/**
 * Список с тегом: совпал If-None-Match — 304; иначе JSON, сжатый один раз на тег (queue/list-gzip.ts), если клиент
 * принимает gzip. 304 и 200 несут одни ETag и Vary (RFC 9110 §15.4.5).
 * BREACH: в теле списка нет секретов, CSRF — заголовок, а не токен в теле.
 */
async function listResponse(c: Context<QueueEnv>, key: string, tag: string, build: () => Promise<unknown>) {
  const headers = { ETag: tag, Vary: 'Accept-Encoding' }
  if (etagMatches(c.req.header('if-none-match'), tag)) return c.body(null, 304, headers)
  if (!acceptsGzip(c.req.header('accept-encoding'))) return c.json(await build(), 200, headers)
  const gz = gzipListOnce(key, tag, build)
  return c.body(await gz.body, 200, { ETag: gz.tag, Vary: 'Accept-Encoding', 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
}

queueRoutes.get('/db/:col', requireScope('read', 'agent'), async (c) => {
  const col = collectionOf(c.req.param('col'))
  const rawSince = c.req.query('since')
  const since = rawSince === undefined ? undefined : Number(rawSince)
  if (since !== undefined && (!Number.isInteger(since) || since < 0)) throw apiError(400, 'since — время в миллисекундах')
  // Постепенный перевод на Rust: чтение по токену, если OQ_RUST_PROXY=read|all (?open=1 остаётся в Node).
  const rustToken = bearerToken(c.req.header('authorization'))
  if (rustToken && rustReadEnabled() && c.req.query('open') !== '1' && since === undefined) {
    const result = (await rustRpc(rustToken, 'queue.list', { collection: col })) as { docs?: Array<{ product?: string }> } | null
    const product = c.req.query('product')
    const docs = (result?.docs ?? []).filter((d) => !product || d.product === product)
    return c.json({ docs })
  }
  // ?open=1 — только открытые владельцу пункты, по тому же правилу, что на странице (MCP oq_list open_only). Ответ
  // зависит и от checks — ETag по обеим коллекциям; open: true — сервер фильтр применил (старый сервер параметр не знает).
  // Ключ кэша сжатого тела — с видимостью: у токенов разных продуктов разные списки. ?product=<slug> — только этот
  // продукт из видимых (фильтр владельца, параметр product у MCP); невидимый — пустой список, как несуществующий.
  const products = withProductFilter(c.get('oqActor').products, c.req.query('product'))
  const vis = visibilityKey(products)
  if (col === 'items' && c.req.query('open') === '1') {
    return listResponse(c, `items?open=1|${vis}`, await openItemsTag(products), async () => ({ ...listBody(await listOpenItems(products)), open: true }))
  }
  // ?since=<мс> — только документы, обновлённые не раньше этого времени: окно владельца (7 дней) вместо всей коллекции.
  const fullTag = await collectionTag(col, products)
  const tag = since === undefined ? fullTag : fullTag.replace(/"$/, `|since=${since}"`)
  const key = since === undefined ? `${col}|${vis}` : `${col}|${vis}|since=${since}`
  return listResponse(c, key, tag, async () => listBody(await listDocs(col, products, since)))
})

/** ?col=items,checks — коллекции дельты; без параметра — все. Порядок — как в COLLECTIONS (ключ кэша один). */
function collectionsOf(raw: string | undefined): Collection[] {
  if (raw === undefined || raw === '') return [...COLLECTIONS]
  const want = raw.split(',').map((s) => s.trim())
  for (const s of want) collectionOf(s)
  return COLLECTIONS.filter((col) => want.includes(col))
}

const noStore = { 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' }

/** Ответ дельты и страницы: не кэшируется, от GZIP_MIN_BYTES сжимается, если клиент принимает gzip. */
async function noStoreJson(c: Context<QueueEnv>, body: unknown) {
  const json = JSON.stringify(body)
  if (json.length < GZIP_MIN_BYTES || !acceptsGzip(c.req.header('accept-encoding'))) {
    return c.body(json, 200, { ...noStore, 'Content-Type': 'application/json' })
  }
  return c.body(await gzipJson(json), 200, { ...noStore, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
}

/** Курсор или страница не годятся — 410, клиент начинает с полного списка. Строка лога: шторм 410 виден в логах. */
function resyncResponse(c: Context<QueueEnv>, reason: string) {
  console.warn(`[oq-changes] 410 ${c.get('oqActor').name}: ${reason}`)
  return c.json({ resync: true, reason }, 410, noStore)
}

/**
 * Дельта очереди (OPS-50, queue/changes.ts). Без since — полные списки и курсор (full: true): тело сжимается один раз
 * на набор тегов, как у списка, но без ETag — 304 не вернул бы курсор. ?since=<курсор> — по каждой коллекции
 * изменённые документы и удалённые id, новый курсор; курсор не годится — 410, клиент берёт полный список. ?product= —
 * как у списка. Прежний GET /db/:col не меняется.
 * ?paged=1 — тот же полный список по страницам (OPS-22, queue/changes-pages.ts): next — токен следующей страницы
 * (?page=<next> с теми же col и product), нет next — последняя; документы коллекции склеиваются по порядку страниц.
 */
queueRoutes.get('/changes', requireScope('read', 'agent'), async (c) => {
  const cols = collectionsOf(c.req.query('col'))
  const products = withProductFilter(c.get('oqActor').products, c.req.query('product'))
  const since = c.req.query('since')
  const page = c.req.query('page')
  const paged = c.req.query('paged')
  if (paged !== undefined && paged !== '1') throw apiError(400, 'paged=1 — полный список по страницам')
  if (page !== undefined || paged !== undefined) {
    if (since !== undefined) throw apiError(400, 'since — дельта, paged/page — полный список: одно из двух')
    const out = await changesPage(cols, products, page)
    if ('resync' in out) return resyncResponse(c, out.resync)
    const collections = Object.fromEntries(Object.entries(out.lists).map(([col, list]) => [col, listBody(list)]))
    return noStoreJson(c, { full: true, cursor: out.cursor, collections, ...(out.next ? { next: out.next } : {}) })
  }
  if (since === undefined) {
    const build = async () => {
      const { cursor, lists } = await listsWithCursor(cols, products)
      return { full: true, cursor, collections: Object.fromEntries(cols.map((col) => [col, listBody(lists[col]!)])) }
    }
    if (!acceptsGzip(c.req.header('accept-encoding'))) return c.json(await build(), 200, noStore)
    // Тег — теги видимых коллекций, текущий курсор журнала и поколение базы: тело несёт общий курсор, и без них в теге
    // кэш отдавал бы старый курсор после событий чужих продуктов или новой миграции — 410 по кругу (queue/changes.ts).
    const tags = [...(await Promise.all(cols.map((col) => collectionTag(col, products)))), String(await eventCursor()), await cursorEpoch()].join(',')
    const gz = gzipListOnce(`changes:${cols.join(',')}|${visibilityKey(products)}`, tags, build)
    return c.body(await gz.body, 200, { ...noStore, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
  }
  if (!CURSOR.test(since)) throw apiError(400, 'since — курсор из прошлого ответа /changes')
  const out = await changesSince(cols, products, since)
  if ('resync' in out) return resyncResponse(c, out.resync)
  return noStoreJson(c, out)
})

/** Продукт пункта меняет владелец (страница, бот): пункт и ответ — одной транзакцией (queue/product-change.ts). */
queueRoutes.post('/items/:id/product', requireScope('owner'), async (c) => {
  const actor = c.get('oqActor')
  return writeCounted(actor.name, async () => {
    const body = await parseBody(c, productChangeSchema)
    return c.json(await changeItemProduct(actor, c.req.param('id'), body.to, body.reason ?? ''))
  })
})

/** Продукт строки «Хода работ» меняет владелец (TB-28, §5.4) — до копии чинит перекос `w-taibe-*`. */
queueRoutes.post('/work/:id/product', requireScope('owner'), async (c) => {
  const actor = c.get('oqActor')
  return writeCounted(actor.name, async () => {
    const body = await parseBody(c, productChangeSchema)
    return c.json(await changeWorkProduct(actor, c.req.param('id'), body.to, body.reason ?? ''))
  })
})

/**
 * Продукты, которые видит актор: метка и фильтр страницы, параметр product у MCP. boards — пространства t-boards продукта:
 * по ним страница относит строки «Хода работ» к продукту (product-boards.ts); default — продукт строк без столбца product,
 * его доска пишет сводку карточек в прежний work/cards-stats (infra/ai-council/cards_stats.py).
 */
queueRoutes.get('/products', requireScope('read', 'agent'), async (c) => {
  const products = c.get('oqActor').products
  return c.json({
    default: DEFAULT_PRODUCT,
    products: (await listProducts())
      .filter((p) => canSee(products, p.slug))
      .map((p) => ({ ...p, boards: [...(PRODUCT_BOARDS[p.slug] ?? [])] })),
  })
})

queueRoutes.get('/db/:col/:id', requireScope('read', 'agent'), async (c) => {
  const rustToken = bearerToken(c.req.header('authorization'))
  if (rustToken && rustReadEnabled()) {
    const doc = await rustRpc(rustToken, 'queue.get', { collection: collectionOf(c.req.param('col')), id: c.req.param('id') })
    if (!doc) throw apiError(404, 'Нет такого документа')
    return c.json(doc)
  }
  const doc = await getDoc(collectionOf(c.req.param('col')), c.req.param('id'), c.get('oqActor').products)
  if (!doc) throw apiError(404, 'Нет такого документа')
  return c.json(doc)
})

for (const [method, merge] of [['put', false], ['patch', true]] as const) {
  queueRoutes[method]('/db/:col/:id', requireScope('agent'), async (c) => {
    const actor = c.get('oqActor')
    const rustToken = bearerToken(c.req.header('authorization'))
    if (rustToken && rustWriteEnabled()) {
      const body = await parseBody(c, writeSchema)
      if (body.takeover === undefined && body.release === undefined) {
        const doc = await rustRpc(rustToken, merge ? 'queue.patch' : 'queue.put', {
          collection: collectionOf(c.req.param('col')),
          id: c.req.param('id'),
          data: body.data,
          ifVersion: body.ifVersion,
          ifAnswerAt: body.ifAnswerAt,
        })
        return c.json(doc)
      }
      const doc = await writeCounted(actor.name, () =>
        writeDoc(actor, collectionOf(c.req.param('col')), c.req.param('id'), body.data, {
          merge,
          ifVersion: body.ifVersion,
          ifAnswerAt: body.ifAnswerAt,
          takeover: body.takeover,
          release: body.release,
        }),
      )
      return c.json(doc)
    }
    // Отказ 4xx (409 версии, 403, 422) лимит записи не съедает — writeCounted (GLM-ревью #221).
    const doc = await writeCounted(actor.name, async () => {
      const body = await parseBody(c, writeSchema)
      return writeDoc(actor, collectionOf(c.req.param('col')), c.req.param('id'), body.data, {
        merge,
        ifVersion: body.ifVersion,
        ifAnswerAt: body.ifAnswerAt,
        takeover: body.takeover,
        release: body.release,
      })
    })
    return c.json(doc)
  })
}

queueRoutes.delete('/db/:col/:id', requireScope('owner'), async (c) => {
  const actor = c.get('oqActor')
  const rustToken = bearerToken(c.req.header('authorization'))
  if (rustToken && rustWriteEnabled()) {
    await rustRpc(rustToken, 'queue.delete', { collection: collectionOf(c.req.param('col')), id: c.req.param('id') })
    return c.json({ ok: true })
  }
  await writeCounted(actor.name, () => deleteDoc(actor, collectionOf(c.req.param('col')), c.req.param('id')))
  return c.json({ ok: true })
})

// История документа (queue/history-view.ts): ?limit= (без него — 50, как раньше), ?before= (next прошлого ответа),
// ?fields=meta (без снимков after).
queueRoutes.get('/history/:col/:id', requireScope('read', 'agent'), async (c) => {
  const q = historyQuery({ limit: c.req.query('limit'), before: c.req.query('before'), fields: c.req.query('fields') })
  const page = await docHistory(collectionOf(c.req.param('col')), c.req.param('id'), c.get('oqActor').products, q.limit, q.before)
  return c.json(historyReplyBody(page, q))
})

// Автопередача входящих сессии (queue/relay.ts): отметка процесса `server.mjs --relay` и состояние для страницы и бота.
// По продуктам (фаза 4a, OPS-51): актор видит сессии только своих продуктов и отмечается только за видимый продукт.
queueRoutes.get('/relay', requireScope('read', 'agent'), async (c) => c.json(await readRelay(c.get('oqActor').products)))
queueRoutes.put('/relay', requireScope('agent'), async (c) => {
  const actor = c.get('oqActor')
  throttleWrite(actor.name)
  const beat = await parseBody(c, relayBeatSchema)
  const product = beatProduct(actor.products, beat.product)
  // Чужой продукт или токен без продуктов — как несуществующее (404); свой, но не определить (несколько продуктов без
  // основного) — 422.
  const none = actor.products !== '*' && actor.products.length === 0
  if (!product) throw beat.product || none ? apiError(404, 'Нет автопередачи для продуктов токена') : apiError(422, 'Укажите product: токен видит несколько продуктов')
  // OPS-69, п. 4: владелец (`*`) отмечает только существующий продукт — иначе запись живёт 24 ч под выдуманным slug.
  if (actor.products === '*' && beat.product && !(await listProducts()).some((p) => p.slug === beat.product)) {
    throw apiError(404, `Нет такого продукта: ${beat.product}`)
  }
  return c.json(await beatRelay(beat, product, actor.products))
})

// Состояние команды ролей Mac (queue/team.ts, OPS-82): отметка сторожа Mac раз в 10 мин и кнопка «Роли» в шапке /queue.
queueRoutes.get('/team', requireScope('read', 'agent'), async (c) => c.json(await readTeam()))
queueRoutes.put('/team', requireScope('agent'), async (c) => {
  const actor = c.get('oqActor')
  throttleWrite(actor.name)
  return c.json(await beatTeam(await parseBody(c, teamBeatSchema), actor.name))
})
// Облачный лимит ролей (queue/team.ts): жёстко 0..8, пишет владелец из «Ролей», читает сторож Mac и страница.
queueRoutes.get('/team/cloud', requireScope('read', 'agent'), async (c) => c.json(await readTeamCloud()))
queueRoutes.put('/team/cloud', requireScope('agent'), async (c) => {
  const actor = c.get('oqActor')
  throttleWrite(actor.name)
  return c.json(await setTeamCloud((await parseBody(c, teamCloudSchema)).limit, actor.name))
})

// Сессии и агенты Mac (queue/sessions.ts, OPS-107): снимок Нерва и секция «Сессии» на /queue — она спрашивает, только
// пока раскрыта. Тег — время отметки и видимость: повтор до новой отметки — 304 без тела.
queueRoutes.get('/sessions', requireScope('read', 'agent'), async (c) => {
  const products = c.get('oqActor').products
  const view = await readSessions(products)
  return listResponse(c, `sessions|${visibilityKey(products)}`, sessionsTag(view, products), async () => view)
})
queueRoutes.put(
  '/sessions',
  requireScope('agent'),
  bodyLimit({
    maxSize: 64 * 1024,
    onError: () => {
      throw apiError(413, 'Слишком большой запрос')
    },
  }),
  async (c) => {
    const actor = c.get('oqActor')
    throttleWrite(actor.name)
    return c.json(await writeSessions(await parseBody(c, sessionsFeedSchema), actor.name, actor.products))
  },
)

// PR репозитория консоли для графика «Сколько PR ждали мёржа» (queue/prs.ts). Репозиторий — HR: токен без HR — 404.
// Тег — время сборки кэша: повторный опрос страницы до новой сборки — 304 без тела.
queueRoutes.get('/prs', requireScope('read', 'agent'), async (c) => {
  const list = await recentPrs(c.get('oqActor').products)
  if (!list) throw apiError(404, 'Нет PR для продуктов токена: репозиторий консоли — HR')
  return listResponse(c, 'prs', `W/"prs-${Date.parse(list.at).toString(36)}"`, async () => list)
})

queueRoutes.get('/merge/:itemId', requireScope('owner'), async (c) => c.json(await mergeInfo(c.req.param('itemId'))))

queueRoutes.post('/merge/:itemId', requireScope('owner'), async (c) => {
  const body = await parseBody(c, mergeSchema)
  return c.json(await mergeItem(c.get('oqActor'), c.req.param('itemId'), body.sha, body.version))
})

queueRoutes.post('/redeploy', requireScope('owner'), async (c) => c.json({ message: await redeploy(c.get('oqActor')) }))

// События 2FA от backend продукта (queue/notify.ts): токен notify (или owner), 30 в час на токен — до разбора
// тела, ответ 202 до доставки. Повтор login + event + минута — тоже 202, но без второго сообщения.
queueRoutes.post(
  '/notify',
  requireScope('notify'),
  async (c, next) => {
    throttleNotify(c.get('oqActor').name)
    await next()
  },
  bodyLimit({
    maxSize: 4096,
    onError: () => {
      throw apiError(413, 'Слишком большой запрос')
    },
  }),
  async (c) => {
    const body = await parseBody(c, notifySchema)
    const fresh = acceptNotify(body, c.get('oqActor').name)
    return c.json({ accepted: true, duplicate: !fresh }, 202)
  },
)

// Вложения входящих: загрузка — владелец, список — read/agent, содержимое — agent/owner (routes/queue-files.ts).
queueRoutes.route('/files', filesRoutes)
