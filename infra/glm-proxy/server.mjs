#!/usr/bin/env node
// glm-proxy — рерайт-прокси только для GLM-сессий (SE-233).
//
// Зачем: валидатор Z.AI отвергает блоки `tool_reference` (перечень отложенных MCP-инструментов
// ToolSearch) в истории сообщений — Anthropic API их принимает, Z.AI отвечает 400 [1210]
// детерминированно (реплей 5/5 → 400, контроль 2/2 → 200, 13.12). Прокси конвертирует такие
// блоки в `text` до отправки upstream. Основной Claude Code и его headroom-прокси (:8787)
// не затронуты — GLM-сессии направляет сюда GLM_CODE_BASE_URL / glm_helper.py.
//
// Один headroom на Claude и GLM (владелец 16.12, вариант А): GLM Code → headroom :8787 (заголовки
// x-headroom-base-url = этот прокси, x-headroom-mode: passthrough) → glm-proxy → Z.AI. Настоящий ключ
// Z.AI в headroom не входит: count_tokens headroom всегда шлёт в api.anthropic.com, а Bearer-токен
// он запоминает для опроса подписки Anthropic. Сессия шлёт заменитель `sk-ant-api-glm-<16 hex>`
// (sha256 ключа; префикс sk-ant-api headroom не опрашивает), прокси меняет его на ключ из файлов
// GLM_PROXY_KEY_SOURCES. Неизвестный заменитель — 401 здесь, в Z.AI не уходит. Настоящий ключ
// (прямой путь сюда, без headroom) проходит как есть.
//
// Запуск: node infra/glm-proxy/server.mjs
//   env: GLM_PROXY_PORT=8792, GLM_PROXY_UPSTREAM, GLM_PROXY_KEY_SOURCES="файл[#ИМЯ[|ИМЯ]],…"
//   (dotenv-файл и имена переменных; без #ИМЯ — ключ = весь файл без пробелов)
// Проверка: curl -fsS http://127.0.0.1:8792/healthz   (?ref=<16 hex> — known: прокси знает ключ)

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

/** Заменитель ключа: первые 16 hex sha256. Не обратим; в логах и у Anthropic (count_tokens) — только он. */
export function keyRef(key) {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
}

/** "a.env#ZAI_API_KEY|GLM_API_KEY,b.key" → [{path, names}] (~ раскрывается). */
export function parseSources(spec) {
  return String(spec || '').split(',').map((x) => x.trim()).filter(Boolean).map((item) => {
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

/** Карта заменитель → ключ; файлы перечитываются, только если сменился mtime. Ошибка файла — без его ключей. */
export function keyStore(spec = process.env.GLM_PROXY_KEY_SOURCES) {
  const sources = parseSources(spec);
  let stamp = '';
  let map = new Map();
  return {
    lookup(ref) {
      const now = sources.map((s) => { try { return `${s.path}:${statSync(s.path).mtimeMs}`; } catch { return `${s.path}:-`; } }).join(';');
      if (now !== stamp) {
        const next = new Map();
        for (const s of sources) {
          let text = '';
          try { text = readFileSync(s.path, 'utf8'); } catch { continue; }
          for (const k of keysFromText(text, s.names)) next.set(keyRef(k), k);
        }
        map = next;
        stamp = now;
      }
      return map.get(ref);
    },
    get size() { this.lookup(''); return map.size; },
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

export function startServer({ port = PORT, upstream = UPSTREAM, keys = keyStore() } = {}) {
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
      const ref = String(req.headers.authorization || '').match(REF_RE);
      if (ref) {
        const key = keys.lookup(ref[1]);
        if (!key) {  // заменитель без ключа в Z.AI не уходит: там он бесполезен, а здесь виден сбой
          log(`${req.method} ${url} -> 401 unknown key ref ${ref[1]}`);
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error',
            message: `glm-proxy: key ref ${ref[1]} not found in GLM_PROXY_KEY_SOURCES` } }));
          return;
        }
        req.headers.authorization = `Bearer ${key}`;
      }
      let body = null;
      let rewritten = 0;
      if (req.method === 'POST') {
        const raw = await readBody(req);
        // быстрый путь: без tool_reference тело уходит как есть, без парсинга
        if (raw.includes('tool_reference') && (req.headers['content-type'] || '').includes('json')) {
          const parsed = JSON.parse(raw.toString('utf8'));
          rewritten = rewriteToolReferences(parsed).count;
          body = Buffer.from(JSON.stringify(parsed), 'utf8');
        } else {
          body = raw;
        }
      }
      await forwardTo(upstream, req, res, url, body, rewritten);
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

async function forwardTo(upstreamBase, req, res, url, body, rewritten) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers['content-length'];
  delete headers.connection;
  delete headers['accept-encoding'];
  const started = Date.now();
  let upstream;
  try {
    // строкой, не new URL(): абсолютный путь '/…' в URL-резолве затирает pathname базы
    const target = url.startsWith('/') ? `${upstreamBase.replace(/\/+$/, '')}${url}` : new URL(url, upstreamBase).href;
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      redirect: 'manual',
    });
  } catch (err) {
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
    for await (const chunk of upstream.body) {
      if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve));
    }
  }
  res.end();
  log(`${req.method} ${url} -> ${upstream.status} ${Date.now() - started}ms ${body ? `${body.length}B` : ''} rewrite=${rewritten}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  startServer().then(() => {
    log(`glm-proxy on http://${HOST}:${PORT} -> ${UPSTREAM} (rewrite: tool_reference -> text, SE-233)`);
  }).catch((err) => {
    log(`fatal: ${err.message}`);
    process.exit(1);
  });
}
