// node --test infra/owner-queue-mcp/test — продукт сессии (фаза 4a, OPS-51): какой токен берёт MCP и чьи входящие
// передаёт --relay. Консоль поддельная, HOME — временный: журнал автопередачи не пишется в настоящий дом.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const SERVER = new URL('../server.mjs', import.meta.url).pathname;
// Продукт, которого нет ни в одном Keychain: проверка отката на OQ_TOKEN не зависит от машины.
const NO_TOKEN_PRODUCT = 'zz-oq-test';

const INBOX = (id, product) => ({
  id, version: 1, ...(product ? { product } : {}),
  data: { kind: 'inbox', title: `Задача ${id}`, added: '2026-11-13', inbox: { type: 'task', urgency: 'now', receivedAt: new Date().toISOString() } },
});

// delta — консоль с /changes (OPS-50): тогда полный /db/items отвечает 500, чтобы тест видел, что автопередача на дельте.
async function consoleFake({ delta = false, status = 0 } = {}) {
  const seen = { auth: [], beats: [], paths: [] };
  const srv = createServer((req, res) => {
    seen.auth.push(req.headers.authorization);
    seen.paths.push(req.url);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (status) { res.statusCode = status; return res.end('{"error":"нет доступа"}'); }
      if (req.url === '/api/oq/v1/relay' && req.method === 'PUT') {
        seen.beats.push(JSON.parse(body));
        return res.end('{"alive":true,"sessions":[],"relayed":{},"products":{}}');
      }
      if (delta && req.url.startsWith('/api/oq/v1/changes')) {
        const items = [INBOX('i-hr'), INBOX('i-hr2', 'hr-helper'), INBOX('i-tb', 'taibe')];
        const none = { docs: [], removed: [] };
        return res.end(JSON.stringify(req.url.includes('since=')
          ? { cursor: 'b1.2', changes: { checks: none, items: none, work: none } }
          : { full: true, cursor: 'b1.1', collections: { checks: { docs: [] }, items: { docs: items }, work: { docs: [] } } }));
      }
      if (delta && req.url.startsWith('/api/oq/v1/db/')) { res.statusCode = 500; return res.end('{"error":"полный список в тесте дельты"}'); }
      if (req.url.startsWith('/api/oq/v1/db/items')) {
        return res.end(JSON.stringify({ docs: [INBOX('i-hr'), INBOX('i-hr2', 'hr-helper'), INBOX('i-tb', 'taibe')] }));
      }
      if (req.url.startsWith('/api/oq/v1/db/checks')) return res.end('{"docs":[]}');
      res.statusCode = 404;
      res.end('{"error":"нет"}');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port, seen, close: () => srv.close() };
}

// Временные HOME — один список на файл, удаляются после всех тестов: прогон не оставляет каталогов в $TMPDIR.
const homes = [];
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

function env(port, extra) {
  const home = mkdtempSync(join(tmpdir(), 'oq-home-'));
  homes.push(home);
  const e = { ...process.env, OQ_URL: `http://127.0.0.1:${port}`, OQ_TOKEN: 'hr-token', HOME: home, ...extra };
  for (const k of ['OQ_PRODUCT', 'TAIBE_PRODUCT', 'OQ_TOKEN_taibe']) if (!(k in extra)) delete e[k];
  return e;
}

async function listOnce(port, extra) {
  const child = spawn(process.execPath, [SERVER], { env: env(port, extra), stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const reply = new Promise((resolve) => lines.once('line', resolve));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'oq_list', arguments: { collection: 'items', limit: 1 } } })}\n`);
  await reply;
  child.kill();
}

test('продукт сессии: OQ_PRODUCT, иначе TAIBE_PRODUCT, иначе hr-helper; имя токена — OQ_TOKEN или OQ_TOKEN_<slug>', async () => {
  process.env.OQ_TOKEN ??= 'test-token';
  process.env.OQ_PRODUCT = 'hr-helper'; // импорт сервера не ходит в Keychain: продукт основной, его токен — в env
  const { sessionProduct, tokenName } = await import('../server.mjs');
  assert.equal(sessionProduct({}), 'hr-helper');
  assert.equal(sessionProduct({ TAIBE_PRODUCT: 'taibe' }), 'taibe');
  assert.equal(sessionProduct({ OQ_PRODUCT: 'taibe', TAIBE_PRODUCT: 'hr-helper' }), 'taibe');
  // Опечатка продукта — не hr-helper, а «не определён» (ревью #173, цепочка): ни токена HR, ни очереди HR.
  assert.equal(sessionProduct({ OQ_PRODUCT: 'Не slug' }), null);
  assert.equal(sessionProduct({ OQ_PRODUCT: 'Taibe', TAIBE_PRODUCT: 'taibe' }), null);
  assert.equal(tokenName('hr-helper'), 'OQ_TOKEN');
  assert.equal(tokenName('taibe'), 'OQ_TOKEN_taibe');
});

test('аргументы --relay: неясный продукт или имя — ошибка, а не молчаливый hr-helper (ревью #173)', async () => {
  process.env.OQ_TOKEN ??= 'test-token';
  process.env.OQ_PRODUCT = 'hr-helper';
  const { relayArgs, productFromEnv } = await import('../server.mjs');
  const ok = { product: 'hr-helper', error: '' };
  assert.deepEqual(relayArgs(['n', 's', '--relay', 'sess'], ok), { session: 'sess', product: 'hr-helper' });
  assert.deepEqual(relayArgs(['n', 's', '--relay', 'sess', '--product', 'taibe'], ok), { session: 'sess', product: 'taibe' });
  assert.match(relayArgs(['n', 's', '--relay', 'sess', '--product'], ok).error, /не slug/);
  assert.match(relayArgs(['n', 's', '--relay', 'sess', '--product', 'Taibe'], ok).error, /не slug/);
  assert.match(relayArgs(['n', 's', '--relay', '--product', 'taibe'], ok).error, /нет имени сессии/);
  assert.match(relayArgs(['n', 's', '--relay', 'sess'], productFromEnv({ TAIBE_PRODUCT: 'taibe_v2' })).error, /TAIBE_PRODUCT/);
  // OPS-69, п. 1: лишний аргумент после имени сессии — отказ, а не молча продукт из env.
  assert.match(relayArgs(['n', 's', '--relay', 'sess', 'taibe'], ok).error, /лишний аргумент/);
  assert.match(relayArgs(['n', 's', '--relay', 'sess', '--product', 'taibe', '--product', 'hr-helper'], ok).error, /дважды/);
  // OPS-69, п. 3: имя проверяется в relayArgs — Monitor видит причину, а не exit 2 без строки.
  assert.match(relayArgs(['n', 's', '--relay', 'имя сессии'], ok).error, /не подходит/);
  assert.match(relayArgs(['n', 's', '--relay', '__proto__'], ok).error, /не подходит/);
  // Неверный OQ_PRODUCT не прячется за верным TAIBE_PRODUCT.
  assert.match(productFromEnv({ OQ_PRODUCT: 'TAIBE', TAIBE_PRODUCT: 'taibe' }).error, /OQ_PRODUCT/);
});

test('--relay продукта без своего токена не стартует: строка в stdout (Monitor будит сессию) и код 2', async (t) => {
  const fake = await consoleFake();
  t.after(fake.close);
  const child = spawn(process.execPath, [SERVER, '--relay', 'sess-1', '--product', NO_TOKEN_PRODUCT], {
    env: env(fake.port, {}), stdio: ['ignore', 'pipe', 'ignore'],
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 2);
  assert.match(out, new RegExp(`Автопередача не запущена: нет OQ_TOKEN_${NO_TOKEN_PRODUCT}`));
  assert.equal(fake.seen.auth.length, 0); // чужим токеном в консоль не ходил
});

test('сессия taibe ходит в очередь своим токеном; токена продукта нет — прежним OQ_TOKEN', async (t) => {
  const fake = await consoleFake();
  t.after(fake.close);
  await listOnce(fake.port, { TAIBE_PRODUCT: 'taibe', OQ_TOKEN_taibe: 'tb-token' });
  assert.equal(fake.seen.auth.at(-1), 'Bearer tb-token');
  await listOnce(fake.port, { TAIBE_PRODUCT: NO_TOKEN_PRODUCT });
  assert.equal(fake.seen.auth.at(-1), 'Bearer hr-token');
  await listOnce(fake.port, {});
  assert.equal(fake.seen.auth.at(-1), 'Bearer hr-token');
});

test('откат на OQ_TOKEN виден модели: instructions и описание инструментов (ревью #173)', async (t) => {
  const fake = await consoleFake();
  t.after(fake.close);
  const child = spawn(process.execPath, [SERVER], { env: env(fake.port, { TAIBE_PRODUCT: NO_TOKEN_PRODUCT }), stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const next = () => new Promise((resolve) => lines.once('line', (l) => resolve(JSON.parse(l).result)));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  assert.match((await next()).instructions, new RegExp(`токена OQ_TOKEN_${NO_TOKEN_PRODUCT} нет`));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  const put = (await next()).tools.find((x) => x.name === 'oq_put');
  assert.match(put.description, /ВНИМАНИЕ: продукт сессии/);
});

test('опечатка OQ_PRODUCT при верном TAIBE_PRODUCT: в консоль не ходит ни с каким токеном, модель видит причину (ревью #173)', async (t) => {
  const fake = await consoleFake();
  t.after(fake.close);
  const child = spawn(process.execPath, [SERVER], {
    env: env(fake.port, { OQ_PRODUCT: 'Taibe', TAIBE_PRODUCT: 'taibe', OQ_TOKEN_taibe: 'tb-token' }), stdio: ['pipe', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const next = () => new Promise((resolve) => lines.once('line', (l) => resolve(JSON.parse(l))));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  assert.match((await next()).result.instructions, /OQ_PRODUCT=«Taibe».*очередь недоступна/);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'oq_list', arguments: { collection: 'items', limit: 1 } } })}\n`);
  const r = await next();
  assert.match(JSON.stringify(r), /Продукт сессии не определён/);
  assert.equal(fake.seen.auth.length, 0);
});

