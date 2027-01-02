#!/usr/bin/env node
// glm-proxy — рерайт-прокси только для GLM-сессий (SE-233).
//
// Зачем: валидатор Z.AI отвергает блоки `tool_reference` (перечень отложенных MCP-инструментов
// ToolSearch) в истории сообщений — Anthropic API их принимает, Z.AI отвечает 400 [1210]
// детерминированно (реплей 5/5 → 400, контроль 2/2 → 200, 13.12). Прокси конвертирует такие
// блоки в `text` до отправки upstream. Основной Claude Code и его headroom-прокси (:8787)
// не затронуты — GLM-сессии направляет сюда GLM_CODE_BASE_URL / glm_helper.py.
//
// Второй рерайт (19.12): `pattern` в схемах инструментов с классами Unicode `\p{…}`/`\P{…}` (67 схем
// MCP t-boards: `^[\p{L}\p{N} ._:/#-]{1,80}$`). С заголовком anthropic-beta и вызовом инструмента в
// истории Z.AI отвечает на такую схему 400 [1210] (в потоке — event: error после 200): первый ход роли
// проходит, второй падает, и так на каждом повторе. Без `pattern` — 200 (бисекция по одному инструменту
// и по ключам его схемы, 19.12). Прокси убирает только такие `pattern`: значения проверяет сам сервер MCP.
//
// Один headroom на Claude и GLM (владелец 16.12, вариант А): GLM Code → headroom :8787 (заголовки
// x-headroom-base-url = этот прокси, x-headroom-mode: passthrough) → glm-proxy → Z.AI. Настоящий ключ
// Z.AI в headroom не входит: count_tokens headroom всегда шлёт в api.anthropic.com, а Bearer-токен
// он запоминает для опроса подписки Anthropic. Сессия шлёт заменитель `sk-ant-api-glm-<16 hex>`
// (sha256 ключа; префикс sk-ant-api headroom не опрашивает), прокси меняет его на ключ из файлов
// GLM_PROXY_KEY_SOURCES. Неизвестный заменитель — 401 здесь, в Z.AI не уходит. Настоящий ключ
// (прямой путь сюда, без headroom) проходит как есть.
// Заменитель работает только на POST /v1/messages и /v1/messages/count_tokens; запрос с абсолютным
// URI (`GET http://host/…`) — 400: прокси ходит только в свой upstream (ревью 16.12, линза безопасности:
// иначе заменитель + абсолютный URI отдавали ключ любому хосту).
//
// Запуск: node infra/glm-proxy/server.mjs
//   env: GLM_PROXY_PORT=8792, GLM_PROXY_UPSTREAM, GLM_PROXY_KEY_SOURCES="источник,…" (по умолчанию —
//   DEFAULT_SOURCES: цепочка ключей ~/.local/bin/glm-code и Keychain). Источник: `файл#ИМЯ|ИМЯ` (dotenv по
//   именам), `файл` (весь файл без пробелов), `keychain:ИМЯ` (Keychain, service hr-helper-mcp —
//   infra/scripts/dev-ai/mcp-secret.sh).
// Проверка: curl -fsS http://127.0.0.1:8792/healthz   (?ref=<16 hex> — known: прокси знает ключ)

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.GLM_PROXY_PORT || 8792)  // 16.12: 8790 — UI консилиума (infra/ai-council config.toml gateway.port);
const HOST = '127.0.0.1';
const UPSTREAM = process.env.GLM_PROXY_UPSTREAM || 'https://api.z.ai/api/anthropic';
const MAX_BODY = 64 * 1024 * 1024; // 1M-контекст может дать большое тело
const REF_RE = /^Bearer sk-ant-api-glm-([0-9a-f]{16})$/;
const SWAP_PATH_RE = /^\/v1\/messages(\/count_tokens)?(\?|$)/;  // только API модели: не /v1/models, не /../
const KEYCHAIN_SERVICE = 'hr-helper-mcp';
const KEYCHAIN_RETRY_MS = 60_000;
// Те же источники, что цепочка ключей ~/.local/bin/glm-code (+ Keychain glm_quota.py): без env прокси знает их сам.
export const DEFAULT_SOURCES = [
  '~/.glm-code/secrets.env#ANTHROPIC_AUTH_TOKEN|ZAI_API_KEY|GLM_API_KEY',
  '~/Desktop/Development/HR_Helper-v2/.continue/.env#ZAI_API_KEY',
  '~/.continue/.env#ZAI_API_KEY',
  'keychain:ZAI_CODING_API_KEY',
  'keychain:ZAI_API_KEY',
  '~/Desktop/Development/HR_Helper-v2/.claude/rag/.glm-key',
].join(',');

