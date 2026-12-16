// Тесты glm-proxy: SE-233 — рерайт tool_reference → text перед upstream.
// node --test infra/glm-proxy/test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyRef, keyStore, keysFromText, rewriteToolReferences, startServer } from '../server.mjs';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Ядровое сообщение из реплея 13.12 (транскрипт d9adb553): tool_result с четырьмя tool_reference.
const poisonMsg = {
  role: 'user',
  content: [
    {
      type: 'tool_result',
      tool_use_id: 'call_590d804e74644f7caf7b1fdd',
      content: [
        { type: 'tool_reference', tool_name: 'mcp__plugin_claude-mem_mcp-search__work_state_read' },
        { type: 'tool_reference', tool_name: 'mcp__owner-queue__oq_list' },
      ],
    },
  ],
};

test('rewrite: tool_reference внутри tool_result.content заменяется на text с именем', () => {
  const body = { model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }, structuredClone(poisonMsg)] };
  const { count } = rewriteToolReferences(body);
  assert.equal(count, 2);
  const rewritten = body.messages[1].content[0].content;
  assert.deepEqual(rewritten, [
    { type: 'text', text: 'tool_reference: mcp__plugin_claude-mem_mcp-search__work_state_read' },
    { type: 'text', text: 'tool_reference: mcp__owner-queue__oq_list' },
  ]);
});

test('rewrite: безымянный tool_reference не валится, обычные блоки не трогаются', () => {
  const body = {
    messages: [
      { role: 'user', content: [{ type: 'tool_reference' }, { type: 'text', text: 'ok' }] },
    ],
  };
  const { count } = rewriteToolReferences(body);
  assert.equal(count, 1);
  assert.deepEqual(body.messages[0].content, [
    { type: 'text', text: 'tool_reference: (unnamed)' },
    { type: 'text', text: 'ok' },
  ]);
});

test('rewrite: идемпотентен — второй проход без замен', () => {
  const body = structuredClone(poisonMsg);
  rewriteToolReferences(body);
  assert.equal(rewriteToolReferences(body).count, 0);
});

test('rewrite: тело без tool_reference не меняется', () => {
  const body = { model: 'x', messages: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }], system: [{ type: 'text', text: 'sys' }] };
  const before = JSON.stringify(body);
  const { count } = rewriteToolReferences(body);
  assert.equal(count, 0);
  assert.equal(JSON.stringify(body), before);
});

