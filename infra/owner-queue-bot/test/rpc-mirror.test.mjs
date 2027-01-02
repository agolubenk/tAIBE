// Транспорт RPC/WebSocket зеркала очереди (rpc-mirror.mjs): сборка снимка из документов items/checks/work,
// запись ответа через JSON-RPC queue.patch, подписка /ws и выбор адаптера OQB_CHANNEL=rpc.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NotReadyError, RpcMirror, answerData, buildSnapshot, itemFromDoc, itemState, textChunks,
} from '../rpc-mirror.mjs';
import { createMirror, mirrorKind } from '../mirror-kind.mjs';
import { CHANGED_ELSEWHERE } from '../save-confirm.mjs';

const itemDoc = (id, data, extra = {}) => ({ id, data, version: 1, createdAt: 1000, updatedAt: 2000, product: 'hr-helper', ...extra });
const checkDoc = (id, data) => ({ id, data, version: 1, createdAt: 1000, updatedAt: 2000, product: 'hr-helper' });

const FIXTURE_ITEMS = [
  itemDoc('d-1', {
    kind: 'decision', title: 'Выбрать вариант', added: '2026-12-01',
    body: 'Текст с `кодом` и ссылкой', links: [{ href: 'https://example.com/doc', text: 'документ' }],
    options: [{ id: 'yes', label: 'Да', hint: 'рекомендую' }, { id: 'no', label: 'Нет' }],
  }, { createdAt: 100 }),
  itemDoc('m-1', {
    kind: 'merge', title: '#42 — мёрж', added: '2026-12-02', chips: [['деплой', 'deploy']],
    body: 'Описание', cmd: 'gh pr merge 42 --merge',
  }, { createdAt: 200 }),
  itemDoc('i-1', {
    kind: 'inbox', title: 'Ошибка в бою', added: '2026-12-03', source: 'telegram-bot',
    inbox: { type: 'bug', urgency: 'now', severity: 'high', text: 'Падает всё', origin: '', receivedAt: '2026-12-03T10:00:00Z' },
  }, { createdAt: 300 }),
  itemDoc('i-2', {
    kind: 'inbox', title: 'Закрытое входящее', added: '2026-12-04',
    inbox: { type: 'idea', urgency: 'queue', text: 'Идея' },
  }, { createdAt: 400 }),
];

const FIXTURE_CHECKS = [
  checkDoc('d-1', { choice: 'yes', done: true, note: 'Согласен', at: '2026-12-27T09:00:00.000Z', ownerAt: '2026-12-27T09:00:00.000Z' }),
  checkDoc('i-2', { agentStatus: 'done', agentNote: 'сделано' }),
];

const FIXTURE_WORK = [
  { id: 'memo-login', data: { kind: 'memo', title: 'Вход на сервер', body: 'Инструкция', cmds: [{ label: 'ssh', cmd: 'ssh root@example.com' }] }, version: 1 },
];

test('open-rule: decision по choice, inbox по done/agentStatus, «ждёт вас снова» после blocked', () => {
  assert.equal(itemState('decision', {}), 'open');
  assert.equal(itemState('decision', { choice: 'yes' }), 'done');
  assert.equal(itemState('merge', { done: true }), 'done');
  assert.equal(itemState('inbox', { agentStatus: 'done' }), 'done');
  assert.equal(itemState('merge', {
    done: true, ownerAt: '2026-12-27T09:00:00Z', agentStatus: 'blocked', blockedAt: '2026-12-27T10:00:00Z',
  }), 'again');
  assert.equal(itemState('merge', {
    done: true, ownerAt: '2026-12-27T11:00:00Z', agentStatus: 'blocked', blockedAt: '2026-12-27T10:00:00Z',
  }), 'done');
});

test('textChunks: текст, markdown-код и блок кода-команды', () => {
  const parts = textChunks('Абзац с `кодом`\n\n```bash\necho hi\n```');
  assert.equal(parts.length, 2);
  assert.equal(parts[0].t, 'html');
  assert.match(parts[0].v, /<code>кодом<\/code>/);
  assert.deepEqual(parts[1], { t: 'cmd', v: 'echo hi' });
});

