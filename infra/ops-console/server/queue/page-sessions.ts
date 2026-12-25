/**
 * Секция «Сессии» над отчётами /queue (OPS-107; решение владельца d-taibe-sessions-feed-0212 = a — метаданные и
 * карточка, субагенты числом). Дерево: продукт → координатор → роли → сессии владельца. У роли — цепочка сессий её
 * линии: полоса — доля контекста (1 — точка автосжатия, метка — порог передачи 0,85), между соседними полосами —
 * передача: время, причина, принял ли наследник. Данные — GET /api/oq/v1/sessions (queue/sessions.ts, снимок Нерва при
 * изменении или раз в 4 мин).
 *
 * Свёрнута по умолчанию, раскрытая помнится в этом браузере. Свёрнута или вкладка скрыта — ни одного запроса; раскрыта —
 * запрос при раскрытии, при возврате на вкладку и раз в 60 с с If-None-Match (без изменений — 304 без тела). Отметка
 * старше 10 мин — «нет данных с …»: Mac не на связи. Без анимаций.
 * Блок — не `.card`: бот снимает картинками `#agents .card` (owner-queue-bot/mirror.mjs), «Сессии» ему не нужны.
 * Чистые функции — SESS_PURE (их исполняет tests/queue-page-sessions.test.ts), разметка и запросы — SESS_DOM.
 */
