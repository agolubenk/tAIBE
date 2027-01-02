// Тесты glm-proxy: SE-233 — рерайт tool_reference → text перед upstream.
// node --test infra/glm-proxy/test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyRef, keyStore, keysFromText, rewriteToolReferences, startServer, stripUnicodePatterns, unicodeTriggerInTools, waitDrain } from '../server.mjs';

/** Сырой HTTP-запрос: fetch не умеет request-line с абсолютным URI (так ходят HTTP-прокси-клиенты, curl -x). */
async function rawRequest(port, requestLine, auth) {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`${requestLine}\r\nHost: 127.0.0.1\r\nAuthorization: ${auth}\r\nConnection: close\r\n\r\n`);
    });
    let out = '';
    sock.on('data', (c) => { out += c; });
    sock.on('end', () => resolve(out));
    sock.on('error', reject);
  });
}

// Тесты не читают настоящие файлы ключей и Keychain (DEFAULT_SOURCES): пустой источник.
const NO_KEYS = keyStore('', { keychain: () => '' });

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

// Схема из MCP t-boards (19.12): `pattern` с \p{L} — Z.AI 400 [1210] при anthropic-beta и вызове инструмента в истории.
const boardsTool = () => ({
  name: 'mcp__hub__t-boards_1mcp_attach_form',
  description: 'Attach a form template',
  input_schema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    properties: {
      session: { type: 'string', pattern: '^[\\p{L}\\p{N} ._:/#-]{1,80}$' },
      code: { type: 'string', pattern: '^[A-Z]{2,5}$' },
      neg: { type: 'string', pattern: '^\\P{Lu}+$' },
      pattern: { type: 'string', description: 'аргумент с именем pattern — не ключ схемы' },
      list: { type: 'array', items: { anyOf: [{ type: 'string', pattern: '\\p{Lu}' }, { type: 'integer' }] } },
    },
    required: ['session'],
  },
});

test('patterns: \\p{…} и \\P{…} убираются на любой глубине, ASCII-pattern и свойство «pattern» остаются', () => {
  const tools = [boardsTool(), { name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }];
  const { count } = stripUnicodePatterns(tools);
  assert.equal(count, 3);
  const props = tools[0].input_schema.properties;
  assert.equal(props.session.pattern, undefined);
  assert.equal(props.neg.pattern, undefined);
  assert.equal(props.list.items.anyOf[0].pattern, undefined);
  assert.equal(props.code.pattern, '^[A-Z]{2,5}$');
  assert.deepEqual(props.pattern, { type: 'string', description: 'аргумент с именем pattern — не ключ схемы' });
  assert.equal(props.session.type, 'string');
  assert.equal(stripUnicodePatterns(tools).count, 0, 'второй проход без замен');
});

test('OPS-131: триггер \\p{ считается только в схеме tools, не в тексте истории', () => {
  const tools = JSON.stringify([boardsTool()]);
  assert.equal(unicodeTriggerInTools(JSON.stringify({ model: 'x', tools: [boardsTool()], messages: [] })), true);
  assert.equal(unicodeTriggerInTools(JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'баг про \\p{L} в regex' }], tools: [{ name: 'Read' }] })), false);
  assert.equal(unicodeTriggerInTools(JSON.stringify({ model: 'x', tools: [{ name: 'Read' }], messages: [{ role: 'user', content: '\\P{Lu}' }] })), false);
  assert.equal(unicodeTriggerInTools(JSON.stringify({ model: 'x', messages: [{ role: 'user', content: '\\P{Lu}' }] })), false);
  assert.equal(unicodeTriggerInTools(JSON.stringify({ model: 'x', messages: [{ role: 'user', content: tools }] })), false, 'tools только строкой в сообщении — не триггер');
})

test('patterns: нет tools или не массив — без ошибки, 0', () => {
  assert.equal(stripUnicodePatterns(undefined).count, 0);
  assert.equal(stripUnicodePatterns({}).count, 0);
  assert.equal(stripUnicodePatterns([null, 1, { name: 'x' }]).count, 0);
});

