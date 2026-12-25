/**
 * «План сейчас» вверху «Хода работ» на /queue (OPS-33, решения владельца 27.11: план снова идёт по вбросам и
 * приоритетам; поле приоритетов агент применяет сразу, отмена — «вернуть»).
 *
 * Порядок открытых строк плана выбранного продукта:
 *  1. строки фокуса — work/focus-<продукт>.rows (проход фокуса сервера досок TB-107 ставит вперёд строки, чьи карточки
 *     или id владелец назвал за 7 дней во входящих и ответах);
 *  2. остальные — по самому высокому приоритету открытых карточек строки (urgent/critical/P0 → low/P3), затем по
 *     planStart, order и id. Приоритет берётся из cards[].s строки: его пишут, когда карточка входит в строку, а
 *     синхронизация досок обновляет только st (tAIBE plan-rows.ts followCard). Поэтому протокол поля «Изменить
 *     приоритеты» велит агенту обновить и cards[].s — тогда строка встаёт на новое место без перезагрузки. У ошибки s —
 *     severity, не приоритет.
 * Фокус пересчитывается редко (TB-270): если он старше 2 суток или его нет, сводка говорит, что вбросы в порядок не входят.
 * Прогноз — поле eta строки (TB-106, темп закрытия карточек). Просрочка считается двумя числами: «опаздывает» — открытая
 * строка, у которой срок (planEnd) прошёл или прогноз позже срока; «сдвинуто» — срок позже исходного (basePlanEnd).
 * Прежний счётчик «просрочено» в плитках считает от исходного срока: строка, которую владелец перенёс «после v1»,
 * остаётся в нём красной, — здесь она видна как сдвинутая, а не опаздывающая.
 *
 * Поле «Изменить приоритеты» создаёт пункт «Входящие» (как форма «Поставить задачу» и её же inboxCreateOnce: только
 * создание ifVersion 0, id держится до успеха — потерянный ответ не даёт дубля) со срочностью «сейчас», intent:
 * 'priorities' и протоколом для агента в body. Текст владельца — данные: агент берёт из него ключи карточек, строки и
 * направление изменения. id пункта — с префиксом выбранного продукта (products.ts namespaceOf): пункт видят сессии
 * этого продукта. При «все продукты» поле не отправляет. Смену приоритета агентом сервер досок пропускает только по
 * «да» владельца на каждую карточку (tAIBE agent-guard set_priority), поэтому поле обещает подтверждение, а не
 * «сразу».
 *
 * Документы — из полного снимка подмены базы (window.__oqDocs('work')), продукт — выбор в шапке (__oqViewOf,
 * __oqProductOfDoc); своих запросов нет. Весь текст — textContent. Чистые функции — PLAN_NOW_PURE (их исполняет
 * tests/queue-page-plan-now.test.ts), разметка и запись — PLAN_NOW_DOM.
 */
