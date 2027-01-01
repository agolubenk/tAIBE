/**
 * Документы очереди задач (checks · items · work) и правила записи — то, что в артефакте держалось
 * на дисциплине агентов, здесь проверяет сервер:
 *  - ответ владельца (done, choice, note, at) пишет только владелец; агент — только agentStatus/agentNote;
 *  - planEnd задачи агент сдвигает позже только по ответу владельца «перенести» и не позже названной в решении даты
 *    (dueRef, plan-end.ts); basePlanEnd и dueRefs ведёт сервер;
 *  - ifVersion — защита от одновременной правки (409 вместо молчаливой перезаписи).
 * Каждое изменение — строка журнала oq_events.
 */
import { createHash } from 'node:crypto'
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import { z } from 'zod'
import { oqDocs } from '../db/schema'
import { qDocs, qEvents, queueDb } from './qstore'
import { apiError } from '../http-types'
import { getEnv } from '../env'
import { OWNER_FIELDS, stampCheck } from './check-stamps'
import { assessGrilling } from './grilling'
import { idempotentItemData } from './item-cmd'
import { removeItemFiles } from './files/remove'
import { oqWrite, type OqWriter } from './oq-write'
import { guardPlanEnd, moveToUnseen } from './plan-end'
import { canSee, DEFAULT_PRODUCT, listProducts, namespaceOf, notFound, planNamespaceOf, productForNew, type Product, type Visibility } from './products'

export const COLLECTIONS = ['checks', 'items', 'work'] as const
export type Collection = (typeof COLLECTIONS)[number]
/** notify — только POST /notify (события 2FA от backend продукта): ни чтения, ни записи очереди. */
export type Scope = 'read' | 'agent' | 'owner' | 'notify'

export interface Actor {
  name: string
  scopes: Scope[]
  /** Какие продукты видит (queue/products.ts): запрос документов строится только с ней. */
  products: Visibility
}

export interface Doc {
  id: string
  data: Record<string, unknown>
  version: number
  updatedAt: number
  /** Время создания документа (мс): не меняется при правке — порядок пунктов страницы /queue «от старых к новым». */
  createdAt: number
  /** Продукт документа — рядом с data, не в ней: продукт в data запрещён, меняется только отдельным запросом. */
  product: string
}

export const DOC_ID = /^[A-Za-z0-9_.~:@+-]{1,80}$/
const MAX_DOC_BYTES = 96 * 1024
const AGENT_STATUSES = ['taken', 'doing', 'blocked', 'done', 'planned'] as const