export const SESS_PURE = String.raw`
var OQS_STALE_S = 600, OQS_HANDOFF = 0.85, OQS_POLL_MS = 60000;
var OQS_HEALTH_STALE_S = 7200, OQS_ROLE_NORM = 2;
var OQS_STATUS = { busy: 'работает', idle: 'простаивает', waiting: 'ждёт ввода', shell: 'оболочка' };
var OQS_ACK = { ack: 'наследник принял', wait: 'ждёт приёма', gone: 'предшественник закрыт' };
function oqsEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
}
function oqsNum(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
/** ЧЧ:ММ эпохи в секундах при сдвиге часового пояса offMin (минуты к UTC, как -getTimezoneOffset()). */
function oqsHM(sec, offMin) {
  sec = oqsNum(sec);
  if (sec === null) return '';
  var m = Math.floor(sec / 60 + (offMin || 0)), h = ((Math.floor(m / 60) % 24) + 24) % 24, mm = ((m % 60) + 60) % 60;
  return (h < 10 ? '0' : '') + h + ':' + (mm < 10 ? '0' : '') + mm;
}
function oqsPlural(n, one, few, many) { var a = n % 10, b = n % 100; return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many; }
/** Полоса контекста: ширина в % (не больше 100), за порогом передачи — предупреждение; null — нет данных. */
function oqsBar(ctx) {
  ctx = oqsNum(ctx);
  if (ctx === null || ctx < 0) return null;
  return { pct: Math.round(Math.min(ctx, 1) * 100), label: Math.round(ctx * 100) + ' %', warn: ctx >= OQS_HANDOFF };
}
/** Состояние отметки: none — Mac ни разу не отметился; stale — отметка старше OQS_STALE_S. */
function oqsFresh(view, nowMs) {
  var at = view && typeof view.at === 'string' ? Date.parse(view.at) : NaN;
  if (!isFinite(at)) return { state: 'none', at: null };
  return { state: nowMs - at > OQS_STALE_S * 1000 ? 'stale' : 'ok', at: Math.floor(at / 1000) };
}
function oqsCount(view) {
  var n = 0;
  ((view && view.products) || []).forEach(function (p) {
    (p.roles || []).forEach(function (r) { (r.chain || []).forEach(function (s) { if (!s.end) n++; }); });
    n += (p.other || []).length;
  });
  return n;
}
function oqsSession(s, offMin) {
  var bar = oqsBar(s.ctx), who = s.name || s.line || 'сессия', meta = [];
  if (s.end) meta.push('закрыта ' + oqsHM(s.end, offMin));
  else if (OQS_STATUS[s.status]) meta.push(OQS_STATUS[s.status] + (s.t1 ? ' с ' + oqsHM(s.t1, offMin) : ''));
  if (s.t0 && !s.end) meta.push('с ' + oqsHM(s.t0, offMin));
  if (s.sub > 0) meta.push(s.sub + ' ' + oqsPlural(s.sub, 'субагент', 'субагента', 'субагентов'));
  return '<div class="sess-s' + (s.end ? ' is-end' : '') + (s.status === 'busy' && !s.end ? ' is-busy' : '') + '">' +
    '<div class="sess-sh"><span class="sess-who" title="' + oqsEsc(s.line) + '">' + oqsEsc(who) + '</span>' +
    '<span class="sess-meta">' + oqsEsc(meta.join(' · ')) + '</span></div>' +
    (bar
      ? '<div class="sess-bar' + (bar.warn ? ' is-warn' : '') + '" role="img" aria-label="Контекст ' + bar.label + ' от точки сжатия"><span style="width:' + bar.pct + '%"></span><i></i></div>' +
        '<span class="sess-pct">' + bar.label + '</span>'
      : '<span class="sess-pct sess-none">контекст: нет данных</span>') +
    '</div>';
}
/** Строка здоровья продукта (SE-102): «сессии: роль → n» по живым сессиям снимка; роль выше нормы (2) — красным;
 *  отметка старше 2 ч — серым «нет данных». */
function oqsHealth(p, nowMs) {
  var at = p && typeof p.at === 'string' ? Date.parse(p.at) : NaN;
  if (!isFinite(at) || nowMs - at > OQS_HEALTH_STALE_S * 1000) return '<p class="sess-health is-none">сессии: нет данных</p>';
  var counts = {}, n = 0;
  (p.roles || []).forEach(function (r) {
    var live = (r.chain || []).filter(function (s) { return !s.end; }).length;
    if (live) { counts[r.role] = (counts[r.role] || 0) + live; n += live; }
  });
  var other = (p.other || []).length, keys = Object.keys(counts).sort(), parts = [];
  keys.forEach(function (k) {
    parts.push('<span class="' + (counts[k] > OQS_ROLE_NORM ? 'is-over' : '') + '">' + oqsEsc(k) + ' → ' + counts[k] + '</span>');
  });
  if (other) parts.push('<span class="is-unknown">без роли → ' + other + '</span>');
  return '<p class="sess-health">сессии: ' + (parts.length ? parts.join(' · ') : 'нет живых') + '</p>';
}
function oqsHand(h, offMin) {
  var t = ['передача ' + oqsHM(h.at, offMin)];
  if (h.why === 'ctx') t.push('порог контекста');
  if (OQS_ACK[h.ack]) t.push(OQS_ACK[h.ack]);
  return '<div class="sess-hand' + (h.ack === 'wait' ? ' is-wait' : '') + '">↓ ' + oqsEsc(t.join(' · ')) + '</div>';
}
function oqsRole(r, offMin) {
  var chain = r.chain || [], hand = r.hand || [], out = '';
  chain.forEach(function (s, i) { if (i) out += hand[i - 1] ? oqsHand(hand[i - 1], offMin) : ''; out += oqsSession(s, offMin); });
  var card = r.card ? '<span class="sess-card"' + (r.cardAt ? ' title="задание ' + oqsEsc(oqsHM(r.cardAt, offMin)) + '"' : '') + '>' + oqsEsc(r.card) + '</span>' : '';
  return '<li class="sess-role"><div class="sess-rh"><b>' + oqsEsc(r.role) + '</b>' + card + '</div>' + out + '</li>';
}
/** Разметка секции. view — ответ GET /sessions (у каждого продукта своя отметка at); nowMs — Date.now();
 *  offMin — -getTimezoneOffset(). Продукт с отметкой старше OQS_STALE_S — «нет данных с …» и последний снимок бледным. */
function oqsRender(view, nowMs, offMin) {
  if (oqsFresh(view, nowMs).state === 'none') return '<p class="sec-note">Нет данных: Mac ещё не прислал снимок сессий.</p>';
  var html = '';
  (view.products || []).forEach(function (p) {
    var fresh = oqsFresh(p, nowMs), roles = p.roles || [], other = p.other || [];
    var coord = roles.filter(function (r) { return r.role === 'coord'; })[0];
    var rest = roles.filter(function (r) { return r !== coord; }).map(function (r) { return oqsRole(r, offMin); }).join('');
    html += '<div class="sess-prod' + (fresh.state === 'ok' ? '' : ' is-stale') + '"><h3>' + oqsEsc(p.slug) +
      ' <span class="sess-asof">снимок ' + oqsHM(fresh.at, offMin) + '</span></h3>';
    if (fresh.state !== 'ok') html += '<p class="sess-stale">Нет данных с ' + (oqsHM(fresh.at, offMin) || '—') + ' — Mac не на связи, ниже последний снимок.</p>';
    html += oqsHealth(p, nowMs);
    if (coord) html += '<ul class="sess-tree">' + oqsRole(coord, offMin).replace(/<\/li>$/, rest ? '<ul class="sess-tree">' + rest + '</ul></li>' : '</li>') + '</ul>';
    else if (rest) html += '<ul class="sess-tree">' + rest + '</ul>';
    if (other.length) html += '<h4>Сессии без роли</h4><div class="sess-other">' + other.map(function (s) { return oqsSession(s, offMin); }).join('') + '</div>';
    if (!roles.length && !other.length) html += '<p class="sec-note">Сессий нет.</p>';
    html += '</div>';
  });
  return html;
}
`

