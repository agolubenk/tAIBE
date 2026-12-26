
var OQN_DONE: Record<string, number> = { done: 1, closed: 1, 'выполненные': 1, 'завершённые': 1 };
var OQN_DOING: Record<string, number> = { 'in-progress': 1, 'в-работе': 1 };
var OQN_PRIO: Record<string, number> = { urgent: 0, critical: 0, P0: 0, high: 1, P1: 1, medium: 2, P2: 2, low: 3, P3: 3 };
var OQN_PRIO_NAME = ['срочно', 'высокий', 'средний', 'низкий'];
var OQN_SHOWN = 8;
function oqnDay(s: any): number | null {
  var m = typeof s === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 864e5 : null;
}
function oqnFmt(s: any): string { var m = typeof s === 'string' && /^\d{4}-(\d{2})-(\d{2})/.exec(s); return m ? m[2] + '.' + m[1] : ''; }
function oqnStr(v: unknown, max: number): string { return typeof v === 'string' ? v.slice(0, max) : ''; }
/** Строка плана: задача «Хода работ» без kind (не памятка, не направление, не сводка), не в архиве, с заголовком. */
function oqnIsRow(d: any): boolean {
  var x = d && d.data;
  return !!x && !x.kind && x.archived !== true && typeof d.id === 'string' && !!oqnStr(x.title, 200).trim();
}
/**
 * План продукта. opts: { product: slug или '' (все продукты), productOf: function (doc) → slug, today: 'YYYY-MM-DD' }.
 * Ответ: { rows: [...], late, shifted, doing, focusAt } — rows уже по порядку плана.
 */
function oqnPlan(docs: any, opts: any) {
  var list = Array.isArray(docs) ? docs : [];
  var product = opts && opts.product || '';
  var productOf = opts && typeof opts.productOf === 'function' ? opts.productOf : function () { return ''; };
  var today = oqnDay(opts && opts.today);
  var focus: string[] = [], focusAt = '';
  list.forEach(function (d) {
    var x = d && d.data;
    if (!x || x.kind !== 'focus' || typeof d.id !== 'string' || d.id.indexOf('focus-') !== 0) return;
    if (product && d.id !== 'focus-' + product) return;
    (Array.isArray(x.rows) ? x.rows : []).forEach(function (id: any) { if (typeof id === 'string' && focus.indexOf(id) < 0) focus.push(id); });
    if (typeof x.at === 'string' && x.at > focusAt) focusAt = x.at;
  });
  var doingKeys: Record<string, number> = Object.create(null), rows: any[] = [];
  list.forEach(function (d) {
    if (!oqnIsRow(d) || d.data.status === 'done') return;
    if (product && productOf(d) !== product) return;
    var x = d.data, open = 0, doing = 0, prio = 4;
    (Array.isArray(x.cards) ? x.cards : []).forEach(function (c: any) {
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
function oqnTags(r: any) {
  var t: any[] = [];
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
function oqnFocusNote(focusAt: any, today: any) {
  var at = oqnDay(focusAt), now = oqnDay(today);
  if (at === null) return 'вбросы в порядок сейчас не входят: фокус не считался';
  if (now !== null && now - at > OQN_FOCUS_STALE_DAYS) return 'вбросы в порядок сейчас не входят: фокус не пересчитывается с ' + oqnFmt(focusAt);
  return '';
}
/** Префикс id пункта: продукт нового документа — пространство его id (products.ts namespaceOf), у основного — без префикса. */
function oqnIdPrefix(product: any, defaultProduct: any) { return product && product !== defaultProduct ? product + '-' : ''; }
/** Текст пункта «Входящие» из поля приоритетов; product — подпись выбранного продукта или ''. */
function oqnTitle(text: any, product: any) {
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
function oqnItem(text: any, product: any, nowIso: any) {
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