test('buildSnapshot: пункты, ответы, команды, разделы и памятки из work', () => {
  const snap = buildSnapshot({
    items: FIXTURE_ITEMS,
    checks: FIXTURE_CHECKS,
    work: FIXTURE_WORK,
    conn: { okAt: 123, errAt: 0, err: '', status: 0, fails: 0 },
    now: Date.parse('2026-12-27T09:05:00Z'),
  });
  assert.equal(snap.mode, 'shared');
  assert.equal(snap.items.length, 4);
  const d = snap.items.find((it) => it.id === 'd-1');
  assert.equal(d.done, true);
  assert.equal(d.hasCheckbox, false);
  assert.equal(d.options.find((o) => o.id === 'yes').pressed, true);
  assert.match(d.summary, /^✓ Да — Согласен/);
  assert.ok(d.parts.some((p) => p.t === 'html' && p.v.includes('<code>кодом</code>')));
  assert.ok(d.parts.some((p) => p.t === 'html' && p.v.includes('<a href="https://example.com/doc">документ</a>')));
  assert.match(d.saved, /^Сохранено \d\d:\d\d$/);

  const m = snap.items.find((it) => it.id === 'm-1');
  assert.equal(m.doneLabel, 'Влил');
  assert.equal(m.multiline, false);
  assert.deepEqual(m.parts.map((p) => p.t), ['html', 'cmd']);
  assert.equal(m.chips[0], 'деплой');
  assert.equal(m.parts[1].v, 'gh pr merge 42 --merge');

  const inbox = snap.items.find((it) => it.id === 'i-1');
  assert.ok(inbox.chips.includes('🐞 ошибка'));
  assert.ok(inbox.chips.includes('⚡ сейчас'));
  assert.ok(inbox.chips.includes('🟠 высокая'));
  assert.ok(inbox.chips.some((c) => c.startsWith('от: ')));
  const closedInbox = snap.items.find((it) => it.id === 'i-2');
  assert.equal(closedInbox.done, true);
  assert.equal(closedInbox.doneLabel, 'Принято');
  assert.equal(closedInbox.agentStatus, 'done');
  assert.equal(closedInbox.agentStatusText, 'сделано');

  const sec = Object.fromEntries(snap.sections.map((s) => [s.kind, s]));
  assert.equal(sec.decision.count, '1 ждут');
  assert.equal(sec.inbox.count, '2 ждут');
  assert.equal(snap.progress, `Открыто: ${snap.items.filter((it) => !it.done).length}`);
  assert.equal(snap.memos.length, 1);
  assert.deepEqual(snap.memos[0].cmds, [{ label: 'ssh', cmd: 'ssh root@example.com' }]);
  assert.ok(Array.isArray(snap.dash.report));
});

test('itemFromDoc: пункт «ждёт вас снова» получает метку и остаётся открытым', () => {
  const it = itemFromDoc('m-1', {
    kind: 'merge', title: 'Мёрж', body: 'текст',
  }, {
    done: true, ownerAt: '2026-12-27T09:00:00Z', agentStatus: 'blocked', blockedAt: '2026-12-27T10:00:00Z',
  });
  assert.equal(it.done, false);
  assert.equal(it.chips[0], 'ждёт вас снова');
});

test('itemFromDoc: executor мёржа едет в пункт, мусор и нет поля — пусто (IDEA-40)', () => {
  assert.equal(itemFromDoc('m-1', { kind: 'merge', title: 'Мёрж', executor: 'agent' }, {}).executor, 'agent');
  assert.equal(itemFromDoc('m-1', { kind: 'merge', title: 'Мёрж', executor: 'owner' }, {}).executor, 'owner');
  assert.equal(itemFromDoc('m-1', { kind: 'merge', title: 'Мёрж', executor: 'bogus' }, {}).executor, '');
  assert.equal(itemFromDoc('m-1', { kind: 'merge', title: 'Мёрж' }, {}).executor, '');
});