/** Заменитель ключа: первые 16 hex sha256. Не обратим; в логах и у Anthropic (count_tokens) — только он. */
export function keyRef(key) {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
}

/** "a.env#ZAI_API_KEY|GLM_API_KEY,b.key,keychain:X" → [{path, names} | {keychain}] (~ раскрывается). */
export function parseSources(spec) {
  return String(spec || '').split(',').map((x) => x.trim()).filter(Boolean).map((item) => {
    if (item.startsWith('keychain:')) return { keychain: item.slice('keychain:'.length) };
    const [path, names = ''] = item.split('#');
    return { path: path.replace(/^~(?=\/|$)/, homedir()), names: names.split('|').filter(Boolean) };
  });
}

/** Ключи из одного файла: dotenv (`export X="v"`, кавычки, комментарии) по именам или весь файл. */
export function keysFromText(text, names) {
  if (!names.length) {
    const k = text.replace(/\s+/g, '');
    return k ? [k] : [];
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || !names.includes(m[1])) continue;
    const v = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (v) out.push(v);
  }
  return out;
}

/** Ключ из Keychain (`security`, service hr-helper-mcp) или '' — нет записи, нет `security`, таймаут. */
function keychainSync(name) {
  try {
    return execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', name, '-w'],
      { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch { return ''; }
}

function keychainAsync(name) {
  return new Promise((resolve) => {
    execFile('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', name, '-w'],
      { timeout: 5000 }, (err, out) => resolve(err ? '' : String(out).trim()));
  });
}

/** Карта заменитель → ключ. Файлы перечитываются при смене mtime; Keychain — на старте и после промаха (не чаще
 * раза в минуту, в фоне: цикл событий не ждёт `security`). Ключ, однажды найденный, остаётся до конца процесса:
 * убрали его из файла — живые сессии с его заменителем не падают в 401 (ревью 16.12, линза отказов). */
export function keyStore(spec = process.env.GLM_PROXY_KEY_SOURCES || DEFAULT_SOURCES,
  { keychain = keychainSync, keychainLater = keychainAsync, now = Date.now } = {}) {
  const sources = parseSources(spec);
  const files = sources.filter((s) => s.path);
  const chains = sources.filter((s) => s.keychain);
  const map = new Map();
  let stamp = null;
  let chainTried = 0;
  const add = (k) => { if (k) map.set(keyRef(k), k); };
  for (const s of chains) add(keychain(s.keychain));
  chainTried = chains.length ? now() : 0;
  const refreshFiles = () => {
    const cur = files.map((s) => { try { return `${s.path}:${statSync(s.path).mtimeMs}`; } catch { return `${s.path}:-`; } }).join(';');
    if (cur === stamp) return;
    stamp = cur;
    for (const s of files) {
      let text = '';
      try { text = readFileSync(s.path, 'utf8'); } catch { continue; }
      keysFromText(text, s.names).forEach(add);
    }
  };
  return {
    lookup(ref) {
      refreshFiles();
      const hit = map.get(ref);
      if (!hit && ref && chains.length && now() - chainTried >= KEYCHAIN_RETRY_MS) {
        chainTried = now();
        Promise.all(chains.map((s) => keychainLater(s.keychain))).then((ks) => ks.forEach(add));
      }
      return hit;
    },
    get size() { refreshFiles(); return map.size; },
  };
}

/** Рекурсивно заменяет блоки {type:"tool_reference"} на {type:"text"} с именем инструмента.
 * Возвращает {count} — сколько блоков заменено. Тело мутирует на месте. */
export function rewriteToolReferences(node, stats = { count: 0 }) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const b = node[i];
      if (b && typeof b === 'object' && b.type === 'tool_reference') {
        node[i] = { type: 'text', text: `tool_reference: ${String(b.tool_name ?? '(unnamed)')}` };
        stats.count += 1;
      } else {
        rewriteToolReferences(b, stats);
      }
    }
  } else if (node && typeof node === 'object') {
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') rewriteToolReferences(value, stats);
    }
  }
  return stats;
}