test('--relay --product taibe: будит сессию только входящими taibe и отмечается за taibe своим токеном', async (t) => {
  const fake = await consoleFake();
  t.after(fake.close);
  const child = spawn(process.execPath, [SERVER, '--relay', 'taibe-coord-1', '--product', 'taibe'], {
    env: env(fake.port, { OQ_TOKEN_taibe: 'tb-token' }), stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const first = await new Promise((resolve) => lines.once('line', resolve));
  assert.match(first, /^Возьми входящее i-tb /);
  // Отметка — после строк прохода; ждём её не дольше 5 с.
  for (let i = 0; i < 50 && !fake.seen.beats.length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(fake.seen.beats[0], { session: 'taibe-coord-1', relayed: ['i-tb'], product: 'taibe' });
  assert.ok(fake.seen.auth.every((a) => a === 'Bearer tb-token'));
});

test('--relay на дельте /changes (карточка HR Q-38): входящие передаются, полный /db/* не читается', { timeout: 15_000 }, async (t) => {
  const fake = await consoleFake({ delta: true });
  t.after(fake.close);
  const child = spawn(process.execPath, [SERVER, '--relay', 'hr-coord-1'], { env: env(fake.port, {}), stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const got = [];
  await new Promise((resolve) => { lines.on('line', (l) => { got.push(l); if (got.length === 2) resolve(); }); });
  assert.deepEqual(got.map((l) => l.split(' ')[2]).sort(), ['i-hr', 'i-hr2']);
  assert.ok(fake.seen.paths.some((p) => p.startsWith('/api/oq/v1/changes?col=checks,items')), 'автопередаче — только checks и items');
  assert.ok(!fake.seen.paths.some((p) => p.includes('work')));
  assert.ok(!fake.seen.paths.some((p) => p.startsWith('/api/oq/v1/db/')), 'полный список не запрошен');
});

test('--relay: токен не видит продукт (403) — одна строка в stdout и выход 2, а не отметки каждые 20 с (OPS-69, п. 5)', { timeout: 15_000 }, async (t) => {
  const fake = await consoleFake({ status: 403 });
  t.after(fake.close);
  const child = spawn(process.execPath, [SERVER, '--relay', 'hr-coord-1'], { env: env(fake.port, {}), stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const out = [];
  createInterface({ input: child.stdout }).on('line', (l) => out.push(l));
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 2);
  assert.equal(out.length, 1, out.join('\n'));
  assert.match(out[0], /^Автопередача остановлена: токен не видит продукт hr-helper \(HTTP 403\)/);
});

// OPS-69, п. 6: `execFileSync` без таймаута вешал старт MCP при запертой связке ключей. Подставной `bash` в PATH
// «висит» 30 с — сервер обязан ответить на initialize, оборвав секрет через таймаут (~5 с).
test('MCP стартует, даже если чтение секрета висит: у execFileSync есть таймаут (OPS-69, п. 6)', { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oq-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hang = join(dir, 'bash');
  writeFileSync(hang, '#!/bin/sh\nsleep 30\n');
  chmodSync(hang, 0o755);
  const hangSec = join(dir, 'security');
  writeFileSync(hangSec, '#!/bin/sh\nsleep 30\n');
  chmodSync(hangSec, 0o755);
  const child = spawn(process.execPath, [SERVER], {
    env: env(1, { PATH: `${dir}:${process.env.PATH}`, OQ_TOKEN: '' }), stdio: ['pipe', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const started = Date.now();
  const lines = createInterface({ input: child.stdout });
  const reply = new Promise((resolve) => lines.once('line', resolve));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  const line = await reply;
  assert.match(line, /"protocolVersion"/);
  assert.ok(Date.now() - started < 12_000, `ответ через ${Date.now() - started} мс — таймаут не сработал`);
});