test('answerData: выбор, отметка, повторное открытие и заметка', () => {
  const at = '2026-12-27T09:00:00.000Z';
  assert.deepEqual(answerData('choose', 'yes', at), { choice: 'yes', done: true, at });
  assert.deepEqual(answerData('done', true, at), { done: true, at });
  assert.deepEqual(answerData('reopen', null, at), { choice: null, done: false, at });
  assert.deepEqual(answerData('note', 'вывод', at), { note: 'вывод', at });
  assert.equal(answerData('unknown', null, at), null);
});

class FakeWS {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.closed = false;
    FakeWS.instances.push(this);
  }
  close() { this.closed = true; }
  emit(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

function fakeFetch(routes, calls) {
  return async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined });
    const u = new URL(url);
    const key = `${init.method || 'GET'} ${u.pathname}${u.search}`;
    const handler = routes[key] ?? routes[u.pathname] ?? routes[`${init.method || 'GET'} ${u.pathname}`];
    if (!handler) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    const out = await handler(init.body ? JSON.parse(init.body) : undefined);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: out?.__status || 200, headers: { 'Content-Type': 'application/json' } });
  };
}

function makeMirror(routes, over = {}) {
  FakeWS.instances = [];
  const calls = [];
  const mirror = new RpcMirror({
    url: 'https://queue.example.com/queue',
    token: 'oq_test',
    log: () => {},
    fetch: fakeFetch(routes, calls),
    WebSocket: FakeWS,
    now: () => Date.parse('2026-12-27T09:05:00Z'),
    ...over,
  });
  return { mirror, calls };
}

const baseRoutes = () => ({
  'GET /api/oq/v1/db/items?open=1': () => ({ docs: FIXTURE_ITEMS }),
  'GET /api/oq/v1/db/checks': () => ({ docs: FIXTURE_CHECKS }),
  'GET /api/oq/v1/db/work': () => ({ docs: FIXTURE_WORK }),
  'GET /api/oq/v1/db/items/d-1': () => FIXTURE_ITEMS[0],
  'GET /api/oq/v1/db/checks/d-1': () => FIXTURE_CHECKS[0],
});

