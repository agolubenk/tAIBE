// Sentry без SDK: ошибки, замеры (транзакции) и пульсы Cron-мониторов через Envelope API.
// Включён, только когда задан DSN (OQB_SENTRY_DSN/SENTRY_DSN или config.json → sentryDsn); без него — no-op.
// Запись уходит с таймаутом 5 с и не бросает наружу: недоступный Sentry не ломает бота.
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

const hex = (bytes) => randomBytes(bytes).toString('hex');
const nowSec = () => Date.now() / 1000;
let state = null;

/** Разбор DSN вида https://<key>@<host>[/prefix]/<project_id>. */
export function parseDsn(dsn) {
  try {
    const u = new URL(dsn);
    if (!u.username) return null;
    const segs = u.pathname.split('/').filter(Boolean);
    const projectId = segs.pop() ?? '';
    if (!/^\d+$/.test(projectId)) return null;
    const prefix = segs.length ? `/${segs.join('/')}` : '';
    return { origin: `${u.protocol}//${u.host}${prefix}`, publicKey: u.username, projectId };
  } catch {
    return null;
  }
}

/** Адрес приёма Cron-пульса для монитора. */
export function cronUrl(monitor, dsn) {
  const p = parseDsn(dsn);
  if (!p) return null;
  return `${p.origin}/api/${p.projectId}/cron/${encodeURIComponent(monitor)}/${p.publicKey}/`;
}

export function initSentry({ dsn, environment, release, serverName, tracesSampleRate, fetchImpl } = {}) {
  if (!dsn) { state = null; return false; }
  const p = parseDsn(dsn);
  if (!p) { state = null; console.warn('Sentry: DSN не разобран — выключен'); return false; }
  const rate = Number(tracesSampleRate);
  state = {
    dsn,
    ...p,
    environment: environment || 'production',
    release: release || undefined,
    serverName: serverName || 'owner-queue-bot',
    tracesSampleRate: Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0.2,
    fetchImpl: fetchImpl ?? fetch,
  };
  return true;
}

export function sentryEnabled() { return state !== null; }
export function resetSentryForTests() { state = null; }

function stackFrames(err) {
  const out = [];
  for (const line of String(err.stack || '').split('\n').slice(1)) {
    const m = line.match(/at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?$/);
    if (!m) continue;
    out.push({ function: m[1] || '<anonymous>', filename: m[2], lineno: Number(m[3]), colno: Number(m[4]), in_app: !m[2].includes('node_modules') });
  }
  return out.reverse();
}

function sendEnvelope(s, event) {
  const header = JSON.stringify({ event_id: String(event.event_id), sent_at: new Date().toISOString(), dsn: s.dsn, sdk: { name: 'taibe.owner-queue-bot', version: '1' } });
  const payload = JSON.stringify(event);
  const item = JSON.stringify({ type: event.type === 'transaction' ? 'transaction' : 'event', content_type: 'application/json', length: Buffer.byteLength(payload) });
  const url = `${s.origin}/api/${s.projectId}/envelope/`;
  const headers = {
    'Content-Type': 'application/x-sentry-envelope',
    'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=taibe-owner-queue-bot/1, sentry_key=${s.publicKey}`,
  };
  Promise.resolve(s.fetchImpl(url, { method: 'POST', headers, body: `${header}\n${item}\n${payload}\n`, signal: AbortSignal.timeout(5000) }))
    .then((res) => { if (!res.ok) console.warn(`Sentry: HTTP ${res.status}`); })
    .catch((err) => console.warn('Sentry недоступен:', err instanceof Error ? err.message : err));
}

function baseEvent(s, id) {
  return { event_id: id, timestamp: nowSec(), platform: 'node', environment: s.environment, release: s.release, server_name: s.serverName };
}

/** Ошибка в Sentry: scope.tags — метки (where, action), scope.extra — данные без секретов и токенов. */
export function captureException(err, scope = {}) {
  const s = state;
  if (!s) return;
  const e = err instanceof Error ? err : new Error(String(err));
  sendEnvelope(s, {
    ...baseEvent(s, hex(16)),
    level: scope.level || 'error',
    logger: 'owner-queue-bot',
    tags: scope.tags,
    extra: scope.extra,
    exception: { values: [{ type: e.name || 'Error', value: e.message, stacktrace: { frames: stackFrames(e) } }] },
  });
}

export function captureMessage(message, scope = {}) {
  const s = state;
  if (!s) return;
  sendEnvelope(s, {
    ...baseEvent(s, hex(16)),
    level: scope.level || 'info',
    logger: 'owner-queue-bot',
    logentry: { formatted: String(message).slice(0, 4000) },
    tags: scope.tags,
    extra: scope.extra,
  });
}

/**
 * Замер операции: при включённой трассировке отправляет транзакцию (op, name, длительность, теги).
 * Исключение пробрасывается как есть — его ловит и отправляет вызывающий код.
 */
export async function trace(op, name, fn, { tags, extra } = {}) {
  const s = state;
  if (!s || !(s.tracesSampleRate > 0 && Math.random() < s.tracesSampleRate)) return fn();
  const start = nowSec();
  const traceId = hex(16);
  const spanId = hex(8);
  let status = 'ok';
  try {
    return await fn();
  } catch (err) {
    status = 'internal_error';
    throw err;
  } finally {
    sendEnvelope(s, {
      ...baseEvent(s, hex(16)),
      type: 'transaction',
      level: 'info',
      transaction: name,
      start_timestamp: start,
      timestamp: nowSec(),
      logger: 'owner-queue-bot',
      tags: { ...(tags || {}), op },
      extra,
      contexts: { trace: { trace_id: traceId, span_id: spanId, op, status, sampled: true } },
      spans: [],
    });
  }
}

/** Пульс Cron-монитора (Sentry Crons): ok/error (и in_progress) с длительностью, если она известна. */
export async function cronCheckIn(monitor, status, { duration, checkInId } = {}) {
  const s = state;
  if (!s) return false;
  const url = cronUrl(monitor, s.dsn);
  if (!url) return false;
  const body = { check_in_id: checkInId || hex(16), monitor_slug: monitor, status, environment: s.environment, release: s.release };
  if (duration !== undefined) body.duration = Math.max(0, duration);
  try {
    const res = await s.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch (err) {
    console.warn('Sentry cron недоступен:', err instanceof Error ? err.message : err);
    return false;
  }
}
