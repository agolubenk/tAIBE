// Зеркало очереди без браузера (docs/specs/queue-rust.md, фаза 7): тот же интерфейс, что у ArtifactMirror
// (start/stop/reload/snapshot/act/screenshots), но чтение и запись идут через HTTP /api/oq/v1 (db/items?open=1,
// db/<col>, db/<col>/<id>, JSON-RPC POST /rpc), а изменения приходят подпиской WebSocket /api/oq/v1/ws
// (queue.ready, queue.changed). Снимок собирается из документов items/checks/work по тем же правилам, что
// показывает страница /queue; HTML тела — подмножество Telegram (b, i, code, pre, a и переводы строк).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotReadyError } from './mirror-errors.mjs';
import { CHANGED_ELSEWHERE } from './save-confirm.mjs';

export { NotReadyError };

const OP_TIMEOUT = 45_000;

const SECTION_DEFS = [
  { kind: 'decision', title: 'Решения' },
  { kind: 'permit', title: 'Разрешения' },
  { kind: 'merge', title: 'Мёржи' },
  { kind: 'server', title: 'На сервере' },
  { kind: 'check', title: 'Проверить руками' },
  { kind: 'inbox', title: 'Входящие' },
  { kind: 'prompt', title: 'Промпты агентам' },
];

const LABELS = {
  merge: { done: 'Влил', field: 'Комментарий: номер деплоя, ошибки' },
  server: { done: 'Выполнил', field: 'Вставьте сюда вывод команды' },
  check: { done: 'Проверил', field: 'Что не сработало' },
  decision: { field: 'Комментарий' },
  permit: { field: 'Условия или причина' },
  inbox: { done: 'Принято', field: 'Уточнение для агента' },
  prompt: { done: 'Готово', field: 'Заметка агенту' },
};
const ST_LABEL = { taken: 'взял', doing: 'в работе', done: 'сделано', blocked: 'ждёт', planned: 'в плане' };
const INBOX_TYPE = { bug: '🐞 ошибка', idea: '💡 идея', task: '📝 задача', alert: '🚨 алерт' };
const INBOX_URGENCY = { now: '⚡ сейчас', queue: '🗂 в очередь' };
const INBOX_SEVERITY = { critical: '🔴 критично', high: '🟠 высокая', medium: 'средняя', low: 'низкая' };
const ID_RE = /^[A-Za-z0-9_.~:@+-]{1,80}$/;

const TIME_FMT = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });

function timeText(v) {
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  try { return TIME_FMT.format(d); } catch { return ''; }
}

