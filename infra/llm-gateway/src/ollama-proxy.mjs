// OPS-28: хост-прокси к Ollama перед замком локального инференса. Прозрачно пересылает HTTP в
// Ollama (обычно 127.0.0.1:11434) и берёт тот же машинный flock, что консилиум и шлюз
// (`infra/ai-council/ollama.py`, `machine-lock.mjs`), на инференс-эндпоинтах. Метаданные
// (`/api/tags`, `/api/ps`, `/api/show`) идут без замка, как и в README шлюза.
// Нужен для клиентов вне хоста, например backend HR Helper в Docker: он ходит на
// `host.docker.internal:11435`, где слушает этот прокси.
import { createServer, request as httpRequest } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { councilLargeTier } from './config.mjs'
import { acquireMachineLock, lockHolder, MACHINE_LOCK } from './machine-lock.mjs'

export const PROXY_PORT = 11435
export const PROXY_HOST = '127.0.0.1'
export const PROXY_URL = 'http://127.0.0.1:11434'
export const PROXY_WAIT_MS = 180_000
export const MAX_BODY_BYTES = 64 * 1024 * 1024
const INFERENCE = /^\/api\/(?:chat|generate|embed|embeddings)\/?$/
const HOLDER = 'backend'

function writeJson(res, status, body) {
  const raw = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) })
  res.end(raw)
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('тело запроса больше лимита'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

// → { server, port, close() } — адрес прокси, upstream и путь замка задаются для тестов и env.
export function createOllamaProxy({
  upstream = PROXY_URL,
  host = PROXY_HOST,
  port = PROXY_PORT,
  lockPath = process.env.AI_COUNCIL_LOCAL_LOCK || MACHINE_LOCK,
  waitMs = PROXY_WAIT_MS,
  python = 'python3',
  log = () => {},
} = {}) {
  const up = new URL(upstream)
  const isInference = (method, pathname) => method === 'POST' && INFERENCE.test(pathname)
  const largeLockPath = join(dirname(lockPath), 'large-model.lock')
  let sizes = { at: 0, map: {} }

  async function modelSize(model) {
    if (Date.now() - sizes.at < 30_000) return sizes.map[model] || 0
    try {
      const res = await fetch(`${upstream.replace(/\/$/, '')}/api/tags`, { signal: AbortSignal.timeout(1_500) })
      const data = await res.json()
      sizes = {
        at: Date.now(),
        map: Object.fromEntries((data.models || []).map((m) => [m.name, Number(m.size) || 0])),
      }
    } catch {
      sizes = { at: Date.now() - 25_000, map: sizes.map }
    }
    return sizes.map[model] || 0
  }

  async function isLarge(model) {
    if (!model) return false
    const tier = councilLargeTier()
    if (tier.models.includes(model)) return true
    return tier.thresholdGb > 0 && await modelSize(model) / 2 ** 30 >= tier.thresholdGb
  }

  const server = createServer(async (req, res) => {
    const ac = new AbortController()
    const locks = []
    let upReq = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      ac.abort()
      for (const lock of locks.reverse()) {
        try { lock?.release?.() } catch { /* держатель уже ушёл */ }
      }
    }
    res.on('close', () => {
      if (!res.writableFinished) {
        ac.abort()
        upReq?.destroy()
      }
      finish()
    })
    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname
    } catch { /* кривой URL — уйдёт как есть, Ollama ответит 404 */ }
    const takeLock = async (path, what) => {
      const lock = await acquireMachineLock({ path, waitMs, signal: ac.signal, python, holder: HOLDER })
      if (lock.held) {
        locks.push(lock)
        lock.onLost(() => upReq?.destroy(new Error(`замок ${what} потерян`)))
        return true
      }
      const why = lock.busy
        ? `занят другим процессом дольше ${Math.round(waitMs / 1000)} с: ${lockHolder(path)}`
        : `не взят: ${lock.failed}`
      writeJson(res, 503, { error: `лок ${what} ${why}` })
      return false
    }
    try {
      const body = await readBody(req)
      if (isInference(req.method, pathname)) {
        let model = ''
        try {
          const parsed = body.length ? JSON.parse(body.toString('utf8')) : null
          if (parsed && typeof parsed.model === 'string') model = parsed.model
        } catch { /* не JSON — Ollama сам ответит ошибкой */ }
        // Порядок как у консилиума и шлюза: лок L-модели снаружи, лок инференса внутри (OPS-59).
        if ((await isLarge(model)) && !(await takeLock(largeLockPath, 'L-модели'))) { finish(); return }
        if (!(await takeLock(lockPath, 'локального инференса'))) { finish(); return }
      }
      const headers = { ...req.headers, host: up.host }
      if (body.length || req.headers['content-length']) headers['content-length'] = String(body.length)
      upReq = httpRequest({ hostname: up.hostname, port: up.port, path: req.url || '/', method: req.method, headers }, (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers)
        pipeline(upRes, res).catch(() => {}).finally(finish)
      })
      upReq.on('error', (err) => {
        if (!res.headersSent) writeJson(res, 502, { error: `Ollama недоступна: ${err.message}` })
        else res.destroy()
        finish()
      })
      if (body.length) upReq.end(body)
      else upReq.end()
    } catch (err) {
      finish()
      if (!res.headersSent) writeJson(res, err.status || 502, { error: err.message })
      else res.destroy()
    }
  })

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        const addr = server.address()
        resolve({ server, port: typeof addr === 'object' && addr ? addr.port : port, close: () => new Promise((r) => server.close(() => r())) })
      })
    }),
    close: () => new Promise((r) => server.close(() => r())),
    log,
  }
}

export async function startFromEnv(env = process.env) {
  const port = Number(env.OLLAMA_PROXY_PORT || PROXY_PORT) || PROXY_PORT
  const host = env.OLLAMA_PROXY_HOST || PROXY_HOST
  const proxy = createOllamaProxy({
    upstream: env.OLLAMA_PROXY_URL || PROXY_URL,
    host,
    port,
    waitMs: Number(env.OLLAMA_PROXY_WAIT_MS || PROXY_WAIT_MS),
  })
  const started = await proxy.listen()
  console.log(`[ollama-proxy] http://${host}:${started.port} → ${env.OLLAMA_PROXY_URL || PROXY_URL} · замок: ${env.AI_COUNCIL_LOCAL_LOCK || MACHINE_LOCK}`)
  return started
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  startFromEnv().catch((err) => {
    console.error(`[ollama-proxy] не стартовал: ${err.message}`)
    process.exit(1)
  })
}
