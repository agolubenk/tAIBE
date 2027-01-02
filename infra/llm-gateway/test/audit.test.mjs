// Журнал исходящих AI-вызовов шлюза (IDEA-71): поля, retention, ротация и запись из HTTP-входа.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const stateDir = mkdtempSync(join(tmpdir(), 'gw-audit-'))
process.env.GW_STATE_DIR = stateDir

const { auditFields, auditLogger, pruneAudit } = await import('../src/audit.mjs')
const { loadConfig } = await import('../src/config.mjs')
const { createApp } = await import('../src/server.mjs')

const DAY_MS = 24 * 60 * 60 * 1000

test('auditFields читает заголовки задачи, компании и факта маскирования', () => {
  assert.deepEqual(auditFields({}), { task: null, company: null, masked: null })
  assert.deepEqual(
    auditFields({ 'X-Task-Id': ' IDEA-71 ', 'x-company-id': 'co-1', 'x-masked': '1' }),
    { task: 'IDEA-71', company: 'co-1', masked: true },
  )
  assert.equal(auditFields({ 'x-masked': 'false' }).masked, false)
  assert.equal(auditFields({ 'x-masked': 'true' }).masked, true)
  assert.equal(auditFields({ 'x-masked': 'может быть' }).masked, null)
  assert.equal(auditFields({ 'x-task-id': 'x'.repeat(500) }).task.length, 200)
  assert.equal(auditFields({ 'x-task-id': '   ' }).task, null)
  // Заголовок из HTTP приходит в latin-1: нелатинский текст клиент шлёт percent-кодированным.
  const cyr = encodeURIComponent('Проверить выжимку «файл.py»')
  assert.equal(auditFields({ 'x-task-id': cyr }).task, 'Проверить выжимку «файл.py»')
  assert.equal(auditFields({ 'x-task-id': '100% готово' }).task, '100% готово')
})

test('auditLogger переживает сбой записи и один раз предупреждает о нём', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-audit-warn-'))
  const file = join(dir, 'audit.jsonl')
  mkdirSync(file) // журнал на месте каталога: appendFileSync падает EISDIR
  const warnings = []
  const log = auditLogger(file, { pruneEveryMs: 0, warn: (m) => warnings.push(m) })
  log.write({ task: 't1' })
  log.write({ task: 't2' })
  log.close()
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /сбой журнала аудита \(write\)/)
})

test('auditLogger предупреждает о сбое чистки, не роняя запись', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-audit-warn-prune-'))
  const file = join(dir, 'audit.jsonl')
  const now = 1_800_000_000_000
  writeFileSync(file, `${JSON.stringify({ ts: new Date(now - 40 * DAY_MS).toISOString(), task: 'old' })}\n`)
  mkdirSync(`${file}.tmp`) // временный файл не создать: чистка падает
  const warnings = []
  const log = auditLogger(file, { retentionDays: 30, now: () => now, pruneEveryMs: 0, warn: (m) => warnings.push(m) })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /сбой журнала аудита \(prune\)/)
  log.write({ task: 'fresh' })
  log.close()
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 2, 'запись журнала не потеряна')
})

test('pruneAudit удаляет строки старше срока и битые строки, свежие оставляет', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-audit-prune-'))
  const file = join(dir, 'audit.jsonl')
  const now = 1_800_000_000_000
  const rows = [
    JSON.stringify({ ts: new Date(now - 40 * DAY_MS).toISOString(), task: 'old' }),
    JSON.stringify({ ts: new Date(now - 31 * DAY_MS).toISOString(), task: 'old2' }),
    'не json',
    JSON.stringify({ ts: new Date(now - 2 * DAY_MS).toISOString(), task: 'fresh' }),
  ].join('\n')
  writeFileSync(file, `${rows}\n`)
  assert.equal(pruneAudit(file, { retentionDays: 30, now: () => now }), 3)
  const left = readFileSync(file, 'utf8').trim().split('\n')
  assert.equal(left.length, 1)
  assert.equal(JSON.parse(left[0]).task, 'fresh')
  // второй прогон ничего не удаляет и файл не трогает
  assert.equal(pruneAudit(file, { retentionDays: 30, now: () => now }), 0)
  assert.equal(pruneAudit(join(dir, 'нет-файла'), { retentionDays: 30, now: () => now }), 0)
})

