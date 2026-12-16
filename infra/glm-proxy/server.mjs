#!/usr/bin/env node
// glm-proxy — рерайт-прокси только для GLM-сессий (SE-233).
//
// Зачем: валидатор Z.AI отвергает блоки `tool_reference` (перечень отложенных MCP-инструментов
// ToolSearch) в истории сообщений — Anthropic API их принимает, Z.AI отвечает 400 [1210]
// детерминированно (реплей 5/5 → 400, контроль 2/2 → 200, 13.12). Прокси конвертирует такие
// блоки в `text` до отправки upstream. Основной Claude Code и его headroom-прокси (:8787)
// не затронуты — GLM-сессии направляет сюда GLM_CODE_BASE_URL / glm_helper.py.
//
// Слот под сжатие: GLM_PROXY_UPSTREAM (по умолчанию https://api.z.ai/api/anthropic) — когда
// headroom сможет нести чужой anthropic-upstream, цепочка станет glm-proxy → headroom → Z.AI
// одной переменной.
//
// Запуск: node infra/glm-proxy/server.mjs   (env: GLM_PROXY_PORT=8792, GLM_PROXY_UPSTREAM)
// Проверка: curl -fsS http://127.0.0.1:8792/healthz

import http from 'node:http';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.GLM_PROXY_PORT || 8792)  // 16.12: 8790 — UI консилиума (infra/ai-council config.toml gateway.port);
const HOST = '127.0.0.1';
const UPSTREAM = process.env.GLM_PROXY_UPSTREAM || 'https://api.z.ai/api/anthropic';
const MAX_BODY = 64 * 1024 * 1024; // 1M-контекст может дать большое тело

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

export function startServer({ port = PORT, upstream = UPSTREAM } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = req.url || '/';
      if (url === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, upstream }));
        return;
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
