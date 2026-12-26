/**
 * Команды пунктов очереди: systemd-run с фиксированным --unit=<имя> падает при повторе («Unit ... was already loaded
 * or has a fragment file»), если прошлый юнит остался в памяти (карточка OPS-20, s-ops20-mem-2412). Пишем прелюдию
 * stop + reset-failed перед первым запуском — команда владельца становится идемпотентной и при повторном нажатии.
 * Динамические имена (--unit=$STAMP, ${...}) не трогаем: они и так уникальны.
 *
 * Учитываем обёртки: base64-команды (`echo <b64> | base64 -d | bash`) и удалённые команды в кавычках
 * (`ssh host 'systemd-run …'`, `bash -c '…'`): прелюдия кладётся внутрь расшифрованной строки / кавычек, иначе она
 * выполнилась бы локально, а не на сервере.
 */
const UNIT_NAME = '[A-Za-z0-9_.@:-]+'
const UNIT_RE = new RegExp(`(?:^|\\s)--unit(?:=|\\s+)(["']?)(${UNIT_NAME})\\1(?=\\s|$)`, 'g')
const UNIT_LITERAL = new RegExp(`^${UNIT_NAME}$`)
const SYSTEMD_RUN = /\bsystemd-run\b/
const BASE64_TOKEN = /[A-Za-z0-9+/]{40,}={0,2}/g

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Постоянные имена юнитов из systemd-run в команде (без $, ${}, кавычек-переменных). */
export function systemdUnitNames(cmd: string): string[] {
  const out: string[] = []
  for (const line of cmd.split('\n')) {
    if (!SYSTEMD_RUN.test(line)) continue
    UNIT_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = UNIT_RE.exec(line))) {
      const name = m[2]!
      if (!UNIT_LITERAL.test(name) || name.includes('$') || name.includes('{')) continue
      if (!out.includes(name)) out.push(name)
    }
  }
  return out
}

function handled(cmd: string, unit: string): boolean {
  const re = new RegExp(`reset-failed[^\\n]*\\b${escapeRe(unit)}\\b`)
  return re.test(cmd)
}

/**
 * Позиция сразу после открывающей кавычки, если systemd-run стоит внутри кавычек (команда уйдёт в ssh / bash -c /
 * docker exec), иначе null — прелюдия нужна снаружи, отдельными строками.
 */
function quoteStartAt(line: string, pos: number): number | null {
  let quote = ''
  let start = -1
  for (let i = 0; i < line.length && i < pos; i++) {
    const ch = line[i]!
    if (quote) {
      if (ch === '\\' && quote === '"') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      start = i + 1
    }
  }
  return quote ? start : null
}

/** В base64-строке (echo <b64> | base64 -d | bash) ищем systemd-run и чиним уже расшифрованную команду. */
function fixBase64Payloads(cmd: string): string {
  if (!BASE64_TOKEN.test(cmd)) return cmd
  BASE64_TOKEN.lastIndex = 0
  return cmd.replace(BASE64_TOKEN, (token) => {
    try {
      const buf = Buffer.from(token, 'base64')
      const decoded = buf.toString('utf8')
      if (!decoded.includes('systemd-run')) return token
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(decoded)) return token
      if (buf.toString('base64').replace(/=+$/, '') !== token.replace(/=+$/, '')) return token
      const fixed = idempotentCmd(decoded)
      return fixed === decoded ? token : Buffer.from(fixed, 'utf8').toString('base64')
    } catch {
      return token
    }
  })
}

// Кэш по строке команды: parseDoc нормализует команды на чтении, и повторные опросы /queue не должны заново
// декодировать base64-токены одной и той же команды (ревью GLM, линза ресурсов). Новые записи и так нормализуются
// на записи; чтение остаётся страховкой для старых документов и документов от прежнего образа.
const CMDS = new Map<string, string>()
const CMDS_MAX = 512
function cachedCmd(cmd: string): string | null {
  const hit = CMDS.get(cmd)
  return hit === undefined ? null : hit
}
function rememberCmd(cmd: string, out: string): string {
  if (CMDS.size >= CMDS_MAX) {
    const first = CMDS.keys().next().value
    if (first !== undefined) CMDS.delete(first)
  }
  CMDS.set(cmd, out)
  return out
}

/** Команда с прелюдией stop/reset-failed для каждого фиксированного юнита, который ещё не чистится в команде. */
export function idempotentCmd(cmd: string): string {
  if (!cmd) return cmd
  const hit = cachedCmd(cmd)
  if (hit !== null) return hit
  return rememberCmd(cmd, idempotentCmdOnce(cmd))
}

function idempotentCmdOnce(cmd: string): string {
  const fixedBase64 = fixBase64Payloads(cmd)
  if (!SYSTEMD_RUN.test(fixedBase64)) return fixedBase64
  const units = systemdUnitNames(fixedBase64)
  if (!units.length || units.every((u) => handled(fixedBase64, u))) return fixedBase64
  const lines = fixedBase64.split('\n')
  const out: string[] = []
  const done = new Set(units.filter((u) => handled(fixedBase64, u)))
  for (const line of lines) {
    if (!SYSTEMD_RUN.test(line)) {
      out.push(line)
      continue
    }
    const pending = systemdUnitNames(line).filter((u) => !done.has(u))
    if (!pending.length) {
      out.push(line)
      continue
    }
    const first = line.search(SYSTEMD_RUN)
    const inside = quoteStartAt(line, first)
    if (inside !== null) {
      const pre = pending.map((u) => `systemctl stop ${u} 2>/dev/null || true; systemctl reset-failed ${u} 2>/dev/null || true; `).join('')
      out.push(line.slice(0, inside) + pre + line.slice(inside))
    } else {
      const indent = /^\s*/.exec(line)![0]
      for (const u of pending) {
        out.push(`${indent}systemctl stop ${u} 2>/dev/null || true`)
        out.push(`${indent}systemctl reset-failed ${u} 2>/dev/null || true`)
      }
      out.push(line)
    }
    for (const u of pending) done.add(u)
  }
  return out.join('\n')
}

/** Поля пункта items с командами (cmd/cmd2 и текстовые after/after2): документ не мутирует. */
export function idempotentItemData<T extends Record<string, unknown>>(data: T): T {
  let changed = false
  const out: Record<string, unknown> = { ...data }
  for (const k of ['cmd', 'cmd2', 'after', 'after2'] as const) {
    const v = out[k]
    if (typeof v !== 'string' || !v) continue
    const fixed = idempotentCmd(v)
    if (fixed !== v) {
      out[k] = fixed
      changed = true
    }
  }
  return (changed ? out : data) as T
}
