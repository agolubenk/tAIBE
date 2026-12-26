
var OQT_PAUSE = 'pause', OQT_STALE_MIN = 25;
var OQT_SPLIT = /^\d{1,2}(-\d{1,2})+$/;
function oqtPlural(n: number, one: string, few: string, many: string) { var a = n % 10, b = n % 100; return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many; }
function oqtPairs(v: any): any[] {
  return Array.isArray(v) ? v.filter(function (x: any) { return Array.isArray(x) && typeof x[1] === 'number' && isFinite(x[1]); }) : [];
}
/** Варианты кнопки: доли из пункта (id «8-4», подпись пункта), которые Mac может держать, и пауза последней. */
function oqtOptions(item: any, mac: any) {
  var max = oqtPairs(mac && mac.max).map(function (x: any) { return x[1]; }), out = [];
  ((item && Array.isArray(item.options)) ? item.options : []).forEach(function (o: any) {
    if (!o || typeof o.id !== 'string' || !OQT_SPLIT.test(o.id) || typeof o.label !== 'string' || out.length >= 8) return;
    var nums = o.id.split('-').map(Number);
    // 10-2 при 8 ролях у HR — на деле 8-4: такой вариант ничего не меняет и подписан неправдой.
    if (max.length === nums.length && nums.some(function (n: number, i: number) { return n > max[i]; })) return;
    out.push({ id: o.id, label: o.label.slice(0, 60) });
  });
  if (out.length) out.push({ id: OQT_PAUSE, label: 'Пауза — новые роли не открывать' });
  return out;
}
/** Доля, которую просит ответ: доля из заметки важнее варианта, если сторож её примет (столько чисел, сколько
 *  продуктов, сумма — всего ролей, как parse_split в team_plan.py); иначе выбор. «с 18-11» в заметке — не доля. */
function oqtWanted(check: any, mac: any) {
  var c = check || {}, m = /\b(\d{1,2}(?:-\d{1,2})+)\b/.exec(typeof c.note === 'string' ? c.note : '');
  if (c.choice === OQT_PAUSE) return OQT_PAUSE;
  var total = mac && typeof mac.total === 'number' ? mac.total : 12, n = mac && Array.isArray(mac.split) && mac.split.length ? mac.split.length : 2;
  var nums = m ? m[1].split('-').map(Number) : [];
  var mid = m ? m[1] : '';
  var noted = nums.length === n && nums.reduce(function (a: number, b: number) { return a + b; }, 0) === total;
  return noted ? mid : typeof c.choice === 'string' && OQT_SPLIT.test(c.choice) ? c.choice : '';
}
function oqtSplitText(id: any, opts: any) {
  var o = opts.filter(function (x: any) { return x.id === id; })[0];
  return o ? o.label : id;
}
function oqtFresh(mac: any, now: number) {
  var at = mac && typeof mac.at === 'string' ? Date.parse(mac.at) : NaN;
  return !isNaN(at) && (now - at) / 60000 <= OQT_STALE_MIN;
}
/** Состояние кнопки: подпись, пауза ли; warn — пауза или роли не открываются (точка цвета предупреждения), quiet — Mac
 *  не на связи (серая точка: утром после сна и при «Разработка ВЫКЛ» это обычное дело, не тревога). */
