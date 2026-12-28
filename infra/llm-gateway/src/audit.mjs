// Журнал исходящих AI-вызовов шлюза (IDEA-71): задача, компания, провайдер и факт
// маскирования — с ограниченным сроком хранения для разбора инцидентов.
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'

export const AUDIT_MAX_BYTES = 5 * 1024 * 1024
export const AUDIT_RETENTION_DAYS = 30
export const AUDIT_PRUNE_EVERY_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const FIELD_MAX = 200

// Заголовки клиента: X-Task-Id, X-Company-Id, X-Masked (1/0). Заголовок не пришёл — поле null,
// а не выдуманное значение: «факт маскирования» честен только тогда, когда клиент его назвал.
export function auditFields(headers = {}) {
  const lower = {}
  for (const [key, value] of Object.entries(headers || {})) {
    lower[key.toLowerCase()] = value
  }
  const text = (value) => {
    const one = Array.isArray(value) ? value[0] : value
    if (typeof one !== 'string') return null
    const trimmed = one.trim()
    return trimmed ? trimmed.slice(0, FIELD_MAX) : null
  }
  const maskedRaw = text(lower['x-masked'])
  const masked =
    maskedRaw === null
      ? null
      : /^(1|true|yes|on)$/i.test(maskedRaw)
        ? true
        : /^(0|false|no|off)$/i.test(maskedRaw)
          ? false
          : null
  return {
    task: text(lower['x-task-id']),
    company: text(lower['x-company-id']),
    masked,
  }
}

// Удаляет строки старше retentionDays, файл переписывает атомарно. → сколько строк удалено.
export function pruneAudit(file, { retentionDays = AUDIT_RETENTION_DAYS, now = Date.now } = {}) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  const cutoff = now() - Math.max(0, retentionDays) * DAY_MS
  const kept = []
  let pruned = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      pruned++
      continue
    }
    const at = Date.parse(row?.ts)
    if (Number.isFinite(at) && at >= cutoff) kept.push(line)
    else pruned++
  }
  if (!pruned) return 0
  const tmp = `${file}.tmp`
  writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', { mode: 0o600 })
  renameSync(tmp, file)
  return pruned
}

// Пишущий журнал: строка JSON на вызов, чистка по сроку (на старте и не чаще раза в час) и
// ротация по размеру, как у requests.jsonl. Сбой журнала не роняет запрос.
export function auditLogger(
  file,
  {
    retentionDays = AUDIT_RETENTION_DAYS,
    maxBytes = AUDIT_MAX_BYTES,
    now = Date.now,
    pruneEveryMs = AUDIT_PRUNE_EVERY_MS,
  } = {},
) {
  mkdirSync(dirname(file), { recursive: true })
  let lastPrune = 0
  const prune = () => {
    try {
      const count = pruneAudit(file, { retentionDays, now })
      lastPrune = now()
      return count
    } catch {
      return 0
    }
  }
  prune()
  const write = (entry) => {
    try {
      if (now() - lastPrune >= pruneEveryMs) prune()
      if (statSync(file, { throwIfNoEntry: false })?.size > maxBytes) {
        renameSync(file, `${file}.1`)
      }
      appendFileSync(file, `${JSON.stringify({ ts: new Date(now()).toISOString(), ...entry })}\n`, {
        mode: 0o600,
      })
    } catch {
      /* журнал — не повод ронять запрос */
    }
  }
  return { write, prune }
}
