
var OQS_STALE_S = 600, OQS_HANDOFF = 0.85, OQS_POLL_MS = 60000;
var OQS_HEALTH_STALE_S = 7200, OQS_ROLE_NORM = 2;
var OQS_STATUS: Record<string, string> = { busy: 'работает', idle: 'простаивает', waiting: 'ждёт ввода', shell: 'оболочка' };
var OQS_ACK: Record<string, string> = { ack: 'наследник принял', wait: 'ждёт приёма', gone: 'предшественник закрыт' };
var OQS_ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function oqsEsc(s: any): string {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c: any) { return OQS_ESC[c]; });
}
function oqsNum(v: any) { return typeof v === 'number' && isFinite(v) ? v : null; }
/** ЧЧ:ММ эпохи в секундах при сдвиге часового пояса offMin (минуты к UTC, как -getTimezoneOffset()). */
function oqsHM(sec: any, offMin: number) {
  sec = oqsNum(sec);
  if (sec === null) return '';
  var m = Math.floor(sec / 60 + (offMin || 0)), h = ((Math.floor(m / 60) % 24) + 24) % 24, mm = ((m % 60) + 60) % 60;
  return (h < 10 ? '0' : '') + h + ':' + (mm < 10 ? '0' : '') + mm;
}
function oqsPlural(n: number, one: string, few: string, many: string) { var a = n % 10, b = n % 100; return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many; }
/** Полоса контекста: ширина в % (не больше 100), за порогом передачи — предупреждение; null — нет данных. */
function oqsBar(ctx: any) {
  ctx = oqsNum(ctx);
  if (ctx === null || ctx < 0) return null;
  return { pct: Math.round(Math.min(ctx, 1) * 100), label: Math.round(ctx * 100) + ' %', warn: ctx >= OQS_HANDOFF };
}
/** Состояние отметки: none — Mac ни разу не отметился; stale — отметка старше OQS_STALE_S. */
function oqsFresh(view: any, nowMs: number): { state: string; at: number | null } {
  var at = view && typeof view.at === 'string' ? Date.parse(view.at) : NaN;
  if (!isFinite(at)) return { state: 'none', at: null };
  return { state: nowMs - at > OQS_STALE_S * 1000 ? 'stale' : 'ok', at: Math.floor(at / 1000) };
}
function oqsCount(view: any): number {
  var n = 0;
  ((view && view.products) || []).forEach(function (p: any) {
    (p.roles || []).forEach(function (r: any) { (r.chain || []).forEach(function (s: any) { if (!s.end) n++; }); });
    n += (p.other || []).length;
  });
  return n;
}
function oqsSession(s: any, offMin: number): string {
  var bar = oqsBar(s.ctx), who = s.name || s.line || 'сессия', meta: string[] = [];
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
function oqsHealth(p: any, nowMs: number) {
  var at = p && typeof p.at === 'string' ? Date.parse(p.at) : NaN;
  if (!isFinite(at) || nowMs - at > OQS_HEALTH_STALE_S * 1000) return '<p class="sess-health is-none">сессии: нет данных</p>';
  var counts: Record<string, number> = {}, n = 0;
  (p.roles || []).forEach(function (r: any) {
    var live = (r.chain || []).filter(function (s: any) { return !s.end; }).length;
    if (live) { counts[r.role] = (counts[r.role] || 0) + live; n += live; }
  });
  var other = (p.other || []).length, keys = Object.keys(counts).sort(), parts: string[] = [];
  keys.forEach(function (k) {
    parts.push('<span class="' + (counts[k] > OQS_ROLE_NORM ? 'is-over' : '') + '">' + oqsEsc(k) + ' → ' + counts[k] + '</span>');
  });
  if (other) parts.push('<span class="is-unknown">без роли → ' + other + '</span>');
  return '<p class="sess-health">сессии: ' + (parts.length ? parts.join(' · ') : 'нет живых') + '</p>';
}
function oqsHand(h: any, offMin: number) {
  var t: string[] = ['передача ' + oqsHM(h.at, offMin)];
  if (h.why === 'ctx') t.push('порог контекста');
  if (OQS_ACK[h.ack]) t.push(OQS_ACK[h.ack]);
  return '<div class="sess-hand' + (h.ack === 'wait' ? ' is-wait' : '') + '">↓ ' + oqsEsc(t.join(' · ')) + '</div>';
}
function oqsRole(r: any, offMin: number) {
  var chain = r.chain || [], hand = r.hand || [], out = '';
  chain.forEach(function (s: any, i: number) { if (i) out += hand[i - 1] ? oqsHand(hand[i - 1], offMin) : ''; out += oqsSession(s, offMin); });
  var card = r.card ? '<span class="sess-card"' + (r.cardAt ? ' title="задание ' + oqsEsc(oqsHM(r.cardAt, offMin)) + '"' : '') + '>' + oqsEsc(r.card) + '</span>' : '';
  return '<li class="sess-role"><div class="sess-rh"><b>' + oqsEsc(r.role) + '</b>' + card + '</div>' + out + '</li>';
}
/** Разметка секции. view — ответ GET /sessions (у каждого продукта своя отметка at); nowMs — Date.now();
 *  offMin — -getTimezoneOffset(). Продукт с отметкой старше OQS_STALE_S — «нет данных с …» и последний снимок бледным. */
function oqsRender(view: any, nowMs: number, offMin: number): string {
  if (oqsFresh(view, nowMs).state === 'none') return '<p class="sec-note">Нет данных: Mac ещё не прислал снимок сессий.</p>';
  var html = '';
  (view.products || []).forEach(function (p: any) {
    var fresh = oqsFresh(p, nowMs), roles = p.roles || [], other = p.other || [];
    var coord = roles.filter(function (r: any) { return r.role === 'coord'; })[0];
    var rest = roles.filter(function (r: any) { return r !== coord; }).map(function (r: any) { return oqsRole(r, offMin); }).join('');
    html += '<div class="sess-prod' + (fresh.state === 'ok' ? '' : ' is-stale') + '"><h3>' + oqsEsc(p.slug) +
      ' <span class="sess-asof">снимок ' + oqsHM(fresh.at, offMin) + '</span></h3>';
    if (fresh.state !== 'ok') html += '<p class="sess-stale">Нет данных с ' + (oqsHM(fresh.at, offMin) || '—') + ' — Mac не на связи, ниже последний снимок.</p>';
    html += oqsHealth(p, nowMs);
    if (coord) html += '<ul class="sess-tree">' + oqsRole(coord, offMin).replace(/<\/li>$/, rest ? '<ul class="sess-tree">' + rest + '</ul></li>' : '</li>') + '</ul>';
    else if (rest) html += '<ul class="sess-tree">' + rest + '</ul>';
    if (other.length) html += '<h4>Сессии без роли</h4><div class="sess-other">' + other.map(function (s: any) { return oqsSession(s, offMin); }).join('') + '</div>';
    if (!roles.length && !other.length) html += '<p class="sec-note">Сессий нет.</p>';
    html += '</div>';
  });
  return html;
}
