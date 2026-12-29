/**
 * Модель данных клиента /queue. Имена глобальные: фрагменты страницы собираются в один IIFE и типы стираются
 * при сборке (scripts/build-queue-client.mjs). Поля — по формам, которые отдают GET /db/{items,work,checks} и
 * GET /sessions, /products; необязательные — как в старых документах.
 */
interface Card {
  key: string
  ws?: string
  archived?: boolean
  t?: string
  k?: string
  s?: string
  st?: string
  c?: string
  closed?: boolean
  review?: boolean
  mark?: string
}

/** Строка «Хода работ» (коллекция work) с вычисленными полями группировки и графика. */
interface Row {
  id: string
  track?: string
  status?: string
  planStart?: string
  planEnd?: string
  basePlanEnd?: string
  end?: string
  eta?: string
  dueRef?: string
  cards?: Card[]
  focus?: number
  prio?: number
  lateBy?: number
  shiftedBy?: number
  open?: number
  doing?: number
}

interface Track {
  id: string
  name: string
  c: string
  order: number | null
  archived?: boolean
}

/** Пункт очереди задач (коллекция items) или задача входящих (inbox). */
interface Item {
  id: string
  kind?: string
  title?: string
  body?: string
  added?: string
  product?: string
  version?: number
  updatedAt?: number
  createdAt?: number
  fromDb?: boolean
  options?: { id: string; label: string; hint?: string }[]
  prototypes?: { href: string; text?: string }[]
  dateSpec?: { mode: string; label: string } | null
  grilling?: { questions: { id: string; title: string; hint?: string; options?: { id: string; label: string; hint?: string }[] }[]; conflicts?: unknown[] } | null
  scheduledAt?: string
}

/** Запись ответа владельца в checks/<id> (и его локальная копия). */
interface OwnerEntry {
  base?: string
  choice?: string
  done?: boolean
  clarify?: boolean
  note?: string
  agentNote?: string
  agentAt?: string
  ownerAt?: string
  at?: string
  agentStatus?: string
  blockedAt?: string
  answers?: Record<string, { option?: string; text?: string }>
  dates?: { from?: string; to?: string } | null
  [k: string]: unknown
}

/** Сессия Агента из GET /api/oq/v1/sessions. */
interface Session {
  id: string
  role?: string
  status?: string
  work?: string
  ctx?: number
  until?: number
  lid?: string
  pid?: number
  at?: string
  handoff?: { to?: string; ack?: string; at?: string } | null
  [k: string]: unknown
}

interface SessionsView {
  v?: number
  at?: string
  products?: { slug?: string; title?: string; sessions?: Session[]; agents?: unknown[]; health?: unknown; [k: string]: unknown }[]
}

/** Состояние экранов страницы: выбранный продукт, окно ожидающих, разрезы графиков. */
interface Window {
  __oqFiles?: any
  __oqReports?: any
  __oqLanes?: any
  __oqRefresh?: (col?: string) => void
  claude?: { use: (cap: string) => Promise<any> }
}

interface Views {
  product: string
  waiting: boolean
  lanes: string
  status: string
  cards: string
  plan: string
}