const httpsLink = z.object({ href: z.string().regex(/^https:\/\/[^\s"<>]+$/).max(2000), text: z.string().max(200).optional() })
// Предел имени сессии: линия растёт на 5 символов за поколение (r.62u1 → r.62u1.ab12), 120 символов хватало на 23
// поколения, а роли уже за 27. 1000 — около 200 поколений; линия целиком, без хэша и хвоста — иначе наследника не узнать.
export const SESSION_MAX = 1000

// Входящее из Telegram (kind: 'inbox'): владелец переслал боту сообщение, бот уточнил тип и срочность кнопками.
// Ведёт агент-сессия: карточка t-boards или фикс; протокол — docs/specs/owner-queue.md «Входящие из Telegram».
export const INBOX_TYPES = ['bug', 'idea', 'task', 'alert'] as const
export const INBOX_URGENCIES = ['now', 'queue'] as const
export const INBOX_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const
export const INBOX_ORIGIN_KINDS = ['self', 'user', 'hidden', 'bot', 'chat', 'channel'] as const
const inboxSchema = z
  .object({
    type: z.enum(INBOX_TYPES),
    urgency: z.enum(INBOX_URGENCIES),
    severity: z.enum(INBOX_SEVERITIES).optional(),
    text: z.string().min(1).max(8000),
    // Подпись отправителя — для показа; доверять можно только originKind и forwarded (их ставит бот, не текст).
    origin: z.string().max(200).optional(),
    originKind: z.enum(INBOX_ORIGIN_KINDS),
    forwarded: z.boolean(),
    receivedAt: z.string().max(40),
    hasMedia: z.boolean().optional(),
    /** Сколько файлов создатель (бот, форма) собирается приложить: ready < expected — файлы ещё грузятся. */
    filesExpected: z.number().int().min(0).max(20).optional(),
    /** Файлы, которые не приняты, и почему — агент видит, а не гадает. */
    filesFailed: z.array(z.object({ name: z.string().max(200), reason: z.string().max(200) }).strict()).max(20).optional(),
  })
  .strict()
  .refine((d) => !d.severity || d.type === 'bug' || d.type === 'alert', { message: 'Важность (severity) — только у ошибки и алерта' })
// Формат пунктов — протокол «Для агентов» со страницы артефакта; лишние поля (pr, deploy и будущие) допускаются.
// Настоящий день календаря: 2026-13-01 и 2026-02-30 — не дата.
const realDay = (v: string): boolean => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDay, { message: 'дата календаря (YYYY-MM-DD)' })
// Диапазон или одна дата ответа владельца: from — начало/конкретная, to — конец/«до».
const answerDates = z.object({ from: day.optional(), to: day.optional() }).strict()
  .refine((d) => d.from !== undefined || d.to !== undefined, { message: 'dates — хотя бы одна дата' })
  .refine((d) => !d.from || !d.to || d.from <= d.to, { message: 'dates: «от» не позже «до»' })
const decisionOptionSchema = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), label: z.string().max(300), hint: z.string().max(300).optional() })
const grillingSchema = z.object({
  questions: z.array(z.object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
    title: z.string().min(1).max(500),
    hint: z.string().max(500).optional(),
    options: z.array(decisionOptionSchema).min(1).max(8),
  }).strict()).min(1).max(10),
  conflicts: z.array(z.object({
    a: z.object({ q: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), option: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional() }).strict(),
    b: z.object({ q: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), option: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional() }).strict(),
    message: z.string().max(500).optional(),
  }).strict()).max(20).optional(),
}).strict()
const itemSchema = z
  .object({
    kind: z.enum(['decision', 'merge', 'server', 'check', 'inbox', 'prompt', 'permit']),
    title: z.string().min(1).max(300),
    body: z.string().max(12_000).optional(),
    after: z.string().max(12_000).optional(),
    cmd: z.string().max(8000).optional(),
    cmd2: z.string().max(8000).optional(),
    // Общая Base64-основа команд cmd и cmd2: в хранилище один раз, в ответах — как раньше (OPS-18, AC-2).
    b64: z.string().max(8000).optional(),
    field: z.string().max(120).optional(),
    placeholder: z.string().max(120).optional(),
    // Подписи и подсказки хранятся целиком, страница сама обрезает при показе (label 120, hint 60, метка 40).
    options: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), label: z.string().max(300), hint: z.string().max(300).optional() })).max(5).optional(),
    chips: z.array(z.array(z.string().max(200)).min(1).max(2)).max(8).optional(),
    // Снимок состояния пункта (kind: check): «ключ → значение» с тоном и подсказкой. Страница рисует таблицу и
    // метит снимок устаревшим, если at старше 12 часов (page-items.ts, stateHtml).
    state: z.object({
      at: z.string().max(40),
      rows: z.array(z.object({
        k: z.string().min(1).max(80),
        v: z.string().max(200),
        tone: z.enum(['ok', 'warn', 'bad']).optional(),
        hint: z.string().max(300).optional(),
      })).min(1).max(12),
    }).strict().optional(),
    // Шаги пункта: что делать; stepsDone — индексы уже сделанных шагов (страница показывает «N из M» и полоску).
    steps: z.array(z.string().min(1).max(300)).min(1).max(12).optional(),
    stepsDone: z.array(z.number().int().min(0).max(11)).max(12).optional(),
    links: z.array(httpsLink).max(40).optional(),
    // Grilling-карточка: заранее подготовленные прототипы и примеры. Страница открывает их в модальном окне с iframe.
    prototypes: z.array(httpsLink).max(20).optional(),
    grilling: grillingSchema.optional(),
    // Поле выбора дат у пункта: интервал (from и to), «до» (until) или конкретная дата (on).
    dates: z.object({ mode: z.enum(['range', 'until', 'on']), label: z.string().max(120).optional() }).strict().optional(),
    added: z.string().max(10).optional(),
    source: z.string().max(SESSION_MAX).optional(),
    archived: z.boolean().optional(),
    pr: z.number().int().positive().optional(),
    deploy: z.enum(['deploy', 'skip', 'none']).optional(),
    // Вердикт «Контроля»: голова и база PR. Без обоих полей кнопка «Влить» неактивна (queue/github.ts). Только
    // полный SHA — короткий молча не засчитался бы.
    sha: z.string().regex(/^[0-9a-f]{40}$/, 'sha — полный SHA головы PR (40 символов hex), одобренной «Контролем»').optional(),
    base: z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/, 'base — ветка-база PR, для которой дан вердикт (например main)').optional(),
    // Мёрж: репозиторий PR (чужой консоли — честный отказ, а не одноимённый PR), способ и заголовок коммита.
    repo: z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/, 'repo — репозиторий PR, owner/name').optional(),
    mergeMethod: z.enum(['merge', 'squash']).optional(),
    subject: z.string().min(1).max(300).regex(/^[^\r\n]+$/, 'subject — заголовок коммита одной строкой').optional(),
    // Мёрж: кто вливает — агент (сессия) или владелец. При executor: 'agent' кнопку «Влить» не показывают, а
    // POST /merge отказывает: двойного действия на проде не будет. Нет поля — владелец (как раньше).
    executor: z.enum(['agent', 'owner']).optional(),
    inbox: inboxSchema.optional(),
    // Решение о сроках d-…-due… (TB-112): дата переноса каждой строки из rows. Её видит владелец; позже неё агент
    // срок строки не сдвинет (plan-end.ts).
    moveTo: z.record(z.string().regex(DOC_ID), z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDay, { message: 'moveTo — дата календаря (YYYY-MM-DD)' }))
      .refine((m) => Object.keys(m).length <= 100, { message: 'moveTo — не больше 100 строк' }).optional(),
  })
  .passthrough()
  .refine((d) => (d.kind !== 'decision' && d.kind !== 'permit') || (d.options?.length ?? 0) > 0 || !!d.grilling, { message: 'У решения/разрешения должны быть варианты (options) или grilling' })
  .refine((d) => (d.kind === 'inbox') === (d.inbox !== undefined), { message: 'Поле inbox — у пункта kind: inbox, и только у него' })
  .superRefine((d, ctx) => {
    const unseen = moveToUnseen(d.moveTo, `${d.title}\n${d.body ?? ''}`)
    if (unseen) ctx.addIssue({ code: 'custom', path: ['moveTo', unseen.row], message: `впиши дату переноса строки ${unseen.row} в текст (${unseen.date.slice(8, 10)}.${unseen.date.slice(5, 7)} или ${unseen.date}): владелец видит текст, не moveTo` })
  })

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}/).max(30)
export const TRACK_COLOR = /^var\(--c[1-6]\)$/ // цвет направления — токен палитры: строка идёт в style страницы (OPS-72, page.html)
// Частичная правка задачи базового плана (WORK_SEED) накладывается по id — title и track необязательны.
const workSchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    track: z.string().max(40).optional(),
    status: z.string().max(20).optional(),
    who: z.string().max(20).optional(),
    session: z.string().max(SESSION_MAX).optional(),
    planStart: dateStr.optional(),
    planEnd: dateStr.optional(),
    basePlanEnd: dateStr.optional(),
    start: dateStr.optional(),
    end: dateStr.optional(),
    milestone: z.boolean().optional(),
    ver: z.string().max(10).optional(),
    note: z.string().max(600).optional(),
    link: z.string().regex(/^https:\/\/[^\s"<>]+$/).max(2000).optional(),
    linkText: z.string().max(200).optional(),
    order: z.number().optional(), color: z.string().regex(TRACK_COLOR, 'color — токен палитры var(--c1)…var(--c6)').optional(),
    archived: z.boolean().optional(),
  })
  .passthrough()

