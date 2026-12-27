// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.
  // ── Ход работ: данные ───────────────────────────────────────────────────────
  /* oq-pure:start — чистые функции «Хода работ» без DOM; их проверяет tests/queue-page.test.ts */
  // Цвет направления из базы попадает в style без экранирования — допускаются только токены палитры.
  var TRACK_COLOR = /^var\(--c[1-6]\)$/;
  function trackFromDb(id, d) {
    var m = /^track-([a-z][a-z0-9-]{0,29})$/.exec(id);
    if (!m || !d || d.kind !== 'track' || typeof d.name !== 'string' || !d.name.trim()) return null;
    return {
      id: m[1], name: d.name.trim().slice(0, 60),
      c: typeof d.color === 'string' && TRACK_COLOR.test(d.color) ? d.color : '',
      order: typeof d.order === 'number' && isFinite(d.order) ? d.order : null,
      archived: d.archived === true,
    };
  }
  // Базовые направления в порядке страницы; документ с их id меняет имя, цвет и порядок, новый — добавляет направление.
  function mergeTracks(seed, extra) {
    var by = {}, list = [];
    seed.forEach(function (t, i) { by[t.id] = { id: t.id, name: t.name, c: t.c, order: i + 1 }; list.push(by[t.id]); });
    extra.forEach(function (t) {
      if (!t) return;
      var cur = by[t.id];
      if (!cur) {
        cur = by[t.id] = { id: t.id, name: t.name, c: t.c || 'var(--c6)', order: t.order == null ? 100 + list.length : t.order };
        list.push(cur);
      } else {
        cur.name = t.name;
        if (t.c) cur.c = t.c;
        if (t.order != null) cur.order = t.order;
      }
      if (t.archived) cur.archived = true;
    });
    return list.filter(function (t) { return !t.archived; }).sort(function (a, b) { return a.order - b.order; });
  }
  // Закрывающие колонки досок: русские названия (пространство Lavaeon) и slug (aiBoards&eval).
  var CARD_DONE = { 'закрыто': 1, 'выполненные': 1, 'завершённые': 1, done: 1, closed: 1 };
  var CARD_REVIEW = { 'на ревью': 1, 'in-review': 1 };
  var T_BOARDS = 'https://d4dev.admin.hrhelper.space';
  var CARD_KEY = /^[A-Z][A-Z0-9]{0,15}-\d{1,7}$/, CARD_WS = /^[a-z0-9][a-z0-9-]{0,59}$/;
  var CARD_RANK = { critical: 0, high: 1, medium: 2, low: 3, P0: 0, P1: 1, P2: 2, P3: 3 };
  function rankOf(c) { return CARD_RANK[c.s] == null ? 9 : CARD_RANK[c.s]; }
  // Карточки t-boards строки (ключ и пространство): открытые раньше закрытых, ошибки раньше задач, внутри — по
  // severity/priority. Строки до перехода на доски несут id страницы прежнего трекера (32 hex) — архив: без ссылки.
  function cleanCards(list) {
    if (!Array.isArray(list)) return [];
    var seen = {};
    return list.slice(0, 150).map(function (c) {
      if (!c) return null;
      var board = typeof c.key === 'string' && CARD_KEY.test(c.key) && typeof c.ws === 'string' && CARD_WS.test(c.ws);
      var old = !board && typeof c.id === 'string' && /^[0-9a-f]{32}$/.test(c.id);
      var uid = board ? c.ws + '/' + c.key : old ? c.id : '';
      if (!uid || seen[uid]) return null;
      seen[uid] = 1;
      var st = typeof c.st === 'string' ? c.st.slice(0, 40) : '';
      return {
        key: board ? c.key : '', ws: board ? c.ws : '', archived: old,
        t: typeof c.t === 'string' ? c.t.slice(0, 160) : '', k: c.k === 'bug' ? 'bug' : 'task',
        s: typeof c.s === 'string' ? c.s.slice(0, 12) : '', st: st, c: typeof c.c === 'string' ? c.c.slice(0, 24) : '',
        mark: typeof c.mark === 'string' ? c.mark.slice(0, 24) : '',
        closed: !!CARD_DONE[st], review: !!CARD_REVIEW[st],
      };
    }).filter(Boolean).sort(function (a, b) {
      return (a.closed - b.closed) || ((a.k === 'bug' ? 0 : 1) - (b.k === 'bug' ? 0 : 1)) || (rankOf(a) - rankOf(b));
    });
  }
  function cardUrl(c) { return c.key ? T_BOARDS + '/' + c.ws + '/task/' + c.key : ''; }
  // Подпись ссылки не выдаёт себя за другой адрес — правило бота (infra/owner-queue-bot/tg-html.mjs, linkHostNote).
  // Регулярки и списки ниже тест ops-console сверяет с ботом на точное равенство, ответы — на всех сочетаниях.
  // Без пометки — только подпись буква в букву равная хосту или адресу ссылки; « (⚠️ ведёт на хост)» — подпись
  // называет другой адрес и не называет этот; « (хост)» — всё остальное. Невидимые символы подписи — метками.
  var INVISIBLE_RE = /(?![\uFE00-\uFE0F\u{E0100}-\u{E01EF}])\p{Default_Ignorable_Code_Point}/gu;
  var LINK_MARK_RE = /⟦U\+[0-9A-F]{4,6}⟧|\p{Default_Ignorable_Code_Point}/gu;
  var LINK_WORD_SPLIT_RE = /[\s()[\]{}<>«»„“”"'`,;!]+/u;
  var LINK_BARE_HOST_RE = /^((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+\p{L}{2,63})(?:[/?#]\S*)?$/u;
  var LINK_WEB_TLDS = ['com', 'net', 'org', 'io', 'dev', 'app', 'ai', 'co', 'me', 'info', 'biz', 'pro', 'tech', 'cloud', 'site',
    'online', 'space', 'xyz', 'edu', 'gov', 'int', 'eu', 'us', 'uk', 'de', 'fr', 'nl', 'pl', 'cz', 'it', 'es', 'ua', 'kz', 'uz',
    'am', 'ge', 'az', 'lt', 'lv', 'ee', 'ru', 'by', 'su', 'tv', 'gg', 'ly', 'to', 'news', 'store'];
  // рф, бел, укр, рус, москва, онлайн, сайт, орг, ком, дети, қаз, срб, мкд, мон.
  var LINK_IDN_TLDS = ['xn--p1ai', 'xn--90ais', 'xn--j1amh', 'xn--p1acf', 'xn--80adxhks', 'xn--80asehdb', 'xn--80aswg',
    'xn--c1avg', 'xn--j1aef', 'xn--d1acj3b', 'xn--80ao21a', 'xn--90a3ac', 'xn--d1alf', 'xn--l1acc'];
  function revealInvisible(s) {
    return String(s == null ? '' : s).replace(INVISIBLE_RE, function (c) {
      var hex = c.codePointAt(0).toString(16).toUpperCase();
      while (hex.length < 4) hex = '0' + hex;
      return '⟦U+' + hex + '⟧';
    });
  }
  function linkHostOf(address) {
    try { return new URL(/^https?:\/\//i.test(address) ? address : 'https://' + address).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
  }
  function linkMixedScript(s) { return /\p{Script=Latin}/u.test(s) && /(?!\p{Script=Latin})\p{L}/u.test(s); }
  // Подпись буква в букву — хост или адрес ссылки: с «www.» и без, с портом и без, со схемой и без, с «/» в конце и без.
  function linkIsExact(label, url) {
    if (!label || url.username || url.password) return false;
    var bare = url.hostname.replace(/^www\./, ''), tail = url.pathname + url.search + url.hash;
    var hosts = [bare, 'www.' + bare], tails = [tail, tail.replace(/\/$/, '')], i, j, k, hp;
    for (i = 0; i < hosts.length; i++) {
      for (j = 0; j < 2; j++) {
        hp = j && url.port ? hosts[i] + ':' + url.port : hosts[i];
        if (label === hp) return true;
        for (k = 0; k < 2; k++) if (label === hp + tails[k] || label === 'https://' + hp + tails[k]) return true;
      }
    }
    return false;
  }
  // Какой хост называет слово подписи; strong — повод для «⚠️» (см. wordClaim в tg-html.mjs).
  function linkWordClaim(word, linkHost) {
    if (/^https?:\/\//i.test(word)) { var h = linkHostOf(word); return h ? { host: h, strong: true } : null; }
    if (word !== word.toLowerCase()) return null;
    var m = LINK_BARE_HOST_RE.exec(word), host = m ? linkHostOf(m[1]) : '';
    if (!host) return null;
    var tld = host.slice(host.lastIndexOf('.') + 1);
    return { host: host, strong: LINK_WEB_TLDS.indexOf(tld) >= 0 || LINK_IDN_TLDS.indexOf(tld) >= 0 || linkMixedScript(m[1]) ||
      linkHost.indexOf(host + '.') === 0 };
  }
  function linkHostNote(label, href) {
    var url;
    try { url = new URL(href); } catch (e) { return ''; }
    var text = String(label == null ? '' : label).trim();
    if (linkIsExact(text, url)) return '';
    var host = url.hostname.replace(/^www\./, ''), names = false, other = false;
    text.replace(LINK_MARK_RE, '').normalize('NFKC').split(LINK_WORD_SPLIT_RE).forEach(function (raw) {
      var c = linkWordClaim(raw.replace(/[.:?!…]+$/u, ''), host);
      if (c && c.host === host) names = true;
      else if (c && c.strong) other = true;
    });
    return other && !names ? ' (⚠️ ведёт на ' + url.host + ')' : ' (' + url.host + ')';
  }
  // Прототипы grilling-карточки: только https, подпись обрезается; из базы в iframe попадает только проверенный адрес.
  function prototypesOf(d) {
    if (!d || !Array.isArray(d.prototypes)) return [];
    return d.prototypes.slice(0, 20).map(function (p) {
      if (!p || typeof p.href !== 'string' || !/^https:\/\/[^\s"<>]+$/.test(p.href) || p.href.length > 2000) return null;
      return { href: p.href, text: typeof p.text === 'string' && p.text ? p.text.slice(0, 120) : '' };
    }).filter(Boolean);
  }
  // Grilling: вопросы с вариантами и своим ответом; оценка согласованности считается сервером.
  function grillingOf(d) {
    var g = d && d.grilling;
    if (!g || typeof g !== 'object' || !Array.isArray(g.questions)) return null;
    var questions = g.questions.slice(0, 10).map(function (q) {
      if (!q || typeof q.id !== 'string' || typeof q.title !== 'string' || !Array.isArray(q.options)) return null;
      var opts = q.options.slice(0, 8).map(function (o) {
        if (!o || typeof o.id !== 'string' || typeof o.label !== 'string') return null;
        return { id: o.id, label: o.label.slice(0, 300), hint: typeof o.hint === 'string' ? o.hint.slice(0, 300) : '' };
      }).filter(Boolean);
      if (!opts.length) return null;
      return { id: q.id.slice(0, 40), title: q.title.slice(0, 500), hint: typeof q.hint === 'string' ? q.hint.slice(0, 500) : '', options: opts };
    }).filter(Boolean);
    var conflicts = Array.isArray(g.conflicts) ? g.conflicts.slice(0, 20).map(function (c) {
      if (!c || typeof c !== 'object' || !c.a || !c.b || typeof c.a !== 'object' || typeof c.b !== 'object') return null;
      if (typeof c.a.q !== 'string' || typeof c.b.q !== 'string') return null;
      var one = { a: { q: c.a.q.slice(0, 40) }, b: { q: c.b.q.slice(0, 40) } };
      if (typeof c.a.option === 'string') one.a.option = c.a.option.slice(0, 40);
      if (typeof c.b.option === 'string') one.b.option = c.b.option.slice(0, 40);
      if (typeof c.message === 'string') one.message = c.message.slice(0, 500);
      return one;
    }).filter(Boolean) : [];
    return questions.length ? { questions: questions, conflicts: conflicts } : null;
  }
  function grillingAnswer(q, a) {
    if (!a || typeof a !== 'object') return null;
    var x = {};
    if (typeof a.option === 'string') x.option = a.option.slice(0, 60);
    if (typeof a.text === 'string') x.text = a.text.slice(0, 2000);
    if (x.option === '__custom') return x.text && x.text.trim() ? { option: '__custom', text: x.text.trim() } : null;
    if (!x.option && x.text && x.text.trim()) return { option: '__custom', text: x.text.trim() };
    if (x.option && q.options.some(function (o) { return o.id === x.option; })) return { option: x.option };
    return null;
  }
  function grillingComplete(g, answers) {
    if (!g || !Array.isArray(g.questions)) return false;
    var ans = answers && typeof answers === 'object' ? answers : {};
    return g.questions.every(function (q) { return !!grillingAnswer(q, ans[q.id]); });
  }
  // Предпросмотр конфликтов grilling-карточки на клиенте: те же пары, что проверит серверная оценка.
  function grillingConflicts(g, answers) {
    if (!g || !Array.isArray(g.conflicts)) return [];
    var ans = answers && typeof answers === 'object' ? answers : {};
    var out = [];
    g.conflicts.forEach(function (c) {
      if (!c || !c.a || !c.b) return;
      var av = ans[c.a.q], bv = ans[c.b.q];
      if (!av || !bv) return;
      var aOk = c.a.option ? av.option === c.a.option : true;
      var bOk = c.b.option ? bv.option === c.b.option : true;
      if (aOk && bOk) out.push({ a: c.a.q, b: c.b.q, message: c.message || 'Ответы противоречат друг другу' });
    });
    return out;
  }
  function grillingProgress(g, answers) {
    if (!g || !Array.isArray(g.questions)) return { answered: 0, total: 0 };
    var ans = answers && typeof answers === 'object' ? answers : {};
    return { answered: g.questions.filter(function (q) { return !!grillingAnswer(q, ans[q.id]); }).length, total: g.questions.length };
  }
  function grillingAnswerLabel(q, a) {
    var x = grillingAnswer(q, a);
    if (!x) return '—';
    if (x.option !== '__custom') { var o = q.options.filter(function (o) { return o.id === x.option; })[0]; return o ? o.label : '—'; }
    return x.text || 'свой вариант';
  }
  // Поле выбора дат у пункта: интервал, «до» или конкретная дата (режим задаёт агент, значения — владелец).
  function dateSpecOf(d) {
    var spec = d && d.dates;
    if (!spec || typeof spec !== 'object' || ['range', 'until', 'on'].indexOf(spec.mode) < 0) return null;
    return { mode: spec.mode, label: typeof spec.label === 'string' && spec.label ? spec.label.slice(0, 120) : '' };
  }
  function fmtYmd(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    return m ? m[3] + '.' + m[2] + '.' + m[1] : '';
  }
  function datesSummary(spec, dates) {
    if (!spec || !dates || typeof dates !== 'object') return '';
    var from = fmtYmd(dates.from), to = fmtYmd(dates.to);
    if (spec.mode === 'range') return from && to ? from + ' – ' + to : from ? 'с ' + from : to ? 'до ' + to : '';
    if (spec.mode === 'until') return to ? 'до ' + to : '';
    return from ? from : to || '';
  }
  // Незакрытые карточки строк плана: со сроком (у строки есть planEnd), без срока, ждут владельца (строка владельца).
  function cardsInPlan(rows) {
    var r = { dated: 0, undated: 0, owner: 0 };
    rows.forEach(function (w) {
      (w.cards || []).forEach(function (c) {
        if (c.closed || c.archived) return;
        if (w.who === 'owner') r.owner++;
        else if (w.planEnd) r.dated++;
        else r.undated++;
      });
    });
    return r;
  }
  function plural(n, one, few, many) {
    var m10 = n % 10, m100 = n % 100;
    return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
  }
  function cardsLabel(cards) {
    var closed = cards.filter(function (c) { return c.closed; }).length;
    return cards.length + ' ' + plural(cards.length, 'карточка', 'карточки', 'карточек') + (closed ? ' · закрыто ' + closed : '');
  }
  // Строка окна карточек: всё из данных — через esc, и адрес тоже (ревью «Контроля» #239: заголовок без esc тест не ловил).
  function cardRowHtml(c) {
    var kind = c.k === 'bug' ? 'ошибка' : 'задача';
    var url = cardUrl(c);
    return '<li' + (c.closed ? ' class="is-closed"' : '') + '><span class="sev sev-' + esc(c.s || 'none') + '">' + esc(c.s || kind) + '</span>' +
      (url ? '<a href="' + esc(url) + '" target="_blank" rel="noopener">' + esc((c.key + ' ' + (c.t || '')).trim()) + '</a>'
        : '<span>' + esc(c.t || 'карточка') + ' (архив)</span>') +
      '<small>' + kind + ' · ' + esc(c.st || 'без статуса') + (c.c ? ' · ' + esc(c.c) : '') + (c.mark ? ' · ' + esc(c.mark) : '') + '</small></li>';
  }
  function statsFromDb(d) {
    if (!d || d.kind !== 'stats') return null;
    function n(v) { v = Number(v); return isFinite(v) && v >= 0 ? Math.min(Math.round(v), 1e6) : 0; }
    function pick(o, keys) { var r = {}; keys.forEach(function (k) { r[k] = n(o && o[k]); }); return r; }
    var hist = Array.isArray(d.history) ? d.history.filter(function (h) { return h && typeof h.d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(h.d); })
      .slice(-400).map(function (h) { return { d: h.d, bugs: n(h.bugs), tasks: n(h.tasks), inPlan: n(h.inPlan) }; }) : [];
    return {
      at: typeof d.at === 'string' ? d.at.slice(0, 30) : '',
      bugs: pick(d.bugs, ['critical', 'high', 'medium', 'low', 'none']), tasks: pick(d.tasks, ['P0', 'P1', 'P2', 'P3', 'none']),
      inPlan: n(d.inPlan), notInPlan: n(d.notInPlan), halfBaked: n(d.halfBaked), history: hist,
    };
  }
  // ── Ход работ: даты и отставание ────────────────────────────────────────────
  var DAYMS = 864e5;
  function dParse(s) { var m = typeof s === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(s); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null; }
  function diffD(a, b) { return Math.round((a - b) / DAYMS); }
  function planEndOf(w) { return dParse(w.basePlanEnd || w.planEnd); }
  function lagOf(w, t) {
    var pe = planEndOf(w); if (!pe) return null;
    var e = dParse(w.end);
    if (e) return diffD(e, pe);
    // «Сделано» без даты факта: до конца плана — в срок, после — сдвиг неизвестен, а не растёт каждый день.
    if (w.status === 'done') return t > pe ? null : 0;
    return t > pe ? diffD(t, pe) : 0;
  }
  // Прогноз позже срока (TB-112 п. 2): eta пишет проход досок (темп последних 14 дней). Сравнение — с текущим planEnd:
  // сдвиг, принятый владельцем, и есть новый срок. Закрытая строка и строка без eta метки не дают.
  function etaLate(w) {
    var pe = dParse(w.planEnd), eta = dParse(w.eta);
    return w.status !== 'done' && pe && eta && eta > pe ? diffD(eta, pe) : 0;
  }
  function etaLateTag(w) { var n = etaLate(w); return n > 0 ? ' <span class="eta-late">не успевает на ' + n + ' дн.</span>' : ''; }
  function stateOf(w) { return w.status === 'done' ? 'done' : (w.status === 'doing' || w.status === 'taken') ? 'doing' : w.status === 'blocked' ? 'blocked' : 'planned'; }
  // Открытые позже плана — это и есть «просрочено»: их отставание растёт каждый день. У строк с датой факта
  // (закрытых или с end при незакрытом статусе) сдвиг итоговый — они во втором списке.
  function lagGroups(ws, t) {
    var open = [], closed = [], onTime = 0;
    ws.forEach(function (w) {
      var lag = lagOf(w, t);
      if (lag === 0) { onTime++; return; }
      if (lag == null) return;
      if (stateOf(w) === 'done' || dParse(w.end)) closed.push({ w: w, lag: lag });
      else open.push({ w: w, lag: lag });
    });
    function byLag(a, b) { return b.lag - a.lag; }
    return { open: open.sort(byLag), closed: closed.sort(byLag), onTime: onTime };
  }

  // ── Фазы и версии: темп за 8 недель, фазы-выпуски, план по версиям ──────────
  var PLAN_WEEKS = 8, PLAN_AHEAD = 4;
  function weekStart(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() || 7) - 1)); }
  function isoOf(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function medianOf(xs) {
    if (!xs.length) return 0;
    var s = xs.slice().sort(function (a, b) { return a - b; }), h = s.length >> 1;
    return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
  }
  // Наклон прямой по точкам (МНК), x = 0..n-1: сколько строк в неделю прибавляется к темпу.
  function slopeOf(vals) {
    var n = vals.length; if (n < 2) return 0;
    var mx = (n - 1) / 2, my = 0, num = 0, den = 0;
    vals.forEach(function (v) { my += v; }); my /= n;
    for (var i = 0; i < n; i++) { num += (i - mx) * (vals[i] - my); den += (i - mx) * (i - mx); }
    return den ? num / den : 0;
  }
  /**
   * Недели закрытых строк плана: k недель до недели t включительно. Закрытие — статус done и дата конца end.
   * Ответ: { from, to, counts, total, mean, median, prev, last, slope, trend, ahead } — prev/last — половины окна,
   * trend — 1/0/-1 (темп рос / ровный / падал), ahead — прогноз на PLAN_AHEAD недель средним темпом окна.
   */
  function closureWeeks(rows, t, k) {
    var n = k || PLAN_WEEKS, ws0 = weekStart(t), start = new Date(ws0.getFullYear(), ws0.getMonth(), ws0.getDate() - 7 * (n - 1));
    var counts = []; for (var i = 0; i < n; i++) counts.push(0);
    (rows || []).forEach(function (w) {
      if (!w || w.status !== 'done') return;
      var e = dParse(w.end); if (!e) return;
      var idx = Math.floor(diffD(e, start) / 7);
      if (idx >= 0 && idx < n) counts[idx]++;
    });
    var total = 0; counts.forEach(function (v) { total += v; });
    var half = n >> 1, prev = 0, last = 0;
    counts.forEach(function (v, j) { if (j < n - half) prev += v; else last += v; });
    var mean = total / n, ahead = [];
    for (var a = 0; a < PLAN_AHEAD; a++) ahead.push(mean);
    return {
      from: isoOf(start), to: isoOf(new Date(ws0.getTime() + 6 * 864e5)), counts: counts, total: total,
      mean: mean, median: medianOf(counts), prev: prev, last: last,
      slope: slopeOf(counts), trend: last > prev ? 1 : last < prev ? -1 : 0, ahead: ahead,
    };
  }
  /** Фазы-выпуски Lavaeon: вехи плана («Выпуск Lavaeon …» или «Lavaeon vN …») по дате, имя — код и название из кавычек. */
  function phasesOf(rows) {
    var out = [];
    (rows || []).forEach(function (w) {
      if (!w || !w.milestone || typeof w.title !== 'string') return;
      var t = w.title.replace(/^Выпуск\s+/, '');
      if (t.indexOf('Lavaeon') !== 0) return;
      var at = dParse(w.planEnd) || dParse(w.end);
      if (!at) return;
      var m = /^Lavaeon\s+([^\s·]+)/.exec(t), q = /«([^»]+)»/.exec(t);
      var name = m ? m[1] : '';
      if (q) name += (name ? ' · ' : '') + q[1];
      out.push({
        id: w.id, name: name || w.title.slice(0, 60), title: w.title, date: isoOf(at),
        ver: typeof w.ver === 'string' ? w.ver : '', released: w.status === 'done',
      });
    });
    return out.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  }
  /**
   * План и прогноз по версиям: строки по версии (opts.verOf), сделано / открыто / по плану к сегодня / просрочено,
   * темп за окно PLAN_WEEKS недель и ориентир по нему. opts: { verOf, verName, verRank, releases: {id: 'YYYY-MM-DD'} }.
   */
  function versionsPlan(rows, t, opts) {
    opts = opts || {};
    var verOf = opts.verOf || function () { return '~'; }, verName = opts.verName || function (id) { return id; };
    var rank = opts.verRank || function () { return 99; }, rel = opts.releases || {};
    var win = closureWeeks(rows, t, PLAN_WEEKS), ws0 = weekStart(t);
    var fromD = new Date(ws0.getFullYear(), ws0.getMonth(), ws0.getDate() - 7 * (PLAN_WEEKS - 1));
    var by = {}, list = [];
    (rows || []).forEach(function (w) {
      var id = verOf(w), g = by[id];
      if (!g) {
        g = by[id] = { id: id, name: verName(id), total: 0, done: 0, open: 0, due: 0, late: 0, days: 0, closed: 0, pace: 0,
          release: typeof rel[id] === 'string' ? rel[id] : '', eta: '', etaDays: null, delay: null };
        list.push(g);
      }
      var st = w.status || 'planned', pe = planEndOf(w), e = dParse(w.end);
      g.total++;
      if (st === 'done') {
        g.done++;
        if (e && e >= fromD && e <= t) g.closed++;
      } else {
        g.open++;
        var lag = lagOf(w, t) || 0;
        if (lag > 0) { g.late++; g.days += lag; }
      }
      if (pe && pe <= t) g.due++;
    });
    list.forEach(function (g) {
      g.pace = g.closed / PLAN_WEEKS;
      if (g.open > 0 && g.pace > 0) {
        g.etaDays = Math.ceil(g.open / g.pace * 7);
        g.eta = isoOf(new Date(t.getTime() + g.etaDays * 864e5));
      }
      if (g.eta && g.release) g.delay = Math.round((dParse(g.eta) - dParse(g.release)) / 864e5);
    });
    list.sort(function (a, b) { return rank(a.id) - rank(b.id); });
    return { versions: list, win: win };
  }
  /** Зафиксированный план версий и фаз (work/plans-versions, kind: 'verplan'): только проверенные поля. */
  function verplanFromDb(d) {
    if (!d || typeof d !== 'object' || d.kind !== 'verplan') return null;
    function day(v) { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ''; }
    function ver(v) { return typeof v === 'string' ? v.trim().toLowerCase().slice(0, 10) : ''; }
    var versions = Array.isArray(d.versions) ? d.versions.slice(0, 20).map(function (v) {
      if (!v || typeof v !== 'object') return null;
      var id = ver(v.id); if (!id) return null;
      return { id: id, name: typeof v.name === 'string' ? v.name.slice(0, 60) : '', release: day(v.release), status: typeof v.status === 'string' ? v.status.slice(0, 20) : '' };
    }).filter(Boolean) : [];
    var phases = Array.isArray(d.phases) ? d.phases.slice(0, 30).map(function (p) {
      if (!p || typeof p !== 'object') return null;
      var date = day(p.date); if (!date) return null;
      return { id: typeof p.id === 'string' ? p.id.slice(0, 40) : '', name: typeof p.name === 'string' ? p.name.slice(0, 120) : '', date: date, ver: ver(p.ver) };
    }).filter(Boolean) : [];
    return {
      at: day(d.at), source: typeof d.source === 'string' ? d.source.slice(0, 60) : '',
      note: typeof d.note === 'string' ? d.note.slice(0, 600) : '', versions: versions, phases: phases,
    };
  }
  var KINDS_ORDER = ['alert', 'idea', 'bug', 'task', 'review'];
  /**
   * Очередь задач и номер версии a.b.c.d (work/task-queue, kind: 'taskqueue'; пишет infra/ai-council/task_queue.py
   * в 00:00 и 12:00 МСК без ИИ). Номер версии — только у продукта с версионированием; у остальных version: null.
   */
  function taskQueueFromDb(d) {
    if (!d || typeof d !== 'object' || d.kind !== 'taskqueue') return null;
    function num(v, max) { v = Number(v); return isFinite(v) && v >= 0 ? Math.min(Math.round(v), max == null ? 9999 : max) : 0; }
    function kind(v) { return KINDS_ORDER.indexOf(v) >= 0 ? v : 'task'; }
    var kinds = {};
    KINDS_ORDER.forEach(function (k) { kinds[k] = num(d.kinds && d.kinds[k], 1e6); });
    var items = Array.isArray(d.items) ? d.items.slice(0, 60).map(function (c) {
      if (!c || typeof c !== 'object') return null;
      var key = typeof c.key === 'string' ? c.key.slice(0, 24) : '';
      if (!CARD_KEY.test(key)) return null;
      return {
        key: key, ws: typeof c.ws === 'string' && CARD_WS.test(c.ws) ? c.ws : '',
        t: typeof c.t === 'string' ? c.t.slice(0, 160) : '', k: kind(c.k), s: typeof c.s === 'string' ? c.s.slice(0, 14) : '',
        st: typeof c.st === 'string' ? c.st.slice(0, 40) : '', due: typeof c.due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.due) ? c.due : '',
        w: num(c.w, 1e4),
      };
    }).filter(Boolean) : [];
    var v = d.version;
    var version = v && typeof v === 'object' && typeof v.number === 'string' && /^v\.\d{1,4}\.\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(v.number)
      ? { a: num(v.a), b: num(v.b), c: num(v.c), d: num(v.d), number: v.number,
          since: typeof v.since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.since) ? v.since : '' }
      : null;
    return {
      at: typeof d.at === 'string' ? d.at.slice(0, 30) : '', atMsk: typeof d.atMsk === 'string' ? d.atMsk.slice(0, 20) : '',
      open: num(d.open, 1e6), more: num(d.more, 1e6), kinds: kinds, items: items, version: version,
    };
  }