test('e2e: путь и заголовки проходят, tool_reference выпадает, ответ и SSE стримятся', async () => {
  const seen = [];
  const upstream = http.createServer((ureq, ures) => {
    const chunks = [];
    ureq.on('data', (c) => chunks.push(c));
    ureq.on('end', () => {
      seen.push({ url: ureq.url, auth: ureq.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
      if (ureq.url.startsWith('/v1/messages')) {
        ures.writeHead(200, { 'content-type': 'text/event-stream' });
        ures.write('event: message_start\n\n');
        setTimeout(() => {
          ures.end('event: message_stop\n\n');
        }, 30);
      } else {
        ures.writeHead(404).end('no');
      }
    });
  });
  const upstreamPort = await listen(upstream);
  const proxy = await startServer({ port: 0, upstream: `http://127.0.0.1:${upstreamPort}` });
  const proxyPort = proxy.address().port;
  const base = `http://127.0.0.1:${proxyPort}`;

  try {
    // healthz отвечает сам прокси, upstream не дёргается
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(seen.length, 0);

    // ядовитый POST: rewrite до upstream, авторизация как есть, путь дословно
    const req = {
      model: 'glm-5.3',
      max_tokens: 16,
      stream: true,
      messages: [{ role: 'user', content: 'q' }, structuredClone(poisonMsg)],
    };
    const resp = await fetch(`${base}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-key', 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(req),
    });
    assert.equal(resp.status, 200);
    const sse = await resp.text();
    assert.match(sse, /message_start/);
    assert.match(sse, /message_stop/); // стрим не проглотил хвост
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, '/v1/messages?beta=true');
    assert.equal(seen[0].auth, 'Bearer test-key');
    assert.ok(!seen[0].body.includes('"type":"tool_reference"'), 'upstream не должен видеть блоки tool_reference');
    assert.match(seen[0].body, /tool_reference: mcp__owner-queue__oq_list/);

    // чистый POST: быстрый путь, тело уходит как есть
    const resp2 = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer k2', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'clean' }] }),
    });
    assert.equal(resp2.status, 200);
    assert.equal(seen[1].body, JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'clean' }] }));
  } finally {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('e2e: upstream недоступен → 502 с телом api_error', async () => {
  const proxy = await startServer({ port: 0, upstream: 'http://127.0.0.1:1' });
  const port = proxy.address().port;
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(resp.status, 502);
    const err = await resp.json();
    assert.equal(err.type, 'error');
    assert.equal(err.error.type, 'api_error');
  } finally {
    await new Promise((r) => proxy.close(r));
  }
});

test('keys: dotenv по именам (export, кавычки, комментарии) и файл целиком', () => {
  const env = '# c\nexport ZAI_API_KEY="k-one"\nOTHER=x\nGLM_API_KEY=\'k-two\'\n';
  assert.deepEqual(keysFromText(env, ['ZAI_API_KEY', 'GLM_API_KEY']), ['k-one', 'k-two']);
  assert.deepEqual(keysFromText(' k-raw \n', []), ['k-raw']);
  assert.deepEqual(keysFromText('', []), []);
  assert.match(keyRef('k-one'), /^[0-9a-f]{16}$/);
});

test('keys: файл перечитывается при смене, битый путь не роняет', () => {
  const dir = mkdtempSync(join(tmpdir(), 'glmkeys-'));
  const f = join(dir, 'a.env');
  writeFileSync(f, 'ZAI_API_KEY=first\n');
  const store = keyStore(`${f}#ZAI_API_KEY,${join(dir, 'missing.key')}`);
  assert.equal(store.lookup(keyRef('first')), 'first');
  writeFileSync(f, 'ZAI_API_KEY=second\n');
  const later = Date.now() / 1000 + 5;
  utimesSync(f, later, later);  // mtime заведомо другой, даже если запись попала в ту же миллисекунду
  assert.equal(store.lookup(keyRef('first')), undefined);
  assert.equal(store.lookup(keyRef('second')), 'second');
});

test('e2e: заменитель меняется на ключ, неизвестный — 401 без upstream, настоящий ключ проходит', async () => {
  const seen = [];
  const upstream = http.createServer((ureq, ures) => {
    ureq.resume();
    ureq.on('end', () => { seen.push(ureq.headers.authorization); ures.writeHead(200, { 'content-type': 'application/json' }).end('{}'); });
  });
  const upstreamPort = await listen(upstream);
  const dir = mkdtempSync(join(tmpdir(), 'glmkeys-'));
  writeFileSync(join(dir, 'k.env'), 'ZAI_API_KEY=real-secret\n');
  const proxy = await startServer({ port: 0, upstream: `http://127.0.0.1:${upstreamPort}`,
    keys: keyStore(`${join(dir, 'k.env')}#ZAI_API_KEY`) });
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const post = (auth) => fetch(`${base}/v1/messages`, { method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' }, body: '{"messages":[]}' });
  try {
    const ref = keyRef('real-secret');
    assert.equal((await post(`Bearer sk-ant-api-glm-${ref}`)).status, 200);
    assert.deepEqual(seen, ['Bearer real-secret']);
    const miss = await post('Bearer sk-ant-api-glm-0000000000000000');
    assert.equal(miss.status, 401);
    assert.match((await miss.json()).error.message, /not found/);
    assert.equal(seen.length, 1, 'неизвестный заменитель не должен уходить upstream');
    assert.equal((await post('Bearer direct-key')).status, 200);
    assert.equal(seen[1], 'Bearer direct-key');
    const h = await (await fetch(`${base}/healthz?ref=${ref}`)).json();
    assert.deepEqual([h.keySwap, h.keyRefs, h.known], [true, 1, true]);
    assert.equal((await (await fetch(`${base}/healthz?ref=zz`)).json()).known, false);
  } finally {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
  }
});
