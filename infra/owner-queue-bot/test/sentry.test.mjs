import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureException, captureMessage, cronCheckIn, cronUrl, initSentry, parseDsn, resetSentryForTests, sentryEnabled, trace } from '../sentry.mjs';

const DSN = 'https://abc123@o4511898867204096.ingest.de.sentry.io/4512668073132112';

function mockFetch() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: String(init?.body ?? ''), headers: init?.headers ?? {} });
    return { ok: true, status: 200 };
  };
  return { calls, fetchImpl };
}

const envelopeEvent = (body) => {
  const lines = body.split('\n').filter(Boolean);
  return { header: JSON.parse(lines[0]), item: JSON.parse(lines[1]), event: JSON.parse(lines[2]) };
};

test('DSN разбирается, адрес Cron-пульса строится', () => {
  assert.deepEqual(parseDsn(DSN), {
    origin: 'https://o4511898867204096.ingest.de.sentry.io',
    publicKey: 'abc123',
    projectId: '4512668073132112',
  });
  assert.equal(
    cronUrl('owner-queue-bot', DSN),
    'https://o4511898867204096.ingest.de.sentry.io/api/4512668073132112/cron/owner-queue-bot/abc123/',
  );
  assert.equal(parseDsn('не-dsn'), null);
  assert.equal(parseDsn('https://key@host/no-project'), null);
});

test('без DSN Sentry выключен и не шлёт запросы', async () => {
  resetSentryForTests();
  const { calls, fetchImpl } = mockFetch();
  assert.equal(initSentry({}), false);
  assert.equal(sentryEnabled(), false);
  captureException(new Error('тихо'));
  await trace('op', 'name', async () => 1);
  assert.equal(await cronCheckIn('owner-queue-bot', 'ok'), false);
  assert.equal(initSentry({ dsn: 'мусор', fetchImpl }), false);
  assert.equal(calls.length, 0);
});

test('ошибка уходит конвертом в /api/<project>/envelope/ с тегами и стеком', () => {
  resetSentryForTests();
  const { calls, fetchImpl } = mockFetch();
  assert.equal(initSentry({ dsn: DSN, environment: 'production', release: 'owner-queue-bot@1', fetchImpl, tracesSampleRate: 0 }), true);
  captureException(new RangeError('упало'), { tags: { where: 'callback' }, extra: { item: 'm-1' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://o4511898867204096.ingest.de.sentry.io/api/4512668073132112/envelope/');
  assert.match(calls[0].headers['X-Sentry-Auth'], /sentry_key=abc123/);
  const { header, item, event } = envelopeEvent(calls[0].body);
  assert.match(header.event_id, /^[0-9a-f]{32}$/);
  assert.equal(item.type, 'event');
  assert.equal(item.length, Buffer.byteLength(JSON.stringify(event)));
  assert.equal(event.platform, 'node');
  assert.equal(event.environment, 'production');
  assert.equal(event.release, 'owner-queue-bot@1');
  assert.deepEqual(event.tags, { where: 'callback' });
  assert.deepEqual(event.extra, { item: 'm-1' });
  assert.equal(event.exception.values[0].type, 'RangeError');
  assert.equal(event.exception.values[0].value, 'упало');
  assert.ok(Array.isArray(event.exception.values[0].stacktrace.frames));
});

test('сообщение уходит как logentry', () => {
  resetSentryForTests();
  const { calls, fetchImpl } = mockFetch();
  initSentry({ dsn: DSN, fetchImpl });
  captureMessage('бот встал', { level: 'fatal', tags: { where: 'watchdog' } });
  const { event } = envelopeEvent(calls[0].body);
  assert.equal(event.level, 'fatal');
  assert.equal(event.logentry.formatted, 'бот встал');
});

test('замер trace шлёт транзакцию, при ошибке — статус internal_error и проброс', async () => {
  resetSentryForTests();
  const { calls, fetchImpl } = mockFetch();
  initSentry({ dsn: DSN, fetchImpl, tracesSampleRate: 1, environment: 'production' });
  assert.equal(await trace('telegram.update', 'update:callback', async () => 7, { tags: { update: 'callback' } }), 7);
  const { event } = envelopeEvent(calls[0].body);
  assert.equal(event.type, 'transaction');
  assert.equal(event.transaction, 'update:callback');
  assert.deepEqual(event.tags, { update: 'callback', op: 'telegram.update' });
  assert.equal(event.contexts.trace.op, 'telegram.update');
  assert.equal(event.contexts.trace.status, 'ok');
  await assert.rejects(trace('telegram.update', 'update:message', async () => { throw new Error('бум'); }), /бум/);
  const second = envelopeEvent(calls[1].body).event;
  assert.equal(second.contexts.trace.status, 'internal_error');
});

test('нулевая доля замеров: транзакции не шлются, ошибки шлются', async () => {
  resetSentryForTests();
  const { calls, fetchImpl } = mockFetch();
  initSentry({ dsn: DSN, fetchImpl, tracesSampleRate: 0 });
  await trace('op', 'name', async () => 'ok');
  assert.equal(calls.length, 0);
  captureException(new Error('есть'));
  assert.equal(calls.length, 1);
});

test('пульс Cron-монитора уходит со статусом и длительностью', async () => {
  resetSentryForTests();
  const { calls, fetchImpl } = mockFetch();
  initSentry({ dsn: DSN, fetchImpl, environment: 'production' });
  assert.equal(await cronCheckIn('owner-queue-bot', 'error', { duration: 0.2 }), true);
  assert.equal(calls[0].url, 'https://o4511898867204096.ingest.de.sentry.io/api/4512668073132112/cron/owner-queue-bot/abc123/');
  assert.deepEqual(JSON.parse(calls[0].body), {
    check_in_id: JSON.parse(calls[0].body).check_in_id,
    monitor_slug: 'owner-queue-bot',
    status: 'error',
    environment: 'production',
    duration: 0.2,
  });
  assert.match(JSON.parse(calls[0].body).check_in_id, /^[0-9a-f]{32}$/);
  resetSentryForTests();
});
