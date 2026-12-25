#!/usr/bin/env node
/**
 * Дымовой прогон контракта очереди владельца /api/oq/v1 (TB-28 (d), docs/specs/owner-queue-move.md §9 п. 3):
 * списки, окно ?open=1, дельта /changes, история, вложения и (при токене владельца) запись, 409 на устаревшей версии
 * и удаление временного пункта. Клиенты (MCP, Нерв, queue_focus.py) не меняются: один и тот же прогон годится в
 * каждом режиме OQ_STORE — sqlite, dual-sqlite, dual-pg, pg.
 *
 *   OQ_SMOKE_AGENT_TOKEN=… node infra/ops-console/scripts/oq-smoke.mjs
 *   OQ_SMOKE_AGENT_TOKEN=… OQ_SMOKE_OWNER_TOKEN=… node …            # с записью и уборкой
 *   OQ_SMOKE_URL=http://127.0.0.1:8797 OQ_SMOKE_AGENT_TOKEN=… node … # локальная консоль
 */
const BASE = (process.env.OQ_SMOKE_URL || process.env.OQ_URL || 'https://ops.admin.hrhelper.space').replace(/\/$/, '')
const AGENT = process.env.OQ_SMOKE_AGENT_TOKEN
const OWNER = process.env.OQ_SMOKE_OWNER_TOKEN
if (!AGENT) {
  console.error('OQ_SMOKE_AGENT_TOKEN не задан')
  process.exit(2)
}

const results = []
async function step(name, fn, expect = [200]) {
  try {
    const { status, body } = await fn()
    const ok = expect.includes(status)
    results.push({ name, ok, status })
    if (!ok) console.error(`✗ ${name}: HTTP ${status} ${JSON.stringify(body).slice(0, 200)}`)
    return { ok, status, body }
  } catch (err) {
    results.push({ name, ok: false, status: 0 })
    console.error(`✗ ${name}: ${err instanceof Error ? err.message : String(err)}`)
    return { ok: false, status: 0, body: null }
  }
}
async function call(method, path, token, body, extra = {}) {
  const raw = extra.rawBody !== undefined
  const res = await fetch(`${BASE}/api/oq/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(raw ? { 'Content-Type': 'application/octet-stream', 'Content-Length': String(Buffer.byteLength(extra.rawBody)) } : body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(extra.headers ?? {}),
    },
    body: raw ? extra.rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
  return { status: res.status, body: parsed }
}

const list = await step('GET /db/items', () => call('GET', '/db/items', AGENT))
await step('GET /db/items?open=1', () => call('GET', '/db/items?open=1', AGENT))
await step('GET /db/work', () => call('GET', '/db/work', AGENT))
const delta = await step('GET /changes', () => call('GET', '/changes', AGENT))
if (delta.ok && delta.body?.cursor) await step('GET /changes?since=…', () => call('GET', `/changes?since=${encodeURIComponent(delta.body.cursor)}`, AGENT))
await step('GET /files/summary', () => call('GET', '/files/summary', AGENT))

if (list.ok && Array.isArray(list.body?.docs) && list.body.docs.length) {
  const id = list.body.docs[0].id
  await step('GET /db/items/:id', () => call('GET', `/db/items/${encodeURIComponent(id)}`, AGENT))
  await step('GET /history/items/:id', () => call('GET', `/history/items/${encodeURIComponent(id)}?limit=5`, AGENT))
}

if (OWNER) {
  const id = `c-oq-smoke-${Date.now().toString(36)}`
  const doc = { kind: 'decision', title: 'Дымовой прогон очереди — удалить', options: [{ id: 'ok', label: 'Ок' }], source: 'oq-smoke' }
  const put = await step('PUT /db/items (временный)', () => call('PUT', `/db/items/${id}`, AGENT, { data: doc }), [200, 201])
  const ver = put.body?.version ?? 1
  await step('PATCH с устаревшей версией → 409', () => call('PATCH', `/db/items/${id}`, AGENT, { data: { source: 'oq-smoke-2' }, ifVersion: ver - 1 >= 1 ? ver - 1 : 0 }), [409])
  await step('PATCH по версии → 200', () => call('PATCH', `/db/items/${id}`, AGENT, { data: { source: 'oq-smoke-2' }, ifVersion: ver }))
  await step('GET /db/items/:id после правки', () => call('GET', `/db/items/${id}`, AGENT))
  if (delta.ok && delta.body?.cursor) {
    const d = await step('GET /changes?col=items&since=… после записи', () =>
      call('GET', `/changes?col=items&since=${encodeURIComponent(delta.body.cursor)}`, AGENT),
    )
    const ids = Array.isArray(d.body?.changes?.items?.docs) ? d.body.changes.items.docs.map((x) => x.id) : []
    const ok = d.ok && ids.includes(id)
    results.push({ name: 'дельта /changes после записи содержит временный пункт', ok, status: d.status })
    if (!ok) console.error(`✗ дельта /changes не вернула ${id}`)
  }
  await step('DELETE временного пункта', () => call('DELETE', `/db/items/${id}`, OWNER), [200, 204])

  // Вложения: временное входящее, загрузка файла (INSERT … ON CONFLICT в oq-write), список, удаление вместе с пунктом.
  const inboxId = `i-oq-smoke-${Date.now().toString(36)}`
  const inbox = {
    kind: 'inbox',
    title: 'Дымовой прогон вложений — удалить',
    inbox: { type: 'idea', urgency: 'queue', originKind: 'self', forwarded: false, receivedAt: new Date().toISOString(), text: 'oq-smoke' },
  }
  const made = await step('PUT входящего для вложения', () => call('PUT', `/db/items/${inboxId}`, OWNER, { data: inbox }), [200, 201])
  if (made.ok) {
    const up = await step('POST /files (загрузка)', () =>
      call('POST', `/files?item=${encodeURIComponent(inboxId)}`, OWNER, undefined, { rawBody: 'oq smoke file', headers: { 'X-File-Name': encodeURIComponent('oq-smoke.txt') } }),
    [200, 201])
    await step('GET /files?item=', () => call('GET', `/files?item=${encodeURIComponent(inboxId)}`, AGENT))
    if (up.ok) await step('DELETE /files/:id', () => call('DELETE', `/files/${encodeURIComponent(up.body?.file?.id ?? '')}`, OWNER), [200, 204])
    await step('DELETE входящего', () => call('DELETE', `/db/items/${inboxId}`, OWNER), [200, 204])
  }
}

const bad = results.filter((r) => !r.ok)
console.log(JSON.stringify({ base: BASE, checks: results.length, failed: bad.length, results }, null, 1))
process.exit(bad.length ? 1 : 0)