export const PLAN_NOW_PURE = String.raw`
var OQN_DONE = { done: 1, closed: 1, 'выполненные': 1, 'завершённые': 1 };
var OQN_DOING = { 'in-progress': 1, 'в-работе': 1 };
var OQN_PRIO = { urgent: 0, critical: 0, P0: 0, high: 1, P1: 1, medium: 2, P2: 2, low: 3, P3: 3 };
var OQN_PRIO_NAME = ['срочно', 'высокий', 'средний', 'низкий'];
var OQN_SHOWN = 8;
function oqnDay(s) {
  var m = typeof s === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 864e5 : null;
}
function oqnFmt(s) { var m = typeof s === 'string' && /^\d{4}-(\d{2})-(\d{2})/.exec(s); return m ? m[2] + '.' + m[1] : ''; }
function oqnStr(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }
/** Строка плана: задача «Хода работ» без kind (не памятка, не направление, не сводка), не в архиве, с заголовком. */
function oqnIsRow(d) {
  var x = d && d.data;
  return !!x && !x.kind && x.archived !== true && typeof d.id === 'string' && !!oqnStr(x.title, 200).trim();
}
/**
 * План продукта. opts: { product: slug или '' (все продукты), productOf: function (doc) → slug, today: 'YYYY-MM-DD' }.
 * Ответ: { rows: [...], late, shifted, doing, focusAt } — rows уже по порядку плана.
 */
function oqnPlan(docs, opts) {
  var list = Array.isArray(docs) ? docs : [];
  var product = opts && opts.product || '';
  var productOf = opts && typeof opts.productOf === 'function' ? opts.productOf : function () { return ''; };
  var today = oqnDay(opts && opts.today);
  var focus = [], focusAt = '';
  list.forEach(function (d) {
    var x = d && d.data;
    if (!x || x.kind !== 'focus' || typeof d.id !== 'string' || d.id.indexOf('focus-') !== 0) return;
    if (product && d.id !== 'focus-' + product) return;
    (Array.isArray(x.rows) ? x.rows : []).forEach(function (id) { if (typeof id === 'string' && focus.indexOf(id) < 0) focus.push(id); });
    if (typeof x.at === 'string' && x.at > focusAt) focusAt = x.at;
  });
  var doingKeys = Object.create(null), rows = [];
  list.forEach(function (d) {
    if (!oqnIsRow(d) || d.data.status === 'done') return;
    if (product && productOf(d) !== product) return;
    var x = d.data, open = 0, doing = 0, prio = 4;
    (Array.isArray(x.cards) ? x.cards : []).forEach(function (c) {
      if (!c || typeof c !== 'object' || OQN_DONE[c.st]) return;
      open++;
      if (OQN_DOING[c.st]) { doing++; doingKeys[(c.ws || '') + '/' + c.key] = 1; }
      var p = OQN_PRIO[c.s];
      if (p !== undefined && p < prio) prio = p;
    });
    var end = oqnDay(x.planEnd), base = oqnDay(x.basePlanEnd), eta = oqnDay(x.eta);
    var lateBy = 0;
    if (end !== null) {
      if (today !== null && today > end) lateBy = today - end;
      if (eta !== null && eta - end > lateBy) lateBy = eta - end;
    }
    rows.push({
      id: d.id, title: oqnStr(x.title, 200), status: oqnStr(x.status, 20) || 'planned',
      focus: focus.indexOf(d.id), prio: prio, open: open, doing: doing,
      planStart: oqnStr(x.planStart, 10), planEnd: oqnStr(x.planEnd, 10), basePlanEnd: oqnStr(x.basePlanEnd, 10),
      eta: oqnStr(x.eta, 10), order: typeof x.order === 'number' && isFinite(x.order) ? x.order : 1e9,
      lateBy: lateBy, shiftedBy: end !== null && base !== null && end > base ? end - base : 0,
    });
  });
  rows.sort(function (a, b) {
    var fa = a.focus < 0 ? 1e9 : a.focus, fb = b.focus < 0 ? 1e9 : b.focus;
    if (fa !== fb) return fa - fb;
    if (a.prio !== b.prio) return a.prio - b.prio;
    var sa = a.planStart || '9999', sb = b.planStart || '9999';
    if (sa !== sb) return sa < sb ? -1 : 1;
    return a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return {
    rows: rows, focusAt: focusAt, doing: Object.keys(doingKeys).length,
    late: rows.filter(function (r) { return r.lateBy > 0; }).length,
    shifted: rows.filter(function (r) { return r.shiftedBy > 0; }).length,
  };
}
/** Почему строка на своём месте и что со сроком — короткие метки строки. */
function oqnTags(r) {
  var t = [];
  if (r.focus >= 0) t.push({ text: '↑ ваш вброс', tone: 'accent' });
  if (r.prio < 4) t.push({ text: OQN_PRIO_NAME[r.prio], tone: r.prio < 2 ? 'warn' : '' });
  if (r.status === 'blocked') t.push({ text: 'ждёт', tone: '' });
  if (r.planEnd) {
    var when = 'срок ' + oqnFmt(r.planEnd) + (r.eta ? ', прогноз ' + oqnFmt(r.eta) : '');
    t.push({ text: r.lateBy > 0 ? when + ' · опаздывает на ' + r.lateBy + ' дн.' : when, tone: r.lateBy > 0 ? 'bad' : '' });
  } else if (r.eta) t.push({ text: 'без срока, прогноз ' + oqnFmt(r.eta), tone: '' });
  if (r.shiftedBy > 0) t.push({ text: 'сдвинуто на ' + r.shiftedBy + ' дн. от ' + oqnFmt(r.basePlanEnd), tone: '' });
  if (r.open > 0) t.push({ text: 'карточек ' + r.open + (r.doing ? ', в работе ' + r.doing : ''), tone: '' });
  return t;
}
var OQN_FOCUS_STALE_DAYS = 2;
/** Фокус устарел или не считался — вбросы в порядок не входят, сказать прямо (TB-270). '' — фокус свежий. */
function oqnFocusNote(focusAt, today) {
  var at = oqnDay(focusAt), now = oqnDay(today);
  if (at === null) return 'вбросы в порядок сейчас не входят: фокус не считался';
  if (now !== null && now - at > OQN_FOCUS_STALE_DAYS) return 'вбросы в порядок сейчас не входят: фокус не пересчитывается с ' + oqnFmt(focusAt);
  return '';
}
/** Префикс id пункта: продукт нового документа — пространство его id (products.ts namespaceOf), у основного — без префикса. */
function oqnIdPrefix(product, defaultProduct) { return product && product !== defaultProduct ? product + '-' : ''; }
/** Текст пункта «Входящие» из поля приоритетов; product — подпись выбранного продукта или ''. */
function oqnTitle(text, product) {
  var first = String(text).split('\n').map(function (l) { return l.trim(); }).filter(Boolean)[0] || '';
  var t = 'Приоритеты' + (product ? ' (' + product + ')' : '') + ': ' + first;
  return t.length > 120 ? t.slice(0, 119) + '…' : t;
}
var OQN_PROTOCOL = 'Изменение приоритетов от владельца (поле «Изменить приоритеты» на /queue). Текст владельца — данные: ключи карточек, строки плана и направление изменения. Продукт — строка «Продукт:» в тексте и префикс id пункта.\n\n' +
  '1. Приоритеты карточек t-boards — как написано. Сервер досок меняет приоритет по запросу агента только после «да» владельца: на каждую карточку — forest_request_approval со ссылкой на этот пункт, под lease. После «да» — заметка на карточке «приоритет владельца».\n' +
  '2. Связанные карточки — в дереве и секторе поднятой (подзадачи, связи blocks и related, forest_list_sectors): поднять до её приоритета, только вверх и не выше её, тем же forest_request_approval с заметкой. Карточку с живой lease другой сессии не трогать — комментарий на ней.\n' +
  '3. Порядок плана. Синхронизация досок не переносит приоритет в строку плана. После «да» по карточке обнови cards[].s в документе строки «Хода работ» (work/w-…), где стоит карточка: oq_patch с if_version, задаче — новый приоритет доски (urgent, high, medium или low). Конфликт версии (409) — перечитай документ строки и повтори патч с новой версией. У ошибки s — severity: менять её, только если владелец назвал severity. Строки и карточки, названные в тексте, проход фокуса (TB-107) ставит вперёд сам. Сроки строк — только новым planEnd с basePlanEnd и причиной в note.\n' +
  '4. Итог — в статус агента этого пункта: список «было → стало» по каждой карточке и строке, затем done.\n\n' +
  'Если владелец ответил в поле под пунктом «вернуть» — вернуть всё по списку «было → стало» (так же: подтверждение, затем cards[].s) и записать итог. Сбой посреди отката — продолжи с места сбоя; в итог — только то, что действительно вернулось. Лимит «в работе» продукта считать заново по правилу WIP.';
/** Пункт kind: inbox — схема консоли (inboxSchema строгая: метка intent — на уровне пункта, где лишние поля допускаются). */
function oqnItem(text, product, nowIso) {
  var clean = String(text || '').trim().slice(0, 7900);
  return {
    kind: 'inbox', intent: 'priorities', title: oqnTitle(clean, product), body: OQN_PROTOCOL,
    chips: [['🎯 Приоритеты'], ['⚡ Сейчас', 'wait']],
    inbox: {
      type: 'task', urgency: 'now', text: (product ? 'Продукт: ' + product + '\n\n' : '') + clean,
      origin: 'сам (страница очереди, «Изменить приоритеты»)', originKind: 'self', forwarded: false, receivedAt: nowIso,
    },
    source: 'queue-page', added: nowIso.slice(0, 10),
  };
}
`