const checkSchema = z
  .object({
    done: z.boolean().optional(),
    choice: z.string().max(40).nullable().optional(),
    note: z.string().max(20_000).optional(),
    /** Уточнение владельцу без закрытия пункта: задача остаётся открытой, агент видит новый вопрос (MCP unread). */
    clarify: z.boolean().optional(),
    /** История уточнений: вопрос владельца и ответ сессии; после «Ознакомился» — свёрнутые прошлые пары. */
    clarifyLog: z
      .array(
        z.object({
          q: z.string().max(1500),
          qAt: z.string().max(40).optional(),
          a: z.string().max(1500).optional(),
          aAt: z.string().max(40).optional(),
          ackAt: z.string().max(40).optional(),
        }),
      )
      .max(10)
      .optional(),
    dates: answerDates.nullable().optional(),
    /** Важность пункта у владельца: сортирует очередь и «Приоритеты» на странице. */
    priority: z.enum(['urgent', 'high', 'medium', 'low']).optional(),
    at: z.string().max(40).optional(),
    agentStatus: z.enum(AGENT_STATUSES).optional(),
    agentNote: z.string().max(2000).optional(),
    // Какая сессия ведёт пункт (для входящих — захват, см. authorize) и когда агент писал в последний раз:
    // agentAt ставит сервер, присланное агентом значение перезаписывается.
    agentBy: z.string().max(SESSION_MAX).optional(),
    agentAt: z.string().max(40).optional(),
    // Серверные отметки (ревью «Контроля» #324, п. 4): когда сохранён ответ владельца и когда сессия перевела пункт
    // в blocked. Правило «ждёт вас снова» сравнивает их, а не часы устройства владельца с agentAt любой записи агента.
    ownerAt: z.string().max(40).optional(),
    blockedAt: z.string().max(40).optional(),
    answerCmdHash: z.string().max(80).optional(),
    cmdChangedAt: z.string().max(40).optional(),
    answers: z.record(z.string().max(60), z.object({ option: z.string().max(60).optional(), text: z.string().max(2000).optional() }).strict()).optional(),
    assessment: z.object({ ok: z.boolean(), issues: z.array(z.string().max(500)).max(20), summary: z.string().max(500), at: z.string().max(40) }).strict().optional(),
  })
  .strict()

/** Поля checks, которые ставит сервер (stampCheck): присланные значения не принимаются. */
const SERVER_CHECK_FIELDS = ['agentAt', 'ownerAt', 'blockedAt', 'answerCmdHash', 'cmdChangedAt'] as const

export { AGENT_FIELDS } from './check-stamps'

const SCHEMAS: Record<Collection, z.ZodTypeAny> = { checks: checkSchema, items: itemSchema, work: workSchema }

export function isCollection(v: string): v is Collection {
  return (COLLECTIONS as readonly string[]).includes(v)
}

const has = (a: Actor, s: Scope) => a.scopes.includes('owner') || a.scopes.includes(s)

const B64_REF = '{{b64}}'
const B64_RUN = /[A-Za-z0-9+/]{200,}={0,2}/g
const B64_MAX = 8000

/** Дубликат Base64 из cmd и cmd2 хранится один раз полем b64 (OPS-18, AC-2). */
export function packB64(data: Record<string, unknown>): Record<string, unknown> {
  const { cmd, cmd2 } = data
  if (typeof cmd !== 'string' || typeof cmd2 !== 'string') return data
  const shared = (cmd.match(B64_RUN) ?? []).filter((run) => cmd2.includes(run)).sort((a, b) => b.length - a.length)[0]
  if (!shared) return data
  return { ...data, b64: shared, cmd: cmd.split(shared).join(B64_REF), cmd2: cmd2.split(shared).join(B64_REF) }
}

/** Развёртка b64 обратно в cmd и cmd2: страница и бот видят прежние команды целиком. */
export function unpackB64(data: Record<string, unknown>): Record<string, unknown> {
  const b64 = data.b64
  if (typeof b64 !== 'string') return data
  const { b64: _b64, ...rest } = data
  if (b64.length > B64_MAX) return rest
  for (const key of ['cmd', 'cmd2']) {
    const value = rest[key]
    if (typeof value !== 'string') continue
    const parts = value.split(B64_REF)
    if (parts.length > 1 && value.length + (parts.length - 1) * (b64.length - B64_REF.length) <= B64_MAX) rest[key] = parts.join(b64)
  }
  return rest
}