const UNICODE_CLASS_RE = /\\[pP]\{/;  // \p{L}, \P{Lu} — Z.AI не принимает (см. шапку)

/** Убирает строковые `pattern` с классами Unicode из input_schema инструментов (рекурсивно: properties, items,
 * anyOf…). Свойство с именем `pattern` (значение — объект схемы) не трогает. Возвращает {count}; тело мутирует. */
/**
 * OPS-131: триггер `\p{`/`\P{` считается только в схеме tools (JSON-строка `\\p{`), а не в тексте истории:
 * упоминание последовательности в сообщениях не должно включать разбор всего растущего тела на каждом ходу.
 */
export function unicodeTriggerInTools(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  const has = (s) => s.includes('\\\\p{') || s.includes('\\\\P{');
  if (!has(text)) return false;
  const key = '"tools"';
  let i = text.indexOf(key);
  while (i >= 0) {
    let j = i + key.length;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] === ':') {
      j++;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === '[') {
        let depth = 0, k = j;
        while (k < text.length) {
          const c = text[k];
          if (c === '"') {
            k++;
            while (k < text.length && text[k] !== '"') k += text[k] === '\\' ? 2 : 1;
            if (k >= text.length) return false;
          } else if (c === '[' || c === '{') depth++;
          else if (c === ']' || c === '}') { depth--; if (depth === 0) break; }
          k++;
        }
        if (depth === 0) return has(text.slice(j, k + 1));
      }
    }
    i = text.indexOf(key, i + key.length);
  }
  return false;
}

