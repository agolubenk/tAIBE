// OPS-28: хост-прокси к Ollama держит общий машинный замок инференса. Настоящий прокси против фейковой
// Ollama; проверка, что два одновременных вызова не пересекаются и метаданные не ждут замок.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOllamaProxy } from '../src/ollama-proxy.mjs'
import { acquireMachineLock } from '../src/machine-lock.mjs'

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server.address().port
}

test('OPS-28: два параллельных /api/chat к прокси идут строго по одному; /api/tags без замка', async () => {
  let active = 0
  let peak = 0
  const upstream = createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ models: [{ name: 'test:mini', size: 100 }] }))
    }
    active += 1
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 120))
    active -= 1
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ message: { content: 'ok' }, model: 'test:mini', done: true }))
  })
  const upPort = await listen(upstream)
  const dir = mkdtempSync(join(tmpdir(), 'ollama-proxy-'))
  const lock = join(dir, 'ollama-local.lock')
  const proxy = createOllamaProxy({ upstream: `http://127.0.0.1:${upPort}`, lockPath: lock, waitMs: 2_000, port: 0 })
  const started = await proxy.listen()
  try {
    const url = `http://127.0.0.1:${started.port}`
    const [a, b] = await Promise.all([
      fetch(`${url}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'test:mini', messages: [{ role: 'user', content: 'a' }], stream: false }) }),
      fetch(`${url}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'test:mini', messages: [{ role: 'user', content: 'b' }], stream: false }) }),
    ])
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)
    assert.equal(peak, 1, 'два вызова к Ollama не должны идти одновременно')
    const tags = await fetch(`${url}/api/tags`)
    assert.equal(tags.status, 200)
    assert.deepEqual((await tags.json()).models[0].name, 'test:mini')
  } finally {
    await started.close()
    upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OPS-28: замок занят другим процессом — инференс получает 503, метаданные проходят', async () => {
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ models: [] }))
  })
  const upPort = await listen(upstream)
  const dir = mkdtempSync(join(tmpdir(), 'ollama-proxy-'))
  const lock = join(dir, 'ollama-local.lock')
  const held = await acquireMachineLock({ path: lock, waitMs: 1_000, holder: 'council' })
  assert.ok(held.held)
  const proxy = createOllamaProxy({ upstream: `http://127.0.0.1:${upPort}`, lockPath: lock, waitMs: 50, port: 0 })
  const started = await proxy.listen()
  try {
    const url = `http://127.0.0.1:${started.port}`
    const busy = await fetch(`${url}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(busy.status, 503)
    assert.match((await busy.json()).error, /занят другим процессом|council/)
    const tags = await fetch(`${url}/api/tags`)
    assert.equal(tags.status, 200)
  } finally {
    held.release()
    await started.close()
    upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