function oqtState(check: any, opts: any[], mac: any, now: number) {
  var want = oqtWanted(check, mac), fresh = oqtFresh(mac, now);
  var macPause = fresh && mac.pause === 'mac', pause = want === OQT_PAUSE || macPause;
  var label = pause ? 'Роли: пауза' : want ? 'Роли: ' + oqtSplitText(want, opts) : 'Роли';
  var hold = fresh && (typeof mac.hold === 'string' && mac.hold !== '' || mac.seen === false);
  return { label: label, pause: pause, warn: pause || hold, quiet: !pause && !hold && !fresh };
}
function oqtPad(n: number) { return (n < 10 ? '0' : '') + n; }
/** «10:50» сегодня, «16.11 10:50» — раньше. */
function oqtTime(ms: number, now: number) {
  var d = new Date(ms), t = oqtPad(d.getHours()) + ':' + oqtPad(d.getMinutes());
  return new Date(now).toDateString() === d.toDateString() ? t : oqtPad(d.getDate()) + '.' + oqtPad(d.getMonth() + 1) + ' ' + t;
}
function oqtCount(v: any) { return typeof v === 'number' && isFinite(v) && v >= 0 ? Math.round(v) : null; }
/** Строка «что на Mac сейчас» из work/team-mac. */
function oqtMacLine(mac: any, now: number) {
  var at = mac && typeof mac.at === 'string' ? Date.parse(mac.at) : NaN;
  if (!mac || isNaN(at)) return 'Mac ещё не присылал состояние.';
  var when = oqtTime(at, now);
  if (!oqtFresh(mac, now)) return 'Mac не на связи с ' + when + ' (выключен, спит или разработка выключена). Выбор применится, когда он включится.';
  var live = oqtCount(mac.live), want = oqtCount(mac.want), extra = oqtCount(mac.extra);
  var s = 'На Mac в ' + when + ': ' + (live === null || want === null ? 'сколько ролей открыто — неизвестно'
    : 'открыто ' + live + ' из ' + want + ' ' + oqtPlural(want, 'роли', 'ролей', 'ролей'));
  if (typeof mac.mem === 'number' && isFinite(mac.mem)) s += ', свободно памяти ' + Math.round(mac.mem) + '%';
  s += '.';
  if (extra) s += ' Ещё ' + extra + ' ' + oqtPlural(extra, 'роль', 'роли', 'ролей') + ' сверх доли ' + (extra === 1 ? 'работает' : 'работают') + ' до конца своей сессии.';
  if (mac.seen === false) s += ' Mac не видит пункт долей — выбор здесь до него не дойдёт; напишите агенту.';
  if (typeof mac.hold === 'string' && mac.hold) s += ' Новые роли не открываются: ' + mac.hold.slice(0, 160) + '.';
  return s;
}
/** Мест для новых ролей: всего ролей минус открытые (и сверх доли тоже — они считаются в потолок). */
function oqtFree(mac: any) {
  var cap = oqtCount(mac && mac.cap), live = oqtCount(mac && mac.live), extra = oqtCount(mac && mac.extra) || 0;
  return cap === null || live === null ? null : Math.max(0, cap - live - extra);
}
/** Первая строка тоста после сохранения; Mac не на связи или стоит — без обещания срока (вторая строка скажет почему). */
function oqtSavedText(opt: any, wasPause: any, mac: any, now: number) {
  var ok = oqtFresh(mac, now) && mac.seen !== false && !(typeof mac.hold === 'string' && mac.hold && mac.pause !== 'queue');
  if (opt.id === OQT_PAUSE) {
    return 'Пауза сохранена.' + (ok ? ' Через 10 минут Mac перестанет открывать новые роли.' : '') + ' Открытые роли продолжают работать.';
  }
  var head = 'Сохранено: ' + opt.label + '.';
  if (!ok) return head + ' Открытые роли не закрываются.';
  // Все места заняты: роль сверх доли доделывает сессию и наследника не открывает (spawn_session.sh --handoff,
  // team_plan.py keep), её место сторож отдаёт новой доле, а сессию через 30 мин простоя снимает автоуборка
  // (решение d-team-surplus-1711).
  if (oqtFree(mac) === 0) {
    return head + (wasPause ? ' Пауза снята.' : '') + ' Все ' + (oqtCount(mac.cap) || 12) + ' мест заняты. Лишние роли доделают свою сессию и не продлятся — новая доля наступит за несколько часов. Сразу — «Разработка ВЫКЛ → ВКЛ», но это прервёт работу всех ролей.';
  }
  return head + ' Mac начнёт применять в течение 10 минут' + (wasPause ? ' и снимет паузу' : '') + '. Открытые роли не закрываются.';
}