test('e2e: pattern с \\p{…} не уходит в upstream, тело без него — дословно', async () => {
  const seen = [];
  const upstream = http.createServer((ureq, ures) => {
    const chunks = [];
    ureq.on('data', (c) => chunks.push(c));
    ureq.on('end', () => {
      seen.push(Buffer.concat(chunks).toString('utf8'));
      ures.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  const upstreamPort = await listen(upstream);
  const proxy = await startServer({ port: 0, upstream: `http://127.0.0.1:${upstreamPort}`, keys: NO_KEYS });
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const post = (body) => fetch(`${base}/v1/messages?beta=true`, {
    method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body,
  });
  try {
    const req = { model: 'glm-5.3', tools: [boardsTool()], messages: [{ role: 'user', content: 'Кириллица и \\p{L} в тексте' }] };
    assert.equal((await post(JSON.stringify(req))).status, 200);
    const sent = JSON.parse(seen[0]);
    assert.equal(sent.tools[0].input_schema.properties.session.pattern, undefined);
    assert.equal(sent.tools[0].input_schema.properties.code.pattern, '^[A-Z]{2,5}$');
    assert.equal(sent.messages[0].content, 'Кириллица и \\p{L} в тексте', 'текст сообщений не трогается');

    // \\p{ только в тексте сообщения: парсинг был, замен нет — тело уходит байт в байт
    const raw = JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'regex \\p{L}' }] });
    assert.equal((await post(raw)).status, 200);
    assert.equal(seen[1], raw);
  } finally {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
  }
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
  const proxy = await startServer({ port: 0, upstream: `http://127.0.0.1:${upstreamPort}`, keys: NO_KEYS });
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
  const proxy = await startServer({ port: 0, upstream: 'http://127.0.0.1:1', keys: NO_KEYS });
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

test('e2e: обрыв клиента посреди потока закрывает upstream, а не висит', async () => {
  let upstreamClosed;
  const closed = new Promise((resolve) => { upstreamClosed = resolve; });
  const upstream = http.createServer((ureq, ures) => {
    ureq.resume();
    ures.writeHead(200, { 'content-type': 'text/event-stream' });
    ures.write('data: first\n\n');
    ures.on('close', () => upstreamClosed());
  });
  const upstreamPort = await listen(upstream);
  const proxy = await startServer({ port: 0, upstream: `http://127.0.0.1:${upstreamPort}`, keys: NO_KEYS });
  const net = await import('node:net');
  const body = '{"messages":[]}';
  try {
    await new Promise((resolve, reject) => {
      const sock = net.connect(proxy.address().port, '127.0.0.1', () => {
        sock.write(`POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      });
      let got = '';
      const timer = setTimeout(() => reject(new Error('no response chunk')), 2000);
      sock.on('data', (c) => {
        got += c;
        if (got.includes('data: first')) { clearTimeout(timer); sock.destroy(); resolve(); }
      });
      sock.on('error', () => {});
    });
    const ok = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      closed.then(() => { clearTimeout(timer); resolve(true); });
    });
    assert.equal(ok, true, 'upstream-соединение закрыто после обрыва клиента');
  } finally {
    await new Promise((r) => proxy.close(r));
    upstream.closeAllConnections?.();
    await new Promise((r) => upstream.close(r));
  }
});

test('waitDrain: молчащий клиент без обрыва TCP — дедлайн простоя, drain и close будят сразу', async () => {
  const stalled = new EventEmitter();
  const started = Date.now();
  await assert.rejects(waitDrain(stalled, 40), (err) => err.drainIdle === true);
  assert.ok(Date.now() - started >= 30, 'ждёт дедлайн, а не падает сразу');

  const drained = new EventEmitter();
  const waiting = waitDrain(drained, 2000);
  drained.emit('drain');
  await waiting;

  const closed = new EventEmitter();
  const waitClosed = waitDrain(closed, 2000);
  closed.emit('close');
  await assert.rejects(waitClosed, (err) => err.clientClosed === true);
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
  const store = keyStore(`${f}#ZAI_API_KEY,${join(dir, 'missing.key')}`, { keychain: () => '' });
  assert.equal(store.lookup(keyRef('first')), 'first');
  writeFileSync(f, 'ZAI_API_KEY=second\n');
  const later = Date.now() / 1000 + 5;
  utimesSync(f, later, later);  // mtime заведомо другой, даже если запись попала в ту же миллисекунду
  assert.equal(store.lookup(keyRef('second')), 'second');
  assert.equal(store.lookup(keyRef('first')), 'first');  // ключ убрали из файла — живые сессии не падают в 401
});

test('keys: Keychain на старте и повтор после промаха не чаще раза в минуту, в фоне', async () => {
  let t = 0;
  const later = [];
  const store = keyStore('keychain:ZAI_CODING_API_KEY', {
    keychain: (name) => (name === 'ZAI_CODING_API_KEY' ? 'from-keychain' : ''),
    keychainLater: (name) => { later.push(name); return Promise.resolve('rotated'); },
    now: () => t,
  });
  assert.equal(store.lookup(keyRef('from-keychain')), 'from-keychain');
  assert.equal(store.lookup(keyRef('rotated')), undefined);
  assert.equal(later.length, 0);  // старт был только что: повтора нет
  t = 61_000;
  assert.equal(store.lookup(keyRef('rotated')), undefined);  // промах запускает фоновое чтение
  await new Promise((r) => setImmediate(r));
  assert.equal(store.lookup(keyRef('rotated')), 'rotated');
  store.lookup(keyRef('nope'));
  assert.equal(later.length, 1);  // минута не прошла — второго чтения нет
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
    keys: keyStore(`${join(dir, 'k.env')}#ZAI_API_KEY`, { keychain: () => '' }) });
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const post = (auth, path = '/v1/messages') => fetch(`${base}${path}`, { method: 'POST',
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
    // ревью 16.12, безопасность: заменитель — только на API модели и только в свой upstream
    const seenBefore = seen.length;
    const other = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer sk-ant-api-glm-${ref}` } });
    assert.equal(other.status, 401);
    const climb = await post(`Bearer sk-ant-api-glm-${ref}`, '/v1/messages/../../paas/v4/x');
    assert.equal(climb.status, 401);
    assert.equal(seen.length, seenBefore, 'заменитель вне /v1/messages не уходит upstream');
    const abs = await rawRequest(proxy.address().port, 'GET http://127.0.0.1:9/steal HTTP/1.1', `Bearer sk-ant-api-glm-${ref}`);
    assert.match(abs, /^HTTP\/1\.1 400/);
    assert.equal(seen.length, seenBefore, 'абсолютный URI не уходит никуда');
  } finally {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
  }
});
