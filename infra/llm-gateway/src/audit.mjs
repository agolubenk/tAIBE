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
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const AUDIT_MAX_BYTES = 5 * 1024 * 1024
export const AUDIT_RETENTION_DAYS = 30
export const AUDIT_PRUNE_EVERY_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const FIELD_MAX = 200

// Значения заголовков в HTTP — только ASCII/latin-1, поэтому нелатинский текст (например, задача
// роя на русском) приходит percent-кодированным; битый процент — не ошибка, читаем как есть.
function decodeHeader(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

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
    const trimmed = decodeHeader(one).trim()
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

function keepLines(text, { retentionDays = AUDIT_RETENTION_DAYS, now = Date.now } = {}) {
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
  return { kept, pruned }
}

// Удаляет строки старше retentionDays, файл переписывает атомарно. → сколько строк удалено.
export function pruneAudit(file, opts = {}) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  const { kept, pruned } = keepLines(text, opts)
  if (!pruned) return 0
  const tmp = `${file}.tmp`
  writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', { mode: 0o600 })
  renameSync(tmp, file)
  return pruned
}

// То же через fs.promises — для периодической чистки вне пути запроса. Если пока файл читали,
// в него дописали строки, перечитываем: чистка не должна терять свежие вызовы.
async function pruneAuditAsync(file, opts = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let text
    let before
    try {
      before = await stat(file)
      text = await readFile(file, 'utf8')
    } catch {
      return 0
    }
    const { kept, pruned } = keepLines(text, opts)
    if (!pruned) return 0
    const after = await stat(file).catch(() => null)
    if (!after || after.size !== before.size) continue
    const tmp = `${file}.tmp`
    await writeFile(tmp, kept.length ? `${kept.join('\n')}\n` : '', { mode: 0o600 })
    await rename(tmp, file)
    return pruned
  }
  return 0
}

// Пишущий журнал: строка JSON на вызов, чистка по сроку (на старте и дальше по таймеру, не в пути
// запроса) и ротация по размеру, как у requests.jsonl. Сбой журнала не роняет запрос, но один раз
// на каждый вид отказа сообщает о себе — молчащий журнал во время инцидента хуже отсутствия журнала.
export function auditLogger(
  file,
  {
    retentionDays = AUDIT_RETENTION_DAYS,
    maxBytes = AUDIT_MAX_BYTES,
    now = Date.now,
    pruneEveryMs = AUDIT_PRUNE_EVERY_MS,
    warn = (message) => process.stderr.write(`${message}\n`),
  } = {},
) {
  mkdirSync(dirname(file), { recursive: true })
  const reported = new Set()
  const report = (kind, err) => {
    if (reported.has(kind)) return
    reported.add(kind)
    try {
      warn(`llm-gateway: сбой журнала аудита (${kind}): ${err?.code || err?.message || err} — ${file}`)
    } catch {
      /* предупреждение — не повод ронять запрос */
    }
  }
  const prune = () => {
    try {
      return pruneAudit(file, { retentionDays, now })
    } catch (err) {
      report('prune', err)
      return 0
    }
  }
  prune()
  let pruning = false
  const timer = pruneEveryMs > 0
    ? setInterval(() => {
        if (pruning) return
        pruning = true
        pruneAuditAsync(file, { retentionDays, now })
          .catch((err) => report('prune', err))
          .finally(() => {
            pruning = false
          })
      }, pruneEveryMs)
    : null
  timer?.unref?.()
  const write = (entry) => {
    try {
      if (statSync(file, { throwIfNoEntry: false })?.size > maxBytes) {
        renameSync(file, `${file}.1`)
      }
      appendFileSync(file, `${JSON.stringify({ ts: new Date(now()).toISOString(), ...entry })}\n`, {
        mode: 0o600,
      })
    } catch (err) {
      report('write', err)
    }
  }
  const close = () => {
    if (timer) clearInterval(timer)
  }
  return { write, prune, close }
}