/** Упаковка на запись — только при OQ_B64_PACK=1: в первом релизе tAIBE-образа выключена (откат на HR-образ). */
function packForStore(data: Record<string, unknown>): Record<string, unknown> {
  return getEnv().oqB64Pack ? packB64(data) : data
}

export function parseDoc(row: typeof oqDocs.$inferSelect): Doc {
  const data = JSON.parse(row.dataJson) as Record<string, unknown>
  return {
    id: row.id, data: row.collection === 'items' ? idempotentItemData(unpackB64(data)) : data, version: row.version,
    updatedAt: row.updatedAt.getTime(), createdAt: row.createdAt.getTime(), product: row.product,
  }
}

/** Документ в видимости актора; чужого продукта — null, как несуществующий. */
export async function getDoc(collection: Collection, id: string, products: Visibility): Promise<Doc | null> {
  const docs = qDocs()
  const row = await queueDb().query.oqDocs.findFirst({ where: and(eq(docs.collection, collection), eq(docs.id, id)) })
  return row && canSee(products, row.product) ? parseDoc(row) : null
}

/** Что именно меняется — для проверки прав по полям. */
function changedKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  return [...keys].filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
}

const CLAIMED = ['taken', 'doing']
// Захват входящего, у которого сессия не писала 12 ч, снимается: сессия могла закончиться, не отпустив пункт.

/** Отпечаток команд пункта для правила OPS-18 AC-3: правка cmd/cmd2/after после ответа владельца. */
function cmdFingerprint(data: Record<string, unknown>): string {
  const pick = (k: string) => (typeof data[k] === 'string' ? data[k] : '')
  return createHash('sha256').update(JSON.stringify([pick('cmd'), pick('cmd2'), pick('after')])).digest('hex')
}
export const CLAIM_TTL_MS = 12 * 3600_000
// Линия сессии (метка session из первого сообщения, eval/tools/spawn_session.sh, eval/tools/lineage.py): r и сегменты.
// Наследник — линия держателя плюс сегмент (r.62u1 → r.62u1.ab12): только он перехватывает захват, назвав держателя
// (takeover), и без ожидания — передача линии идёт минутами, а 12 ч блокировали входящие после каждой смены (OPS-35).
// Тишина держателя наследства не доказывает: живая сессия часами ждёт мёржа.
const LINE = /^r(\.[a-z0-9]+)+$/
const heirOf = (by: string, prevBy: string) => LINE.test(prevBy) && LINE.test(by) && by.startsWith(`${prevBy}.`)

interface WriteContext {
  /** checks/<id> относится к входящему (items/<id> с kind: inbox) — на него действует захват сессией. */
  inbox: boolean
  /** Серверный пункт (kind: server): захват сессией, как у входящего, но блокировка захват снимает (OPS-18 AC-5). */
  server: boolean
  now: number
  /** Имя держателя, у которого сессия перехватывает захват (наследник линии). */
  takeover?: string
  /** Держатель отпускает свой захват (уходя без наследника): пункт может взять названная им живая сессия. */
  release?: boolean
}

function authorize(actor: Actor, collection: Collection, before: Record<string, unknown> | null, after: Record<string, unknown>, incoming: Record<string, unknown>, ctx: WriteContext): void {
  // Любая запись — только agent или owner: токен «только чтение» не создаёт и не трогает документы, даже пустой правкой.
  if (!has(actor, 'agent')) throw apiError(403, 'Нужна область agent')
  const owner = actor.scopes.includes('owner')
  if (collection === 'checks') {
    const changed = changedKeys(before ?? {}, after)
    const ownerChange = changed.some((k) => (OWNER_FIELDS as readonly string[]).includes(k))
    if (ownerChange && !owner) throw apiError(403, 'Ответ владельца (done, choice, note, at) меняет только владелец; агенту — agentStatus и agentNote')
    // Захват входящего сессией (кооперативный: имя присылает сама сессия — docs/specs/owner-queue.md). Пока пункт не
    // «сделано» и сессия писала в него за последние 12 ч, статус и заметку меняет только она — иначе другая сессия
    // сняла бы захват через planned/blocked/done и взяла пункт. У серверных пунктов (kind: server) — то же (OPS-18 AC-5),
    // но blocked захват снимает: пункт снова свободен для ответа владельца. Обычные пункты (d-/m-/c-) сессии ведут
    // совместно, в том числе старым MCP без session: на них захват не действует.
    if (!owner && (ctx.inbox || ctx.server)) {
      const by = typeof incoming.agentBy === 'string' ? incoming.agentBy : ''
      const prevBy = typeof before?.agentBy === 'string' ? before.agentBy : ''
      const since = typeof before?.agentAt === 'string' ? Date.parse(before.agentAt) : Number.NaN
      // Без времени записи агента (импорт выгрузки, документы до agentAt) захвата нет: иначе пункт держался бы вечно.
      const released = before?.agentStatus === 'done' || (ctx.server && before?.agentStatus === 'blocked')
      const held = !!prevBy && !!before && before.agentStatus !== undefined && !released && !Number.isNaN(since) && !(ctx.now - since > CLAIM_TTL_MS)
      // Защита от случайного перехвата, а не от враждебной сессии: имя называет сама сессия, токен общий.
      // Отпустить — только своё: и занятый, и уже не удерживаемый пункт (подпись agentBy — кто вёл пункт, её не стирают).
      // Своё — и захват предка по линии (OPS-55): r.0afd взял, r.0afd.8pa4 уходит без наследника — иначе пункт застревал,
      // а назваться предком сессии не даёт merge-guard («session — только своя линия»).
      const lineHeir = !!prevBy && by !== prevBy && heirOf(by, prevBy)
      if (ctx.release && prevBy && by !== prevBy && !lineHeir) {
        throw apiError(409, `Отпустить захват может только ${prevBy} или наследник его линии — пункт вела эта сессия`)
      }
      // Наследник проходит удерживаемый захват, назвав держателя (takeover) или отпуская его (release).
      const heir = held && lineHeir
      if (held && by !== prevBy && !(heir && (ctx.takeover === prevBy || ctx.release))) {
        throw apiError(409, !by
          ? `Пункт ведёт ${prevBy}. Если это вы — передайте session (свою линию, а без линии — имя сессии)`
          : heir
            ? `Пункт ведёт ${prevBy} — ваша линия его наследник: передайте takeover: «${prevBy}» (старый MCP поле не знает — переподключите /mcp)`
            : `Пункт уже ведёт ${prevBy} — возьмите другой или договоритесь с этой сессией. Если это вы под прежним именем — передайте session: «${prevBy}» как есть`)
      }
      if (!by && CLAIMED.includes(String(incoming.agentStatus))) {
        throw apiError(422, 'Входящее берут с session — своя линия r.<…>, а без линии — имя сессии (oq_agent_status). Старый MCP без session: переподключите /mcp')
      }
    }
    return
  }
  // Входящее из Telegram создаёт и меняет только владелец (бот): иначе агент мог бы выдать свой текст за слова владельца.
  if (collection === 'items' && (after.kind === 'inbox' || before?.kind === 'inbox') && !owner) {
    throw apiError(403, 'Входящие (kind: inbox) пишет только владелец через бота; агенту — свой статус в checks (oq_agent_status)')
  }
}