test('RpcMirror: start читает db/items?open=1, checks, work и подписывается на /ws с токеном', async () => {
  const { mirror, calls } = makeMirror(baseRoutes());
  await mirror.start();
  const urls = calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`);
  assert.ok(urls.includes('GET /api/oq/v1/db/items?open=1'));
  assert.ok(urls.includes('GET /api/oq/v1/db/checks'));
  assert.ok(urls.includes('GET /api/oq/v1/db/work'));
  assert.ok(calls.every((c) => c.headers.Authorization === 'Bearer oq_test'));
  assert.equal(FakeWS.instances.length, 1);
  assert.equal(FakeWS.instances[0].url, 'wss://queue.example.com/api/oq/v1/ws?token=oq_test');
  await mirror.stop();
  assert.equal(FakeWS.instances[0].closed, true);
});

test('RpcMirror: snapshot собирает снимок из ответов API', async () => {
  const { mirror } = makeMirror(baseRoutes());
  const snap = await mirror.snapshot();
  assert.equal(snap.items.find((it) => it.id === 'd-1').done, true);
  assert.equal(snap.items.find((it) => it.id === 'm-1').parts[1].v, 'gh pr merge 42 --merge');
  assert.equal(snap.memos.length, 1);
  assert.equal(snap.mode, 'shared');
  assert.ok(snap.conn.okAt > 0);
});

test('RpcMirror: snapshot([id]) читает db/items/<id> и db/checks/<id>, шапка — из последнего списка', async () => {
  const { mirror, calls } = makeMirror(baseRoutes());
  await mirror.snapshot();
  calls.length = 0;
  const part = await mirror.snapshot(['d-1']);
  assert.equal(part.items.length, 1);
  assert.equal(part.items[0].id, 'd-1');
  assert.equal(part.sections.find((s) => s.kind === 'decision').count, '1 ждут');
  const urls = calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
  assert.ok(urls.includes('GET /api/oq/v1/db/items/d-1'));
  assert.ok(urls.includes('GET /api/oq/v1/db/checks/d-1'));
});

test('RpcMirror: act пишет checks/<id> через JSON-RPC queue.patch и подтверждает по ответу', async () => {
  const routes = baseRoutes();
  let patch;
  routes['POST /api/oq/v1/rpc'] = (body) => {
    patch = body;
    return {
      jsonrpc: '2.0', id: body.id,
      result: { id: body.params.id, data: { ...body.params.data }, version: 2 },
    };
  };
  const { mirror } = makeMirror(routes);
  const res = await mirror.act('d-1', 'choose', 'yes', (d) => d.choice === 'yes' && d.done === true);
  assert.deepEqual(res, { ok: true, confirmed: true });
  assert.equal(patch.method, 'queue.patch');
  assert.equal(patch.params.collection, 'checks');
  assert.equal(patch.params.id, 'd-1');
  assert.deepEqual(patch.params.data, { choice: 'yes', done: true, at: '2026-12-27T09:05:00.000Z' });
});

test('RpcMirror: act — 409 от JSON-RPC возвращает понятную ошибку, сеть — NotReadyError', async () => {
  const routes = baseRoutes();
  routes['POST /api/oq/v1/rpc'] = (body) => ({
    jsonrpc: '2.0', id: body.id,
    error: { code: -32009, message: 'Ответ уже изменён в другом месте', data: { status: 409 } },
  });
  const { mirror } = makeMirror(routes);
  const res = await mirror.act('d-1', 'done', true, () => true);
  assert.deepEqual(res, { ok: false, error: CHANGED_ELSEWHERE });

  const failing = new RpcMirror({
    url: 'https://queue.example.com/queue', token: 'oq_test', log: () => {},
    fetch: async () => { throw new Error('ECONNREFUSED'); },
    WebSocket: null,
  });
  await assert.rejects(() => failing.act('d-1', 'done', true, () => true), (e) => e instanceof NotReadyError && e.reason === 'network');
});

test('RpcMirror: 401 на чтении — NotReadyError auth', async () => {
  const { mirror } = makeMirror({
    'GET /api/oq/v1/db/items?open=1': () => ({ __status: 401, error: 'unauthorized' }),
    'GET /api/oq/v1/db/checks': () => ({ docs: [] }),
    'GET /api/oq/v1/db/work': () => ({ docs: [] }),
  });
  await assert.rejects(() => mirror.snapshot(), (e) => e instanceof NotReadyError && e.reason === 'auth');
  assert.equal(mirror.conn.status, 401);
});

test('RpcMirror: 503 (Postgres недоступен) — NotReadyError с понятным текстом и статусом', async () => {
  const { mirror } = makeMirror({
    'GET /api/oq/v1/db/items?open=1': () => ({
      __status: 503, error: 'Хранилище очереди временно недоступно — повторите позже',
    }),
    'GET /api/oq/v1/db/checks': () => ({ docs: [] }),
    'GET /api/oq/v1/db/work': () => ({ docs: [] }),
  });
  await assert.rejects(
    () => mirror.snapshot(),
    (e) => e instanceof NotReadyError && e.reason === 'http' && e.status === 503 && /временно недоступно/.test(e.message),
  );
  assert.equal(mirror.conn.status, 503);
});

test('RpcMirror: queue.changed из WebSocket перечитывает коллекции и запоминает изменение', async () => {
  const routes = baseRoutes();
  let itemReads = 0;
  routes['GET /api/oq/v1/db/items?open=1'] = () => { itemReads++; return { docs: FIXTURE_ITEMS }; };
  const { mirror } = makeMirror(routes);
  await mirror.start();
  assert.equal(itemReads, 1);
  const changes = [];
  mirror.onChanged = (m) => changes.push(m);
  FakeWS.instances[0].emit({ jsonrpc: '2.0', method: 'queue.changed', params: { collection: 'checks', id: 'd-1', action: 'update' } });
  await mirror.refreshing;
  assert.equal(itemReads, 2);
  assert.deepEqual(mirror.lastChange, { collection: 'checks', id: 'd-1', action: 'update', at: Date.parse('2026-12-27T09:05:00Z') });
  assert.equal(changes.length, 1);
  await mirror.stop();
});

test('выбор адаптера: OQB_CHANNEL=rpc — RpcMirror, остальное — Chromium', async () => {
  assert.equal(mirrorKind({}), 'chromium');
  assert.equal(mirrorKind({ OQB_CHANNEL: 'chrome' }), 'chromium');
  assert.equal(mirrorKind({ OQB_CHANNEL: 'chromium' }), 'chromium');
  assert.equal(mirrorKind({ OQB_CHANNEL: 'rpc' }), 'rpc');
  assert.equal(mirrorKind({ OQB_CHANNEL: ' RPC ' }), 'rpc');

  const made = [];
  const fakeRpc = async () => ({ RpcMirror: class { constructor(opts) { made.push(['rpc', opts]); } } });
  const fakeChromium = async () => ({ ArtifactMirror: class { constructor(opts) { made.push(['chromium', opts]); } } });
  const opts = { token: 't', url: 'https://queue.example.com/queue' };
  await createMirror({ env: { OQB_CHANNEL: 'rpc' }, opts, rpc: fakeRpc, chromium: fakeChromium });
  await createMirror({ env: { OQB_CHANNEL: 'chrome' }, opts, rpc: fakeRpc, chromium: fakeChromium });
  assert.deepEqual(made, [['rpc', opts], ['chromium', opts]]);
});

test('Q-51: itemFromDoc отдаёт scheduledAt; отложенный пункт скрыт из снимка до срока', () => {
  const it = itemFromDoc('s-1', { kind: 'merge', title: 'Мёрж', scheduledAt: '2026-12-27T10:00:00Z' }, {});
  assert.equal(it.scheduledAt, '2026-12-27T10:00:00Z');
  const snap = buildSnapshot({
    items: [
      itemDoc('s-1', { kind: 'merge', title: 'Мёрж', scheduledAt: '2026-12-27T10:00:00Z' }),
      itemDoc('s-2', { kind: 'merge', title: 'Мёрж 2', scheduledAt: '2026-12-27T08:00:00Z' }),
    ],
    now: Date.parse('2026-12-27T09:05:00Z'),
  });
  assert.deepEqual(snap.items.map((i) => i.id), ['s-2']);
});

test('Q-51: RpcMirror.act snooze пишет scheduledAt в items/<id>, unsnooze снимает срок', async () => {
  const routes = baseRoutes();
  const patches = [];
  routes['POST /api/oq/v1/rpc'] = (body) => {
    patches.push(body);
    return { jsonrpc: '2.0', id: body.id, result: { id: body.params.id, data: { ...body.params.data }, version: 2 } };
  };
  const { mirror } = makeMirror(routes);
  const res = await mirror.act('m-1', 'snooze', 3600000, (d) => typeof d.scheduledAt === 'string' && Date.parse(d.scheduledAt) > Date.parse('2026-12-27T09:05:00Z'));
  assert.deepEqual(res, { ok: true, confirmed: true });
  assert.equal(patches[0].params.collection, 'items');
  assert.equal(patches[0].params.data.scheduledAt, '2026-12-27T10:05:00.000Z');
  const back = await mirror.act('m-1', 'unsnooze', null, (d) => !d.scheduledAt);
  assert.deepEqual(back, { ok: true, confirmed: true });
  assert.equal(patches[1].params.data.scheduledAt, null);
});

test('RpcMirror: screenshots и detailedSnapshot поднимают страницу на один вызов и закрывают её', async () => {
  const events = [];
  const fakePage = {
    async start() { events.push('start'); },
    async stop() { events.push('stop'); },
    async screenshots() { events.push('screenshots'); return [{ caption: 'График', buf: Buffer.from('x') }]; },
    async snapshot() { events.push('snapshot'); return { dash: { kpis: [{ value: '1', label: 'x' }] } }; },
  };
  let profile = '';
  const { mirror } = makeMirror(baseRoutes(), {
    loadPage: async ({ profileDir }) => { profile = profileDir; return fakePage; },
  });
  const shots = await mirror.screenshots();
  const snap = await mirror.detailedSnapshot();
  assert.equal(shots[0].caption, 'График');
  assert.equal(snap.dash.kpis[0].value, '1');
  assert.deepEqual(events, ['start', 'screenshots', 'stop', 'start', 'snapshot', 'stop']);
  assert.ok(profile.includes('oq-page-'));
});