test('auditLogger чистит по сроку фоном — без перезапуска, свежие строки остаются', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-audit-timer-'))
  const file = join(dir, 'audit.jsonl')
  const now = 1_800_000_000_000
  const log = auditLogger(file, { retentionDays: 30, now: () => now, pruneEveryMs: 20 })
  try {
    log.write({ task: 'fresh' })
    appendFileSync(file, `${JSON.stringify({ ts: new Date(now - 40 * DAY_MS).toISOString(), task: 'old' })}\n`)
    // Выходим, только когда чистка завершена (старoй строки нет) и журнал переписан целиком
    // (свежая строка на месте): промежуточное состояние файла не читаем.
    const deadline = Date.now() + 10_000
    let text = ''
    for (;;) {
      text = readFileSync(file, 'utf8')
      if (!text.includes('"old"') && text.includes('"fresh"')) break
      if (Date.now() >= deadline) {
        assert.fail(`фоновая чистка не сработала за 10 с; файл журнала: ${JSON.stringify(text)}`)
      }
      await new Promise((r) => setTimeout(r, 10))
    }
    const rows = text.trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(rows.map((r) => r.task), ['fresh'])
  } finally {
    log.close()
  }
})

test('auditLogger чистит по сроку на старте, ротирует по размеру и пишет ts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-audit-log-'))
  const file = join(dir, 'audit.jsonl')
  const now = 1_800_000_000_000
  writeFileSync(file, `${JSON.stringify({ ts: new Date(now - 40 * DAY_MS).toISOString(), task: 'old' })}\n`)
  const log = auditLogger(file, { retentionDays: 30, maxBytes: 200, now: () => now, pruneEveryMs: 60 * 60 * 1000 })
  assert.equal(readFileSync(file, 'utf8'), '')
  log.write({ task: 't1', provider: 'openrouter', masked: true })
  const [row] = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(row.ts, new Date(now).toISOString())
  assert.equal(row.task, 't1')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  for (let i = 0; i < 20; i++) log.write({ task: `t${i}`, provider: 'openrouter' })
  assert.ok(existsSync(`${file}.1`), 'старый файл ушёл в ротацию')
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(lines.length < 21)
})

const readJson = async (req) => {
  let s = ''
  for await (const c of req) s += c
  return JSON.parse(s)
}

test('HTTP-вызов шлюза пишет строку журнала с задачей, компанией, провайдером и маскированием', async () => {
  const upstream = createServer(async (req, res) => {
    if (req.url === '/api/v1/models') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ data: [] }))
    }
    await readJson(req)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const cfg = loadConfig({
    envFile: '/nonexistent',
    env: {
      GW_TOKEN: 'audit-token',
      GW_PORT: '0',
      OPENROUTER_BASE_URL: `http://127.0.0.1:${upstream.address().port}/api/v1`,
      OPENROUTER_KEY_1: 'k1',
      OPENROUTER_RPM_1: '0',
      GW_MIN_INTERVAL_MS: '0',
      GW_OPENROUTER_FREE_ONLY: '0',
      GW_LOCAL: 'off',
      GW_STRATEGY: 'priority',
      GW_LOCAL_LOCK: 'off',
      GW_STATE_DIR: stateDir,
    },
  })
  const file = join(stateDir, 'audit.jsonl')
  const old = JSON.stringify({ ts: new Date(Date.now() - 45 * DAY_MS).toISOString(), task: 'stale' })
  appendFileSync(file, `${old}\n`)
  const app = createApp(cfg)
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${app.server.address().port}`
  try {
    const post = (headers) =>
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: 'Bearer audit-token', 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
      })
    const r1 = await post({ 'X-Task-Id': 'IDEA-71', 'X-Company-Id': 'co-1', 'X-Masked': '1' })
    assert.equal(r1.status, 200)
    const r2 = await post({})
    assert.equal(r2.status, 200)
    const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(rows.some((r) => r.task === 'stale'), false, 'старая строка вычищена на старте')
    assert.equal(rows.length, 2)
    assert.equal(rows[0].task, 'IDEA-71')
    assert.equal(rows[0].company, 'co-1')
    assert.equal(rows[0].masked, true)
    assert.equal(rows[0].provider, 'openrouter')
    assert.equal(rows[0].model, 'm1')
    assert.equal(rows[0].status, 200)
    assert.equal(rows[0].ms >= 0, true)
    assert.equal(rows[1].task, null)
    assert.equal(rows[1].masked, null)
  } finally {
    app.server.close()
    upstream.close()
  }
})