export interface WriteOptions {
  /** true — слить с текущим документом (update), false — заменить (set). */
  merge: boolean
  ifVersion?: number
  /**
   * Ответ владельца в checks: `at` ответа, от которого начата правка ('' — ответа не было). Сохранён другой ответ —
   * 409, чтобы повтор старой правки (вкладка бота, заснувший телефон) не перезаписал новый (ревью #324, п. 1).
   */
  ifAnswerAt?: string
  /** Входящее: линия держателя захвата, у которого его перехватывает наследник по линии (heirOf). */
  takeover?: string
  /** Входящее: держатель отпускает свой захват — agentBy снимается, пункт может взять названная им живая сессия. */
  release?: boolean
}

export async function writeDoc(actor: Actor, collection: Collection, id: string, data: Record<string, unknown>, opts: WriteOptions): Promise<Doc> {
  // Справочник продуктов — до транзакции: внутри неё все чтения только через w (см. productForNew).
  const all = await listProducts()
  return oqWrite((w) => writeDocIn(w, actor, collection, id, data, opts, all))
}

/** Запись документа внутри уже открытой транзакции oqWrite: мёрж (queue/github.ts) пишет ответ и событие одной. */
export async function writeDocIn(
  w: OqWriter,
  actor: Actor,
  collection: Collection,
  id: string,
  data: Record<string, unknown>,
  opts: WriteOptions,
  all: readonly Product[],
): Promise<Doc> {
  if (!DOC_ID.test(id)) throw apiError(422, 'Недопустимый id документа')
  // Пустая правка (GLM-ревью #221): нечего менять — без вставки пустого документа и без роста версии. Серверные поля
  // checks (agentAt, ownerAt, blockedAt) агенту не в счёт: его значения не принимаются (владелец их ставит). release —
  // сам по себе правка. Токен без области agent — дальше, к отказу 403 в authorize: области проверяются первыми.
  const serverOnly = (k: string) => collection === 'checks' && !actor.scopes.includes('owner') && (SERVER_CHECK_FIELDS as readonly string[]).includes(k)
  if (has(actor, 'agent') && opts.merge && !opts.release && !Object.keys(data).some((k) => !serverOnly(k))) {
    throw apiError(422, 'Пустая правка: нет полей — нечего записывать')
  }
  // Имя сессии — не пустое; проверяется присланное, а не сохранённое: старый документ с пустым именем не блокирует ответ.
  if (collection === 'checks' && 'agentBy' in data && !(typeof data.agentBy === 'string' && /\S/.test(data.agentBy))) {
    throw apiError(422, 'agentBy — линия сессии r.<…> (или её имя), не пустое')
  }
  const row = await w.doc(collection, id)
  // Чужой продукт — 404 до любых других проверок: ни версия, ни права по полям не раскрывают, что документ есть.
  if (row && !canSee(actor.products, row.product)) notFound(actor.products, all)
  // Пункт items/<id> для checks: продукт ответа — продукт пункта; входящее ли это — для захвата сессией.
  const itemRow = collection === 'checks' ? await w.doc('items', id) : undefined
  if (itemRow && !canSee(actor.products, itemRow.product)) notFound(actor.products, all)
  // Новый пункт при уже существующем ответе (пункт удалили и создают заново) — продукт ответа: пара не расходится.
  const checkRow = collection === 'items' ? await w.doc('checks', id) : undefined
  if (checkRow && !canSee(actor.products, checkRow.product)) notFound(actor.products, all)
  const product = productOf(actor, id, row, itemRow ?? checkRow, all)
  const before = row ? (JSON.parse(row.dataJson) as Record<string, unknown>) : null
  // Продукт — столбец, не поле data. Документ, где поле осталось с прежних времён (passthrough), полный PUT его копией
  // не ломает: отказ — только новому или изменённому полю.
  if ('product' in data && JSON.stringify(data.product) !== JSON.stringify(before?.product)) {
    throw apiError(422, 'product — не поле документа: продукт нового пункта — пространство его id')
  }
  if (opts.ifVersion !== undefined && (row?.version ?? 0) !== opts.ifVersion) {
    throw apiError(409, `Документ изменился (версия ${row?.version ?? 0}, у вас ${opts.ifVersion}) — перечитайте и повторите`)
  }
  const owner = actor.scopes.includes('owner')
  // Агент по checks — только слиянием своих полей: set затёр бы ответ владельца.
  if (collection === 'checks' && !opts.merge && !owner) throw apiError(403, 'Агенту по checks — только update полей agentStatus/agentNote')
  if (collection === 'checks' && owner && opts.ifAnswerAt !== undefined) {
    const stored = typeof before?.at === 'string' ? before.at : ''
    if (stored !== opts.ifAnswerAt) {
      throw apiError(409, 'Ответ уже изменён в другом месте (другая вкладка, телефон или бот) — показан сохранённый')
    }
  }
  const logicalItem = collection === 'items'
  const incoming = logicalItem ? (({ b64: _b64, ...rest }) => rest)(data) : data
  const base = opts.merge ? (logicalItem && before ? unpackB64(before) : before ?? {}) : {}
  const merged: Record<string, unknown> = opts.merge ? { ...base, ...incoming } : { ...incoming }
  for (const [k, v] of Object.entries(merged)) if (v === null && collection !== 'checks') delete merged[k]
  const at = w.now
  if (collection === 'checks') {
    for (const k of ['answerCmdHash', 'cmdChangedAt'] as const) {
      if (before && k in before) merged[k] = before[k]
      else delete merged[k]
    }
    stampCheck(merged, before, data, { owner, merge: opts.merge, at: at.toISOString() })
  }
  // AC-3 OPS-18: ответ владельца запоминает отпечаток cmd/cmd2/after пункта; их правка после ответа снова
  // открывает пункт владельцу (open-rule.ts, changedAt > ownerAt).
  const itemData = itemRow ? (JSON.parse(itemRow.dataJson) as Record<string, unknown>) : null
  // Grilling: оценка согласованности считается сервером после ответа владельца, а не приходит от страницы.
  if (collection === 'checks' && owner && itemData && (itemData as { grilling?: unknown }).grilling && merged.answers && typeof merged.answers === 'object') {
    merged.assessment = assessGrilling((itemData as { grilling?: unknown }).grilling, merged.answers, at.toISOString())
  }
  if (collection === 'checks' && owner && itemData && OWNER_FIELDS.some((k) => k in data)) {
    merged.answerCmdHash = cmdFingerprint(idempotentItemData(unpackB64(itemData)))
    delete merged.cmdChangedAt
  }
  // Входящее ли это — по пункту items/<id>: захват сессией действует только на входящие.
  const inboxItem = !!itemData && itemData.kind === 'inbox'
  const serverItem = !!itemData && itemData.kind === 'server'
  const inbox = !owner && inboxItem
  // Отпуск — только у входящих: у обычных пунктов захвата нет, а agentBy — подпись, кто вёл пункт; без проверки
  // держателя (она — только у входящих) любая сессия стирала бы чужую подпись.
  if (collection === 'checks' && opts.release && !itemRow) throw apiError(404, `Нет пункта items/${id}: отпускать нечего`)
  if (collection === 'checks' && opts.release && !inboxItem) {
    throw apiError(422, 'release — только у входящих (kind: inbox): у других пунктов захвата нет. Статус и заметка не сохранены — повторите без release')
  }
  // Отпуск снимает только держателя: статус и заметка («передано <сессия>») остаются — страница и бот показывают, кому
  // передано; пункт берёт названная живая сессия. Автопередача сама его не предложит: у него есть статус.
  if (collection === 'checks' && opts.release) delete merged.agentBy
  if (collection === 'work' && !owner) {
    await guardPlanEnd(id, before, merged, (c, docId) => w.doc(c, docId), (r) => canSee(actor.products, r.product))
  } else if (collection === 'work') {
    delete merged.dueRef
  }
  const parsed = SCHEMAS[collection].safeParse(collection === 'items' ? idempotentItemData(merged) : merged)
  if (!parsed.success) throw apiError(422, `Неверный документ: ${parsed.error.issues.map((i) => `${i.path.join('.') || '—'}: ${i.message}`).join('; ').slice(0, 400)}`)
  const stored = collection === 'items' ? packForStore(parsed.data as Record<string, unknown>) : parsed.data
  const json = JSON.stringify(stored)
  if (Buffer.byteLength(json) > MAX_DOC_BYTES) throw apiError(422, `Документ больше ${MAX_DOC_BYTES / 1024} КБ`)
  authorize(actor, collection, before, parsed.data as Record<string, unknown>, data, { inbox, server: !owner && serverItem, now: at.getTime(), takeover: opts.takeover, release: opts.release })
  const version = (row?.version ?? 0) + 1
  if (row) await w.updateDoc(collection, id, { dataJson: json, version, updatedBy: actor.name })
  else await w.insertDoc({ collection, id, dataJson: json, version, updatedBy: actor.name, product })
  await w.event({ actor: actor.name, collection, docId: id, action: opts.merge ? 'update' : 'set', beforeJson: row?.dataJson ?? null, afterJson: json, product })
  // OPS-18 AC-3: команды пункта изменились после ответа владельца — отмечаем в checks, правило само вернёт пункт
  // в открытые с меткой «ждёт вас снова».
  if (collection === 'items' && checkRow) {
    const checkData = JSON.parse(checkRow.dataJson) as Record<string, unknown>
    if (typeof checkData.ownerAt === 'string' && typeof checkData.answerCmdHash === 'string') {
      const nextHash = cmdFingerprint(idempotentItemData(unpackB64(parsed.data as Record<string, unknown>)))
      if (nextHash !== checkData.answerCmdHash) {
        const nextCheck = { ...checkData, answerCmdHash: nextHash, cmdChangedAt: at.toISOString() }
        const nextJson = JSON.stringify(nextCheck)
        const nextVersion = (checkRow.version ?? 0) + 1
        await w.updateDoc('checks', id, { dataJson: nextJson, version: nextVersion, updatedBy: actor.name })
        await w.event({ actor: actor.name, collection: 'checks', docId: id, action: 'update', beforeJson: checkRow.dataJson, afterJson: nextJson, product: checkRow.product })
      }
    }
  }
  return { id, data: collection === 'items' ? unpackB64(stored as Record<string, unknown>) : parsed.data as Record<string, unknown>, version, updatedAt: at.getTime(), createdAt: (row?.createdAt ?? at).getTime(), product }
}