const escHtml = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const escAttr = (s) => escHtml(s).replace(/"/g, '&quot;');

/** Правило открытости пункта — как у API ?open=1 и страницы (open-rule.ts). */
export function itemState(kind, c) {
  const check = c || {};
  const answered = kind === 'decision' || kind === 'permit' ? !!check.choice : kind === 'inbox' || kind === 'prompt' ? !!check.done || check.agentStatus === 'done' : !!check.done;
  if (!answered) return 'open';
  const blocked = typeof check.blockedAt === 'string' ? check.blockedAt : check.agentAt;
  const answeredAt = typeof check.ownerAt === 'string' ? check.ownerAt : check.at;
  const again = check.agentStatus === 'blocked' && typeof blocked === 'string' && typeof answeredAt === 'string'
    && Date.parse(blocked) > Date.parse(answeredAt);
  const changed = typeof check.cmdChangedAt === 'string' && typeof answeredAt === 'string'
    && Date.parse(check.cmdChangedAt) >= Date.parse(answeredAt);
  return again || changed ? 'again' : 'done';
}

function looksLikeCode(text) {
  const t = text.trim();
  if (!t) return false;
  if (/^\s*(?:[-*•]|\d+[.)])\s+/.test(t)) return false;
  if (/^(WITH|SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|EXPLAIN|SHOW|BEGIN|COMMIT|SET|FROM|WHERE|JOIN|ANALYZE|VACUUM)\b/i.test(t)) return true;
  if (/^(?:\$|#)?\s*(curl|wget|ssh|scp|git|docker|kubectl|node|npm|pnpm|yarn|python3?|bash|sh|cd|export|sudo|systemctl|journalctl|psql|mysql|sqlite3|grep|sed|awk|cat|ls|tail|head|find|chmod|cp|mv|rm|tar|base64)\b/.test(t)) return true;
  return t.split('\n').length >= 2 && /[{};]/.test(t)
    && /(?:^|\n)\s*(?:[A-Za-z_][\w]*\s*(?:=|\(|\{)|SELECT\b|FROM\b|WHERE\b|JOIN\b|UNION\b|BEGIN\b|COMMIT\b|function\b|const\b|let\b|var\b)/i.test(t);
}

const inlineHtml = (s) => escHtml(s).replace(/`([^`]+)`/g, '<code>$1</code>');

function textHtml(block) {
  const out = [];
  let para = [];
  let list = null;
  const flushPara = () => { if (para.length) { out.push(inlineHtml(para.join('\n'))); para = []; } };
  const flushList = () => { if (list) { out.push(list.items.join('\n')); list = null; } };
  for (const line of block) {
    const mb = /^\s*[-*•]\s+(.*)$/.exec(line);
    const mn = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (mb) {
      flushPara();
      if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; }
      list.items.push('• ' + inlineHtml(mb[1]));
    } else if (mn) {
      flushPara();
      const n = Number(mn[1]);
      if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', start: n, items: [] }; }
      const idx = n !== list.start + list.items.length ? n : list.items.length + 1;
      list.items.push(`${idx}. ` + inlineHtml(mn[2]));
    } else if (!line.trim()) {
      flushPara(); flushList();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushList(); flushPara();
  return out.join('\n\n');
}

/** Текст тела пункта → части снимка: команды ({t:'cmd'}) и HTML ({t:'html'}). */
export function textChunks(text, maxLen = 12_000) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const lines = text.slice(0, maxLen).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let block = [];
  const flush = () => {
    while (block.length && !block[0].trim()) block.shift();
    while (block.length && !block[block.length - 1].trim()) block.pop();
    if (!block.length) return;
    const raw = block.join('\n');
    if (looksLikeCode(raw)) out.push({ t: 'cmd', v: raw });
    else {
      const html = textHtml(block);
      if (html) out.push({ t: 'html', v: html });
    }
    block = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)\s*([\w-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const mark = fence[1];
      const code = [];
      for (i++; i < lines.length; i++) {
        const close = /^\s*(```+|~~~+)\s*$/.exec(lines[i]);
        if (close && close[1].slice(0, 3) === mark.slice(0, 3)) break;
        code.push(lines[i]);
      }
      out.push({ t: 'cmd', v: code.join('\n') });
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    block.push(line);
  }
  flush();
  return out;
}