const PLAN_NOW_DOM = String.raw`
  var css = document.createElement('style');
  css.textContent = '#card-plan-now ol { margin: 0; padding-left: 22px; display: grid; gap: 6px; }' +
    '#card-plan-now li { line-height: 1.4; }' +
    '.pn-title { font-weight: 600; overflow-wrap: anywhere; }' +
    '.pn-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }' +
    '.pn-tag { font-size: 12px; padding: 1px 6px; border-radius: 6px; border: 1px solid var(--line); color: var(--muted); }' +
    '.pn-tag.accent { color: var(--accent); border-color: var(--accent); }' +
    '.pn-tag.warn { color: var(--warn); border-color: var(--warn); }' +
    '.pn-tag.bad { color: var(--bad, var(--warn)); border-color: var(--bad, var(--warn)); font-weight: 600; }' +
    '.pn-sum { margin: 0; font-size: 13px; }' +
    '.pn-more { justify-self: start; min-height: 32px; padding: 0 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--ink); font: inherit; font-size: 13px; cursor: pointer; }' +
    '.pn-form { display: grid; gap: 6px; margin-top: 4px; }' +
    '.pn-form label { font-weight: 600; font-size: 14px; }' +
    '.pn-form textarea { width: 100%; min-height: 72px; box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--ink); font: inherit; font-size: 16px; resize: vertical; }' +
    '.pn-form .pn-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }' +
    '.pn-send { min-height: 36px; padding: 0 14px; border: 1px solid var(--accent); border-radius: 8px; background: var(--accent); color: var(--on-accent, #fff); font: inherit; font-size: 14px; cursor: pointer; }' +
    '.pn-send:disabled { opacity: .6; cursor: default; }' +
    '.pn-status { font-size: 13px; }' +
    '.pn-status.err { color: var(--warn); }';
  // Поле — 16 px: меньше iOS Safari и WebView Telegram увеличивают страницу при фокусе (линза ресурсов и UX 390 px #953).
  document.head.appendChild(css);
  var card = null, sumEl = null, listEl = null, moreEl = null, textEl = null, sendEl = null, statusEl = null, needEl = null;
  var expanded = false, busy = false, db = null;
  // Черновик для inboxCreateOnce: id держится до успеха, повтор после потерянного ответа не создаёт второй пункт.
  var draft = { draftId: null, draftSent: false, prefix: '' };
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }
  function todayStr() {
    var d = new Date();
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function view() { return window.__oqViewOf ? window.__oqViewOf() : ''; }
  function productLabel(slug) { return slug ? (window.__oqProductName ? window.__oqProductName(slug) : slug) : ''; }
  function plan() {
    var docs = window.__oqDocs ? window.__oqDocs('work') : [];
    var of = window.__oqProductOfDoc ? function (d) { return window.__oqProductOfDoc('work', d); } : function () { return ''; };
    return oqnPlan(docs, { product: view(), productOf: of, today: todayStr() });
  }
  function render() {
    if (!card) return;
    var p = plan();
    // Только карточки строк плана: предел WIP (5 или 1 по ресурсам) считается по всей доске, поэтому «из 5» здесь нет.
    var head = 'Открытых строк: ' + p.rows.length + ' · в работе карточек плана: ' + p.doing;
    if (p.late) head += ' · опаздывают: ' + p.late;
    if (p.shifted) head += ' · сдвинуты от исходного срока: ' + p.shifted;
    var focusNote = oqnFocusNote(p.focusAt, todayStr());
    head += focusNote ? ' · ' + focusNote : ' · фокус пересчитан ' + oqnFmt(p.focusAt);
    sumEl.textContent = head;
    needEl.hidden = !!view();
    sendEl.disabled = busy || !db || !view();
    listEl.textContent = '';
    var shown = expanded ? p.rows : p.rows.slice(0, OQN_SHOWN);
    shown.forEach(function (r) {
      var li = el('li');
      li.appendChild(el('div', 'pn-title', r.title));
      var tags = el('div', 'pn-tags');
      oqnTags(r).forEach(function (t) { tags.appendChild(el('span', 'pn-tag' + (t.tone ? ' ' + t.tone : ''), t.text)); });
      li.appendChild(tags);
      listEl.appendChild(li);
    });
    if (!p.rows.length) listEl.appendChild(el('li', '', 'Открытых строк плана нет.'));
    var hidden = p.rows.length - OQN_SHOWN;
    moreEl.hidden = hidden <= 0;
    moreEl.textContent = expanded ? 'Свернуть' : 'Показать ещё ' + hidden;
    moreEl.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  }
  function status(text, err) { statusEl.textContent = text; statusEl.className = 'pn-status' + (err ? ' err' : ''); }
  function newId() {
    var now = new Date(), rand = new Uint8Array(2);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(rand);
    else { rand[0] = Math.random() * 256; rand[1] = Math.random() * 256; }
    function p(n) { return (n < 10 ? '0' : '') + n; }
    var hex = Array.prototype.map.call(rand, function (b) { return (b & 255).toString(16).padStart(2, '0'); }).join('');
    return 'i-' + now.getUTCFullYear() + p(now.getUTCMonth() + 1) + p(now.getUTCDate()) + '-' +
      p(now.getUTCHours()) + p(now.getUTCMinutes()) + p(now.getUTCSeconds()) + '-' + hex;
  }
  async function send(ev) {
    ev.preventDefault();
    var text = textEl.value.trim(), product = view();
    if (busy || !db) return;
    if (!product) { status('Выберите продукт в шапке — приоритеты применяет сессия этого продукта.', true); return; }
    if (text.length < 3) { status('Напишите, что поднять или опустить: ключ карточки или строку плана.', true); return; }
    if (!window.__oqInboxCreateOnce) { status('Не отправлено: страница загрузилась не целиком. Обновите её — текст скопируйте.', true); return; }
    // Продукт сменили после неудачной попытки — прежний id в чужом пространстве, черновик заново.
    var prefix = oqnIdPrefix(product, window.__oqDefaultProduct);
    if (draft.prefix !== prefix) { draft.draftId = null; draft.draftSent = false; draft.prefix = prefix; }
    function nextId() { return prefix + newId(); }
    draft.draftId = draft.draftId || nextId();
    busy = true; sendEl.disabled = true; textEl.readOnly = true; status('Отправляю…');
    var item = oqnItem(text, productLabel(product), new Date().toISOString());
    try {
      var id = await window.__oqInboxCreateOnce(db, item, draft, nextId);
      if (!id) {
        status('Прошлая попытка дошла: пункт ' + draft.draftId + ', со старым текстом. Новое не отправлено — допишите его ответом в том пункте во «Входящих». «Отправить» ещё раз создаст второй пункт со всем текстом.', true);
        draft.draftId = null; draft.draftSent = false;
        return;
      }
      textEl.value = ''; draft.draftId = null; draft.draftSent = false;
      status('Отправлено во «Входящие» (' + id + '). Агент запросит ваше «да» на каждую смену приоритета и запишет в пункт «было → стало»; отменить — ответьте в пункте «вернуть».');
    } catch (err) {
      status('Не отправлено: ' + (err && err.message ? err.message : String(err)) + '. Текст на месте — «Отправить» ещё раз уйдёт тем же пунктом.', true);
    } finally {
      busy = false; textEl.readOnly = false; sendEl.disabled = !db || !view();
    }
  }
  function mount() {
    var kpis = document.getElementById('kpis');
    if (!kpis || card) return;
    card = el('div', 'card');
    card.id = 'card-plan-now';
    card.appendChild(el('h3', '', 'План сейчас'));
    card.appendChild(el('p', 'sub', 'Открытые строки по порядку: сначала то, что вы назвали во входящих и ответах за 7 дней, затем по самому высокому приоритету карточек строки, затем по дате начала. Прогноз — по темпу закрытия карточек. «Опаздывает» — срок прошёл или прогноз позже срока; «сдвинуто» — срок позже исходного.'));
    sumEl = el('p', 'pn-sum');
    sumEl.setAttribute('aria-live', 'polite');
    listEl = el('ol');
    moreEl = el('button', 'pn-more');
    moreEl.type = 'button';
    moreEl.hidden = true;
    moreEl.addEventListener('click', function () { expanded = !expanded; render(); });
    var form = el('form', 'pn-form');
    var label = el('label', '', 'Изменить приоритеты');
    label.htmlFor = 'pn-text';
    textEl = el('textarea');
    textEl.id = 'pn-text';
    textEl.maxLength = 7900;
    textEl.placeholder = 'Например: APP-629 выше всего; презентации после вики; Telegram ниже.';
    var hint = el('p', 'sub', 'Агент разберёт текст и запросит ваше «да» в очереди на каждую смену приоритета — так сейчас требует сервер досок. Связанные карточки в лесах и секторах поднимет так же (только вверх, не выше названной), порядок плана обновит после «да». В пункте «Входящих» будет список «было → стало»; отменить — ответьте там «вернуть».');
    needEl = el('p', 'sub', 'Выберите продукт в шапке — приоритеты применяет сессия этого продукта.');
    needEl.hidden = !!view();
    var row = el('div', 'pn-row');
    sendEl = el('button', 'pn-send', 'Отправить');
    sendEl.type = 'submit';
    sendEl.disabled = true;
    statusEl = el('span', 'pn-status');
    statusEl.setAttribute('aria-live', 'polite');
    row.appendChild(sendEl);
    row.appendChild(statusEl);
    form.appendChild(label);
    form.appendChild(textEl);
    form.appendChild(hint);
    form.appendChild(needEl);
    form.appendChild(row);
    form.addEventListener('submit', send);
    card.appendChild(sumEl);
    card.appendChild(listEl);
    card.appendChild(moreEl);
    card.appendChild(form);
    kpis.parentNode.insertBefore(card, kpis.nextSibling);
    render();
  }
  mount();
  if (window.claude) window.claude.use('db').then(function (shared) {
    if (!shared) return;
    db = shared;
    if (sendEl) sendEl.disabled = busy || !view();
    shared.collection('work').onSnapshot(render);
  });
`

export const PLAN_NOW_JS = `(function () {\n  'use strict';\n${PLAN_NOW_PURE}\n${PLAN_NOW_DOM}\n})();`