type Row = typeof oqDocs.$inferSelect

/**
 * Продукт записи: у существующего документа — его строки; у нового документа пары пункт–ответ — продукт второй половины
 * пары (`pair`); иначе — пространство id (queue/products.ts).
 */
function productOf(actor: Actor, id: string, row: Row | undefined, pair: Row | undefined, all: readonly Product[]): string {
  if (row) {
    if (pair && pair.product !== row.product) throw apiError(409, `Ответ и пункт в разных продуктах (${row.product}, ${pair.product})`)
    return row.product
  }
  return pair ? pair.product : productForNew(actor.products, id, all)
}

export async function deleteDoc(actor: Actor, collection: Collection, id: string): Promise<void> {
  if (!actor.scopes.includes('owner')) throw apiError(403, 'Удаляет только владелец; агенту — archived: true')
  // Документ и событие — одной транзакцией: дельта /changes (queue/changes.ts) узнаёт об удалении только по событию.
  // Строка читается в той же транзакции: событие несёт тело, которое удалено, а не прочитанное до чужой правки.
  await oqWrite(async (w) => {
    const row = await w.doc(collection, id)
    if (!row || !canSee(actor.products, row.product)) throw apiError(404, 'Нет такого документа')
    await w.deleteDoc(collection, id)
    await w.event({ actor: actor.name, collection, docId: id, action: 'delete', beforeJson: row.dataJson, product: row.product })
    if (collection === 'items') {
      const check = await w.doc('checks', id)
      if (check) {
        const data = JSON.parse(check.dataJson) as Record<string, unknown>
        if ('cmdChangedAt' in data || 'answerCmdHash' in data) {
          delete data.cmdChangedAt
          delete data.answerCmdHash
          const json = JSON.stringify(data)
          await w.updateDoc('checks', id, { dataJson: json, version: check.version + 1, updatedBy: actor.name })
          await w.event({ actor: actor.name, collection: 'checks', docId: id, action: 'update', beforeJson: check.dataJson, afterJson: json, product: check.product })
        }
      }
    }
  })
  // Вложения удалённого пункта: строки — сразу, файлы — следом (уборщик — только подстраховка). Сбой диска здесь
  // не превращает уже выполненное удаление в 500: файлы подберёт уборка (линза GLM #313).
  if (collection === 'items') {
    await removeItemFiles(id).catch((e: unknown) => console.warn(`[oq-files] файлы удалённого пункта ${id} не убраны сразу: ${(e as Error)?.message ?? e}`))
  }
}