export function stripUnicodePatterns(tools, stats = { count: 0 }) {
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const v of node) walk(v);
    } else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (k === 'pattern' && typeof v === 'string' && UNICODE_CLASS_RE.test(v)) {
          delete node[k];
          stats.count += 1;
        } else if (v && typeof v === 'object') {
          walk(v);
        }
      }
    }
  };
  if (Array.isArray(tools)) for (const t of tools) if (t && typeof t === 'object') walk(t.input_schema);
  return stats;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error(`body over ${MAX_BODY} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function log(line) {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

const DRAIN_IDLE_MS = 60_000;  // клиент перестал читать без обрыва TCP: ждём drain не дольше минуты

export function startServer({ port = PORT, upstream = UPSTREAM, keys = keyStore(), drainIdleMs = DRAIN_IDLE_MS } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = req.url || '/';
      if (url === '/healthz' || url.startsWith('/healthz?')) {
        const ref = new URL(url, 'http://x').searchParams.get('ref');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, upstream, keySwap: true, keyRefs: keys.size,
          ...(ref ? { known: /^[0-9a-f]{16}$/.test(ref) && Boolean(keys.lookup(ref)) } : {}) }));
        return;
      }
      if (!url.startsWith('/')) {  // абсолютный URI (`GET http://host/…`): прокси ходит только в свой upstream
        log(`${req.method} -> 400 absolute-form request refused`);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error',
          message: 'glm-proxy: only origin-form paths (/v1/...) are accepted' } }));
        return;
      }
      const ref = String(req.headers.authorization || '').match(REF_RE);
      if (ref) {
        const key = SWAP_PATH_RE.test(url) ? keys.lookup(ref[1]) : undefined;
        if (!key) {  // заменитель без ключа (или не на API модели) в Z.AI не уходит: здесь виден сбой
          log(`${req.method} ${url.split('?')[0]} -> 401 key ref ${ref[1]} ${SWAP_PATH_RE.test(url) ? 'unknown' : 'not allowed on this path'}`);
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error',
            message: SWAP_PATH_RE.test(url) ? `glm-proxy: key ref ${ref[1]} not found in GLM_PROXY_KEY_SOURCES`
              : `glm-proxy: the key placeholder works only on /v1/messages` } }));
          return;
        }
        req.headers.authorization = `Bearer ${key}`;
      }
      let body = null;
      let rewritten = 0;
      let patterns = 0;
      if (req.method === 'POST') {
        const raw = await readBody(req);
        const refs = raw.includes('tool_reference');
        // в JSON-строке `\p{` записано как `\\p{`: признак без парсинга
        const unicode = unicodeTriggerInTools(raw);
        // быстрый путь: без tool_reference и без `\p{` в теле — уходит как есть, без парсинга.
        // OPS-130: тело с признаками разбираем и без content-type: json (клиент мог не прислать заголовок).
        if (refs || unicode) {
          let parsed = null;
          try {
            parsed = JSON.parse(raw.toString('utf8'));
          } catch {
            parsed = null;
          }
          if (parsed && typeof parsed === 'object') {
            if (refs) rewritten = rewriteToolReferences(parsed).count;
            if (unicode) patterns = stripUnicodePatterns(parsed.tools).count;
            body = rewritten || patterns ? Buffer.from(JSON.stringify(parsed), 'utf8') : raw;
          } else {
            body = raw;
          }
        } else {
          body = raw;
        }
      }
      await forwardTo(upstream, req, res, url, body, rewritten, patterns, drainIdleMs);
    } catch (err) {
      log(`${req.method} ${req.url || '/'} -> 500 ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `glm-proxy: ${err.message}` } }));
      } else {
        res.destroy();
      }
    }
  });
  // длинные GLM-ходы: таймауты запроса харнесса (API_TIMEOUT_MS=50 мин) не режем
  server.requestTimeout = 0;
  server.headersTimeout = 3_600_000;
  return new Promise((resolve) => server.listen(port, HOST, () => resolve(server)));
}

// Ждём освобождения сокета клиента; обрыв клиента посреди потока будит ожидание, а не вешает его навсегда.
// Клиент, который перестал читать без закрытия TCP (чёрная дыра сети), тоже не держит слот: дедлайн простоя.
export function waitDrain(res, idleMs = DRAIN_IDLE_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(Object.assign(new Error('client stopped reading'), { drainIdle: true }));
    }, idleMs);
    const cleanup = () => { clearTimeout(timer); res.off('drain', onDrain); res.off('close', onClose); };
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(Object.assign(new Error('client closed'), { clientClosed: true })); };
    res.once('drain', onDrain);
    res.once('close', onClose);
  });
}

async function forwardTo(upstreamBase, req, res, url, body, rewritten, patterns = 0, drainIdleMs = DRAIN_IDLE_MS) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers['content-length'];
  delete headers.connection;
  delete headers['accept-encoding'];
  const started = Date.now();
  const ac = new AbortController();
  const onClose = () => { if (!res.writableFinished) ac.abort(); };
  res.on('close', onClose);
  let upstream;
  try {
    try {
      // строкой, не new URL(): абсолютный путь '/…' в URL-резолве затирает pathname базы; абсолютный URI отбит выше,
      // а origin цели сверяется с upstream: `//host`, `/@host` и подобное не уводят ключ на чужой хост
      const target = `${upstreamBase.replace(/\/+$/, '')}${url}`;
      if (new URL(target).origin !== new URL(upstreamBase).origin) throw new Error('target origin differs from upstream');
      upstream = await fetch(target, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        redirect: 'manual',
        signal: ac.signal,
      });
    } catch (err) {
      if (ac.signal.aborted) {  // клиент ушёл до ответа upstream: не шлём 502 в закрытый сокет
        log(`${req.method} ${url} -> client closed`);
        return;
      }
      log(`${req.method} ${url} -> 502 upstream unreachable (${err.cause?.code ?? err.message})`);
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: `glm-proxy: upstream ${upstreamBase} unreachable: ${err.cause?.code ?? err.message}` },
      }));
      return;
    }
    const outHeaders = {};
    upstream.headers.forEach((v, k) => {
      if (k !== 'content-encoding' && k !== 'transfer-encoding' && k !== 'content-length') outHeaders[k] = v;
    });
    res.writeHead(upstream.status, outHeaders);
    res.flushHeaders();
    if (upstream.body) {
      try {
        for await (const chunk of upstream.body) {
          if (res.destroyed) throw Object.assign(new Error('client closed'), { clientClosed: true });
          if (!res.write(chunk)) {
            if (res.destroyed) throw Object.assign(new Error('client closed'), { clientClosed: true });
            await waitDrain(res, drainIdleMs);
          }
        }
      } catch (err) {
        if (err.drainIdle) {  // клиент молчит без обрыва: слот и upstream-соединение не держим
          log(`${req.method} ${url} -> client stopped reading for ${drainIdleMs}ms, connection dropped`);
          ac.abort();
          res.destroy();
          return;
        }
        if (err.clientClosed || ac.signal.aborted || res.destroyed) {
          log(`${req.method} ${url} -> client closed`);
          ac.abort();
          return;
        }
        throw err;
      }
    }
    res.end();
    log(`${req.method} ${url} -> ${upstream.status} ${Date.now() - started}ms ${body ? `${body.length}B` : ''} rewrite=${rewritten}${patterns ? ` patterns=${patterns}` : ''}`);
  } finally {
    res.off('close', onClose);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  startServer().then(() => {
    log(`glm-proxy on http://${HOST}:${PORT} -> ${UPSTREAM} (rewrite: tool_reference -> text, SE-233; tool schema pattern \\p{…} -> dropped)`);
  }).catch((err) => {
    log(`fatal: ${err.message}`);
    process.exit(1);
  });
}