const SESS_DOM = String.raw`
  var URL_ = '/api/oq/v1/sessions', OPEN_KEY = 'owner-queue-sessions-open';
  var box = null, body = null, count = null, timer = 0, etag = '', view = null, seq = 0, painted = '', failed = false;
  function paint() {
    if (!body) return;
    var html = view ? oqsRender(view, Date.now(), -new Date().getTimezoneOffset())
      : '<p class="sec-note">' + (failed ? 'Не удалось загрузить сессии — повтор через минуту.' : 'Загрузка…') + '</p>';
    if (html !== painted) { body.innerHTML = html; painted = html; }
    count.textContent = view && view.at ? String(oqsCount(view)) : '';
  }
  function load() {
    if (!box || !box.open || document.hidden) return;
    var s = ++seq, h = { Accept: 'application/json' };
    if (etag) h['If-None-Match'] = etag;
    fetch(URL_, { credentials: 'same-origin', cache: 'no-store', headers: h }).then(function (r) {
      if (s !== seq || r.status === 304) return null;
      failed = !r.ok;
      if (!r.ok) return null;
      etag = r.headers.get('ETag') || '';
      return r.json().then(function (v) { if (s === seq && v && typeof v === 'object') view = v; });
    }).then(paint, function () { if (s === seq) failed = true; paint(); });
  }
  function arm() {
    clearInterval(timer);
    timer = box.open ? setInterval(load, OQS_POLL_MS) : 0;
  }
  function mount() {
    var host = document.getElementById('agents');
    if (!host || box) return;
    box = document.createElement('details');
    box.className = 'sess';
    box.id = 'sess';
    var sum = document.createElement('summary');
    sum.innerHTML = '<h2 class="sec">Сессии</h2><span class="sec-count" id="sess-count"></span>';
    body = document.createElement('div');
    body.className = 'sess-body';
    box.appendChild(sum);
    box.appendChild(body);
    count = sum.querySelector('#sess-count');
    host.insertBefore(box, host.firstChild);
    try { if (localStorage.getItem(OPEN_KEY) === '1') box.open = true; } catch (e) { /* хранилище недоступно */ }
    box.addEventListener('toggle', function () {
      try { if (box.open) localStorage.setItem(OPEN_KEY, '1'); else localStorage.removeItem(OPEN_KEY); } catch (e) { /* хранилище недоступно */ }
      arm();
      if (box.open) { paint(); load(); }
    });
    arm();
    if (box.open) load();
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
`

export const SESSIONS_JS = `(function () {\n  'use strict';\n${SESS_PURE}\n${SESS_DOM}\n})();`