/**
 * product — продукт документа события; null — событие не документа (деплой: коллекция deploy, /history её не отдаёт).
 * История читает NULL как продукт по умолчанию — так помечены и события образа до v2-lite.
 */
export async function logEvent(actor: string, collection: string, docId: string, action: string, after: unknown, product: string | null): Promise<void> {
  await oqWrite((w) => w.event({ actor, collection, docId, action, afterJson: eventAfterJson(after), product }))
}

/** Предел after события в журнале, символов. */
export const EVENT_AFTER_MAX = 20_000
/**
 * Сколько символов документа сохраняет маркер обрезки. Повторное экранирование JSON-текста удлиняет его не больше
 * чем вдвое (`\` и `"`), поэтому маркер — не длиннее ~16 100 символов, в предел помещается.
 */
const EVENT_AFTER_HEAD = 8_000

/**
 * Q-36: after события — всегда валидный JSON. Длиннее предела — маркер `{ truncated, afterLen, head }` вместо JSON,
 * разрезанного посередине: такой JSON не читался, и одно событие роняло всю историю документа (500).
 */
export function eventAfterJson(after: unknown): string | null {
  if (after === undefined) return null
  const json = JSON.stringify(after)
  if (json.length <= EVENT_AFTER_MAX) return json
  return JSON.stringify({ truncated: true, afterLen: json.length, head: json.slice(0, EVENT_AFTER_HEAD) })
}

/** События, записанные до Q-36, могут хранить обрезанный JSON: вместо исключения — маркер с началом записи. */
function parseEventAfter(raw: string | null): unknown {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return { truncated: true, head: raw.slice(0, EVENT_AFTER_HEAD) }
  }
}