function linksHtml(links) {
  if (!Array.isArray(links)) return '';
  const out = [];
  for (const l of links.slice(0, 8)) {
    if (!l || typeof l.href !== 'string' || !/^https:\/\/[^\s"<>]+$/.test(l.href)) continue;
    const text = typeof l.text === 'string' && l.text ? l.text.slice(0, 120) : l.href;
    out.push(`<a href="${escAttr(l.href)}">${escHtml(text)}</a>`);
  }
  return out.join(' · ');
}

function inboxBody(data) {
  const ib = data.inbox && typeof data.inbox === 'object' ? data.inbox : null;
  if (!ib || typeof ib.text !== 'string') return typeof data.body === 'string' ? data.body : '';
  const meta = (typeof ib.origin === 'string' && ib.origin ? 'Переслано: ' + ib.origin.slice(0, 200) : 'Своё сообщение')
    + (typeof ib.receivedAt === 'string' && !Number.isNaN(Date.parse(ib.receivedAt)) ? ' · получено ' + timeText(ib.receivedAt) + ' МСК' : '')
    + (ib.hasMedia === true ? ' · во вложении фото или файл (в Telegram)' : '');
  const shown = ib.text.length > 1500 ? ib.text.slice(0, 1500) + '… (полный текст — у агента через MCP)' : ib.text;
  return `${meta}\n\n${shown}`;
}

function itemParts(data) {
  const parts = [];
  const pushChunks = (chunks) => { for (const p of chunks) if (p && p.v) parts.push(p); };
  const body = data.kind === 'inbox' ? inboxBody(data) : (typeof data.body === 'string' ? data.body : '');
  pushChunks(textChunks(body, 12_000));
  const links = linksHtml(data.links);
  if (links) parts.push({ t: 'html', v: links });
  if (typeof data.cmd === 'string' && data.cmd) parts.push({ t: 'cmd', v: data.cmd.slice(0, 8000) });
  if (typeof data.after === 'string' && data.after) pushChunks(textChunks(data.after, 12_000));
  if (typeof data.cmd2 === 'string' && data.cmd2) parts.push({ t: 'cmd', v: data.cmd2.slice(0, 8000) });
  if (typeof data.after2 === 'string' && data.after2) pushChunks(textChunks(data.after2, 12_000));
  return parts;
}

function itemChips(data) {
  const chips = [];
  if (Array.isArray(data.chips)) {
    for (const c of data.chips) {
      const text = Array.isArray(c) ? c[0] : c;
      if (typeof text === 'string' && text) chips.push(text.slice(0, 40));
    }
  }
  if (typeof data.source === 'string' && data.source) chips.push('от: ' + data.source.slice(0, 40));
  const sch = typeof data.scheduledAt === 'string' || typeof data.scheduledAt === 'number' ? Date.parse(data.scheduledAt) : NaN;
  if (!Number.isNaN(sch)) chips.push('⏳ ждёт до ' + timeText(sch));
  if (data.kind === 'inbox') {
    const ib = data.inbox && typeof data.inbox === 'object' ? data.inbox : null;
    if (ib) {
      const ibChips = [];
      if (INBOX_TYPE[ib.type]) ibChips.push(INBOX_TYPE[ib.type]);
      if (INBOX_URGENCY[ib.urgency]) ibChips.push(INBOX_URGENCY[ib.urgency]);
      if (INBOX_SEVERITY[ib.severity]) ibChips.push(INBOX_SEVERITY[ib.severity]);
      return [...ibChips, ...chips.filter((c) => c.startsWith('от: '))].slice(0, 6);
    }
  }
  return chips.slice(0, 6);
}

/** Документ items/<id> + checks/<id> → пункт снимка (форма — как у snapshotPage страницы /queue). */
export function itemFromDoc(id, data, check) {
  if (!ID_RE.test(String(id || ''))) return null;
  if (!data || typeof data !== 'object' || typeof data.title !== 'string' || !LABELS[data.kind] || data.archived === true) return null;
  const kind = data.kind;
  const c = check && typeof check === 'object' ? check : {};
  const state = itemState(kind, c);
  const done = state === 'done';
  let options = [];
  if (kind === 'decision' || kind === 'permit') {
    const raw = Array.isArray(data.options) ? data.options : [];
    options = raw.filter((o) => o && typeof o.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(o.id) && typeof o.label === 'string')
      .map((o) => ({
        id: o.id,
        label: o.label.slice(0, 120),
        hint: typeof o.hint === 'string' ? o.hint.slice(0, 60) : '',
        pressed: c.choice === o.id,
      }))
      .slice(0, 5);
    if (!options.length && !(data.grilling && typeof data.grilling === 'object')) return null;
  }
  const chips = itemChips(data);
  if (state === 'again') chips.unshift('ждёт вас снова');
  const chosen = options.find((o) => o.id === c.choice);
  const doneLabel = LABELS[kind].done || '';
  const note = typeof c.note === 'string' ? c.note : '';
  const summary = done
    ? '✓ ' + (chosen ? chosen.label : (doneLabel || 'Сделано')) + (note ? ' — ' + note.slice(0, 140) : '')
    : '';
  const agentStatus = typeof c.agentStatus === 'string' ? c.agentStatus : '';
  const at = typeof c.at === 'string' ? c.at : '';
  return {
    id: String(id),
    kind,
    src: 'db',
    title: data.title.slice(0, 300),
    chips: chips.slice(0, 8),
    done,
    parts: itemParts(data),
    options,
    hasCheckbox: kind !== 'decision' && kind !== 'permit',
    // Мёрж: кто вливает (executor пункта) — при агенте кнопки «Влить» у владельца нет.
    executor: kind === 'merge' && (data.executor === 'agent' || data.executor === 'owner') ? data.executor : '',
    doneLabel,
    fieldLabel: (typeof data.field === 'string' ? data.field.slice(0, 120) : '') || LABELS[kind].field || '',
    multiline: kind === 'server',
    note,
    summary,
    agentStatus,
    agentStatusText: agentStatus ? (ST_LABEL[agentStatus] || agentStatus) : '',
    agentNote: typeof c.agentNote === 'string' ? c.agentNote : '',
    holder: '',
    saved: at && !Number.isNaN(Date.parse(at)) ? 'Сохранено ' + timeText(at) : '',
    saveErr: false,
    scheduledAt: typeof data.scheduledAt === 'string' && !Number.isNaN(Date.parse(data.scheduledAt)) ? data.scheduledAt : '',
  };
}

function sortItems(items) {
  const added = (it) => it.added || '';
  items.sort((a, b) => (added(a) < added(b) ? -1 : added(a) > added(b) ? 1 : 0)
    || (a.createdAt - b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return items;
}

function memosOf(work) {
  const out = [];
  for (const doc of work || []) {
    const d = doc && doc.data;
    if (!d || d.kind !== 'memo' || d.archived === true || typeof d.title !== 'string' || !d.title.trim()) continue;
    const cmds = (Array.isArray(d.cmds) ? d.cmds : [])
      .filter((cmd) => cmd && typeof cmd.cmd === 'string' && cmd.cmd.trim())
      .slice(0, 10)
      .map((cmd) => ({ label: String(cmd.label || '').slice(0, 200), cmd: cmd.cmd.slice(0, 4000) }));
    out.push({ id: String(doc.id || ''), title: d.title.slice(0, 200), body: String(d.body || '').slice(0, 4000), cmds });
  }
  return out;
}

/**
 * Снимок из документов (чистая функция — для тестов и обоих snapshot-вызовов).
 * items — показываемые пункты; headerItems — все открытые пункты для шапки/счётчиков (у снимка одного пункта
 * это последний полный список открытых, чтобы mergeItems не затёр шапку).
 */
export function buildSnapshot({ items = [], headerItems = items, checks = [], work = [], conn = null, now = Date.now(), checkedAt } = {}) {
  const checksMap = new Map();
  for (const c of checks) {
    if (c && c.id) checksMap.set(c.id, c.data || {});
  }
  const rowsOf = (list) => (Array.isArray(list) ? list : []).map((doc) => {
    const meta = doc && typeof doc === 'object' ? doc : {};
    return { doc };
  }).filter((r) => r.doc && typeof r.doc.id === 'string' && r.doc.data && typeof r.doc.data === 'object');
  const toItem = (doc) => {
    const it = itemFromDoc(doc.id, doc.data, checksMap.get(doc.id));
    if (!it) return null;
    return {
      ...it,
      added: typeof doc.data.added === 'string' ? doc.data.added.slice(0, 10) : '',
      createdAt: Number(doc.createdAt || 0),
      updatedAt: Number(doc.updatedAt || 0),
    };
  };
  // Отложенные (scheduledAt в будущем) скрыты до срока — как на странице /queue (is-waiting).
  const waiting = (it) => !!it.scheduledAt && Date.parse(it.scheduledAt) > now;
  const headerAll = rowsOf(headerItems).map((r) => toItem(r.doc)).filter(Boolean).filter((it) => !waiting(it));
  const shown = rowsOf(items).map((r) => toItem(r.doc)).filter(Boolean).filter((it) => !waiting(it));
  sortItems(headerAll);
  sortItems(shown);
  const strip = (it) => { const { added, createdAt, updatedAt, ...rest } = it; return rest; };
  const sections = SECTION_DEFS.map(({ kind, title }) => {
    const all = headerAll.filter((it) => it.kind === kind);
    const done = all.filter((it) => it.done).length;
    return { kind, title, count: `${all.length} ждут`, note: '', done };
  });
  const openCount = headerAll.filter((it) => !it.done).length;
  const stamp = checkedAt || ('обновлено ' + timeText(now));
  return {
    conn,
    title: 'Очередь задач',
    lede: '',
    guide: '',
    sshGuide: '',
    memos: memosOf(work),
    news: [],
    checkedAt: stamp,
    mode: 'shared',
    modeText: 'Ответы сохраняются и видны агенту',
    progress: `Открыто: ${openCount}`,
    sections,
    items: shown.map(strip),
    dash: { asof: stamp, kpis: [], status: [], lag: [], report: [] },
    footer: '',
  };
}

/** Данные для сохранения ответа владельца в checks/<id> (JSON-RPC queue.patch, слияние полей). */
export function answerData(op, value, at) {
  if (op === 'choose') return { choice: String(value), done: true, at };
  if (op === 'done') return { done: !!value, at };
  if (op === 'reopen') return { choice: null, done: false, at };
  if (op === 'note') return { note: String(value ?? ''), at };
  return null;
}

const isDoc = (d) => !!d && typeof d === 'object' && typeof d.id === 'string' && d.data && typeof d.data === 'object';

async function errorMessage(res) {
  const text = await res.text().catch(() => '');
  try {
    const body = JSON.parse(text);
    if (body && typeof body.error === 'string') return body.error;
    if (body && body.error && typeof body.error.message === 'string') return body.error.message;
  } catch { /* не JSON */ }
  return text.slice(0, 300);
}

export class RpcMirror {
  constructor({
    url, token = '', log = console.log,
    fetch: fetchImpl = globalThis.fetch,
    WebSocket: WS = globalThis.WebSocket,
    now = Date.now, onChanged,
    loadPage = null,
  }) {
    const base = new URL(url);
    this.origin = base.origin;
    this.httpBase = `${base.origin}/api/oq/v1`;
    this.wsBase = this.httpBase.replace(/^http/, 'ws');
    this.token = token;
    this.url = url;
    this.log = typeof log === 'function' ? log : (...a) => log?.log?.(...a);
    // Браузер нужен только для того, чего пока нет в API: скриншоты «Хода работ» и его отчёт (dash).
    // Обычная работа — RPC/WebSocket без Chromium; там, где нужна страница, поднимаем её на один вызов.
    this.loadPage = loadPage;
    this.fetchImpl = fetchImpl;
    this.WebSocketClass = WS;
    this.now = now;
    this.onChanged = onChanged;
    this.cache = { items: [], checks: [], work: [] };
    this.loaded = false;
    this.broken = false;
    this.openedAt = this.now();
    this.generation = 0;
    this.conn = { okAt: 0, errAt: 0, err: '', status: 0, fails: 0 };
    this.rpcId = 0;
    this.wsSocket = null;
    this.wsOpen = false;
    this.wsTries = 0;
    this.wsTimer = null;
    this.stopped = false;
    this.refreshing = null;
    this.refreshAgain = false;
    this.lastChange = null;
  }

  _noteOk() {
    this.conn.okAt = this.now();
    this.conn.fails = 0;
  }

  _noteErr(message, status) {
    this.conn.errAt = this.now();
    this.conn.err = String(message || '').slice(0, 200);
    this.conn.status = Number(status) || 0;
    this.conn.fails = (this.conn.fails || 0) + 1;
  }

  async _request(method, path, body) {
    const headers = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await this.fetchImpl(this.httpBase + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(OP_TIMEOUT) : undefined,
      });
    } catch (e) {
      const err = new NotReadyError(`Консоль недоступна: ${e.message || e}`, 'network');
      this._noteErr(err.message, 0);
      throw err;
    }
    return res;
  }

  async _fail(res) {
    const message = await errorMessage(res);
    if (res.status === 401 || res.status === 403) {
      const err = new NotReadyError(`Консоль не приняла токен бота (HTTP ${res.status})`, 'auth');
      this._noteErr(err.message, res.status);
      throw err;
    }
    const err = new NotReadyError(message || `Консоль ответила HTTP ${res.status}`, 'http');
    err.status = res.status;
    this._noteErr(err.message, res.status);
    throw err;
  }

  async _readCollection(col, query = '') {
    const res = await this._request('GET', `/db/${col}${query}`);
    if (!res.ok) return this._fail(res);
    const body = await res.json().catch(() => null);
    if (!body || !Array.isArray(body.docs)) {
      const err = new NotReadyError('Консоль вернула не список документов', 'bad-response');
      this._noteErr(err.message, res.status);
      throw err;
    }
    return body.docs.filter(isDoc);
  }

  async _readDoc(col, id) {
    const res = await this._request('GET', `/db/${col}/${encodeURIComponent(id)}`);
    if (res.status === 404) return null;
    if (!res.ok) return this._fail(res);
    const body = await res.json().catch(() => null);
    return isDoc(body) ? body : null;
  }

  async _rpc(method, params) {
    const id = ++this.rpcId;
    const res = await this._request('POST', '/rpc', { jsonrpc: '2.0', id, method, params });
    if (!res.ok) return this._fail(res);
    const body = await res.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      const err = new NotReadyError('Консоль вернула не JSON-RPC', 'bad-response');
      this._noteErr(err.message, res.status);
      throw err;
    }
    this._noteOk();
    return body;
  }

  /** Перечитать items?open=1 + checks + work и запомнить снимок коллекций. */
  async refresh() {
    const [items, checks, work] = await Promise.all([
      this._readCollection('items', '?open=1'),
      this._readCollection('checks'),
      this._readCollection('work'),
    ]);
    this.cache = { items, checks, work };
    this.loaded = true;
    this._noteOk();
    return this.cache;
  }

  _refreshSoon() {
    if (this.refreshing) { this.refreshAgain = true; return this.refreshing; }
    this.refreshing = this.refresh().catch((e) => {
      this.log('обновление по WebSocket:', e.message || e);
    }).finally(() => {
      const again = this.refreshAgain;
      this.refreshAgain = false;
      this.refreshing = null;
      if (again) this._refreshSoon();
    });
    return this.refreshing;
  }

  _onWsMessage(raw) {
    const text = typeof raw === 'string' ? raw : raw?.toString?.() ?? '';
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.method === 'queue.ready') {
      if (!this.loaded) this._refreshSoon();
      return;
    }
    if (msg.method !== 'queue.changed') return;
    this.lastChange = { collection: msg.params?.collection || '', id: msg.params?.id || '', action: msg.params?.action || '', at: this.now() };
    try { this.onChanged?.(msg); } catch (e) { this.log('onChanged:', e.message || e); }
    this._refreshSoon();
  }

  _closeWs() {
    if (this.wsTimer) { clearTimeout(this.wsTimer); this.wsTimer = null; }
    const sock = this.wsSocket;
    this.wsSocket = null;
    this.wsOpen = false;
    try { sock?.close?.(); } catch { /* уже закрыт */ }
  }

  _connectWs() {
    if (this.stopped || typeof this.WebSocketClass !== 'function') return;
    this._closeWs();
    const url = `${this.wsBase}/ws?token=${encodeURIComponent(this.token)}`;
    let sock;
    try { sock = new this.WebSocketClass(url); } catch (e) {
      this.log('WebSocket не создан:', e.message || e);
      this._wsRetry();
      return;
    }
    this.wsSocket = sock;
    sock.onopen = () => {
      if (this.wsSocket !== sock) return;
      this.wsOpen = true;
      this.wsTries = 0;
    };
    sock.onmessage = (ev) => {
      if (this.wsSocket !== sock) return;
      this._onWsMessage(ev?.data ?? ev);
    };
    sock.onclose = sock.onerror = () => {
      if (this.wsSocket !== sock) return;
      this.wsSocket = null;
      this.wsOpen = false;
      this._wsRetry();
    };
  }

  _wsRetry() {
    if (this.stopped) return;
    const delay = [1000, 2000, 5000, 15000, 30000][Math.min(this.wsTries, 4)];
    this.wsTries++;
    if (this.wsTimer) clearTimeout(this.wsTimer);
    this.wsTimer = setTimeout(() => { this.wsTimer = null; this._connectWs(); }, delay);
    this.wsTimer?.unref?.();
  }

  async start() {
    this.broken = false;
    this.stopped = false;
    this.openedAt = this.now();
    this.generation++;
    await this.refresh();
    this._connectWs();
  }

  async stop() {
    this.stopped = true;
    this._closeWs();
  }

  async restart(reason) {
    this.log(`перезапуск зеркала RPC: ${reason}`);
    await this.stop();
    await this.start();
  }

  reload() {
    return (async () => {
      this._closeWs();
      this.openedAt = this.now();
      this.generation++;
      await this.refresh();
      this.stopped = false;
      this._connectWs();
    })();
  }

  /**
   * Снимок очереди. Без ids — все открытые пункты (db/items?open=1) + checks + work; с ids — только эти пункты
   * (db/items/<id>, db/checks/<id>), шапка и счётчики — из последних открытых.
   */
  async snapshot(ids = null) {
    try {
      const only = Array.isArray(ids) ? [...new Set(ids.map(String))] : null;
      if (!only) {
        await this.refresh();
        return buildSnapshot({ ...this.cache, headerItems: this.cache.items, items: this.cache.items, conn: { ...this.conn }, now: this.now() });
      }
      const cache = this.loaded ? this.cache : await this.refresh();
      const pairs = await Promise.all(only.map(async (id) => {
        const [item, check] = await Promise.all([this._readDoc('items', id), this._readDoc('checks', id)]);
        return { item, check };
      }));
      const itemDocs = pairs.map((p) => p.item).filter(Boolean);
      const fetchedChecks = pairs.map((p) => p.check).filter(Boolean);
      const byId = new Map(fetchedChecks.map((c) => [c.id, c]));
      const checks = cache.checks.map((c) => byId.get(c.id) || c);
      for (const c of fetchedChecks) if (!cache.checks.some((x) => x.id === c.id)) checks.push(c);
      return buildSnapshot({
        items: itemDocs,
        headerItems: cache.items,
        checks,
        work: cache.work,
        conn: { ...this.conn },
        now: this.now(),
      });
    } catch (e) {
      if (e instanceof NotReadyError) throw e;
      throw new NotReadyError(`Снимок очереди не получен: ${e.message || e}`, 'snapshot');
    }
  }

  /** Ответ владельца через JSON-RPC queue.patch в checks/<id>; подтверждение — по возвращённой записи. */
  async act(id, op, value, expect) {
    if (op === 'snooze' || op === 'unsnooze') {
      const scheduledAt = op === 'snooze' ? new Date(this.now() + Number(value)).toISOString() : null;
      let body;
      try {
        body = await this._rpc('queue.patch', { collection: 'items', id, data: { scheduledAt } });
      } catch (e) {
        if (e instanceof NotReadyError) throw e;
        return { ok: false, error: e.message || String(e) };
      }
      if (body.error) return { ok: false, error: body.error.message || 'Не удалось отложить пункт' };
      const doc = body.result || {};
      const saved = doc.data && typeof doc.data === 'object' ? doc.data : doc;
      this._applyItemWrite(id, doc);
      const confirmed = typeof expect === 'function' ? !!expect(saved) : true;
      return { ok: true, confirmed };
    }
    const data = answerData(op, value, new Date(this.now()).toISOString());
    if (!data) return { ok: false, error: 'Неизвестное действие' };
    // Оптимистичная блокировка как у страницы: если ответ уже изменили с другого устройства, сервер вернёт 409,
    // а не затёртый молча ответ. Время последнего ответа — из кэша этого зеркала.
    const cur = this.cache.checks.find((c) => c.id === id);
    const ifAnswerAt = cur && cur.data && typeof cur.data.at === 'string' && cur.data.at ? cur.data.at : undefined;
    let body;
    try {
      body = await this._rpc('queue.patch', ifAnswerAt ? { collection: 'checks', id, data, ifAnswerAt } : { collection: 'checks', id, data });
    } catch (e) {
      if (e instanceof NotReadyError) throw e;
      return { ok: false, error: e.message || String(e) };
    }
    if (body.error) {
      const status = body.error.data?.status;
      if (body.error.code === -32009 || status === 409) return { ok: false, error: CHANGED_ELSEWHERE };
      return { ok: false, error: body.error.message || 'Не удалось сохранить ответ' };
    }
    const doc = body.result || {};
    const saved = doc.data && typeof doc.data === 'object' ? doc.data : doc;
    this._applyCheckWrite(id, doc);
    const confirmed = typeof expect === 'function' ? !!expect(saved) : true;
    return { ok: true, confirmed };
  }

  _applyCheckWrite(id, doc) {
    if (!doc || typeof doc !== 'object' || !doc.data || typeof doc.data !== 'object') return;
    const row = { id, data: doc.data, version: doc.version, updatedAt: doc.updatedAt, createdAt: doc.createdAt };
    const idx = this.cache.checks.findIndex((c) => c.id === id);
    if (idx >= 0) this.cache.checks[idx] = { ...this.cache.checks[idx], ...row };
    else this.cache.checks.push(row);
  }

  _applyItemWrite(id, doc) {
    if (!doc || typeof doc !== 'object' || !doc.data || typeof doc.data !== 'object') return;
    const row = { id, data: doc.data, version: doc.version, updatedAt: doc.updatedAt, createdAt: doc.createdAt };
    const idx = this.cache.items.findIndex((c) => c.id === id);
    if (idx >= 0) this.cache.items[idx] = { ...this.cache.items[idx], ...row };
    else this.cache.items.push(row);
  }

  /**
   * Одноразовая страница в Chromium для того, что API пока не отдаёт: скриншоты графиков и отчёт «Хода работ».
   * Постоянного браузера в RPC-режиме нет — запускается на один вызов и закрывается (свободный профиль в /tmp).
   */
  async _withPage(fn) {
    const load = this.loadPage || (async ({ profileDir }) => {
      const { ArtifactMirror } = await import('./mirror.mjs');
      return new ArtifactMirror({
        profileDir, url: this.url, token: this.token, log: this.log,
        headless: true, channel: process.env.OQB_BROWSER_CHANNEL || 'chromium',
        sandbox: process.env.OQB_SANDBOX !== '0',
        opTimeout: 120_000, frameTimeout: 90_000,
      });
    });
    const profileDir = mkdtempSync(join(tmpdir(), 'oq-page-'));
    let page = null;
    try {
      page = await load({ profileDir });
      await page.start();
      return await fn(page);
    } finally {
      await page?.stop().catch(() => {});
      try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* уже удалён */ }
    }
  }

  /** Графики «Хода работ» (графики, Гант, роадмап) — страница в Chromium на один вызов, как в браузерном зеркале. */
  screenshots() {
    return this._withPage((page) => page.screenshots());
  }

  /** Снимок с отчётом «Хода работ» (dash): в RPC-режиме его считает страница — поднимаем её на один вызов. */
  async detailedSnapshot() {
    return this._withPage((page) => page.snapshot());
  }
}