/**
 * История документа (события видимых продуктов; у событий старого образа продукта нет — это HR), свежие первыми — по
 * номеру события журнала (id): у SQLite один писатель, id — порядок фиксации, а at может идти назад при шаге часов
 * (линза backend #360, M2). before — только события с номером меньше.
 * more — есть старше (по сырым строкам, до схлопывания пар product — M1), nextId — номер последней строки окна,
 * olderAfter и olderAction — after и действие следующего за окном события: с ним сравнивает keys вид fields=meta
 * (history-view.ts).
 */
export async function docHistory(collection: Collection, id: string, products: Visibility, limit = 50, before?: number) {
  const eventsT = qEvents()
  const own = products === '*' ? undefined : inArray(sql`coalesce(${eventsT.product}, ${DEFAULT_PRODUCT})`, [...products])
  const older = before === undefined ? undefined : lt(eventsT.id, before)
  const lim = Math.min(limit, 100)
  const rows = await queueDb()
    .select()
    .from(eventsT)
    .where(and(eq(eventsT.collection, collection), eq(eventsT.docId, id), own, older))
    .orderBy(desc(eventsT.id))
    .limit(lim + 1)
  const page = rows.slice(0, lim)
  // Смена продукта пишет событие в оба продукта; кто видит оба (владелец), получает одно.
  const seen = new Set<string>()
  const events = page
    .filter((r) => {
      if (r.action !== 'product') return true
      const k = `${r.at.getTime()}|${r.actor}|${r.afterJson}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    .map((r) => ({ at: r.at.getTime(), actor: r.actor, action: r.action, after: parseEventAfter(r.afterJson) }))
  const more = rows.length > lim
  const beyond = more ? rows[lim]! : undefined
  return { events, more, nextId: more ? page[page.length - 1]!.id : undefined, olderAfter: beyond ? parseEventAfter(beyond.afterJson) : undefined, olderAction: beyond?.action }
}

/**
 * Импорт выгрузки артефакта: документ кладётся как есть (версия 1), существующий не перезаписывается. Продукт — как у
 * записи: ответ — продукта пункта, иначе пространство id. `all` — справочник продуктов один раз на весь импорт.
 */
/**
 * TB-211: перенос строк плана и документа фокуса продукта из полосы HR в его полосу (решение владельца 24.12: «оба» —
 * правило для новых id и перенос старых). Токен продукта или владелец; `dryRun` (по умолчанию) только перечисляет.
 * Идемпотентно: после переноса документы уже в нужном продукте и в список не попадают.
 */
export async function movePlanDocs(actor: Actor, opts: { dryRun?: boolean } = {}): Promise<Array<{ collection: Collection; id: string; from: string; to: string }>> {
  const all = await listProducts()
  const dryRun = opts.dryRun ?? true
  const docs = qDocs()
  const rows = await queueDb()
    .select({ collection: docs.collection, id: docs.id, product: docs.product })
    .from(docs)
  const moves = rows
    .map((row) => ({ collection: row.collection as Collection, id: row.id, from: row.product, to: planNamespaceOf(row.id, all) }))
    .filter((m): m is { collection: Collection; id: string; from: string; to: string } => !!m.to && m.from !== m.to)
  for (const move of moves) {
    if (!canSee(actor.products, move.from) || !canSee(actor.products, move.to)) notFound(actor.products, all)
  }
  if (dryRun) return moves
  for (const move of moves) {
    await oqWrite(async (w) => {
      const row = await w.doc(move.collection, move.id)
      if (!row || row.product !== move.from) return
      await w.updateDoc(move.collection, move.id, { product: move.to, version: row.version + 1, updatedBy: actor.name })
      // An event for both products, as changeItemProduct does: the source's
      // clients get the doc as removed, the destination's as updated.
      const after = JSON.stringify({ from: move.from, to: move.to, reason: 'TB-211: plan docs in their product lane' })
      const event = { actor: actor.name, collection: move.collection, docId: move.id, action: 'product', beforeJson: row.dataJson, afterJson: after }
      await w.event({ ...event, product: move.from }, { ...event, product: move.to })
    })
  }
  return moves
}

export async function importDoc(collection: Collection, id: string, data: Record<string, unknown>, source: string, all?: readonly Product[]): Promise<'added' | 'kept' | 'invalid'> {
  if (!DOC_ID.test(id)) return 'invalid'
  const parsed = SCHEMAS[collection].safeParse(collection === 'items' ? idempotentItemData(data) : data)
  if (!parsed.success) return 'invalid'
  const json = JSON.stringify(collection === 'items' ? packForStore(parsed.data as Record<string, unknown>) : parsed.data)
  const pairCol = collection === 'checks' ? 'items' : collection === 'items' ? 'checks' : null
  // Справочник — до транзакции (внутри неё чтения только через w); проверка «уже есть» — внутри, рядом со вставкой.
  const products = all ?? (await listProducts())
  // Одной транзакцией с событием — как deleteDoc: дельта /changes видит документ по событию журнала.
  return oqWrite<'added' | 'kept'>(async (w) => {
    if (await w.doc(collection, id)) return 'kept'
    const pair = pairCol ? await w.doc(pairCol, id) : undefined
    const product = pair?.product ?? namespaceOf(id, products)
    await w.insertDoc({ collection, id, dataJson: json, version: 1, updatedBy: source, product })
    await w.event({ actor: source, collection, docId: id, action: 'import', afterJson: json, product })
    return 'added'
  })
}
