// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.
(function () {
  'use strict';
  // Шрифты Google — не блокируя первую отрисовку: раньше <link rel=stylesheet> в <head> держал разбор страницы, пока
  // googleapis не ответит (на мобильных сетях — десятки секунд пустого экрана). Подключаем после window.load:
  // вставленный во время разбора stylesheet всё ещё задерживает следующие скрипты (WebKit), а после load — нет.
  (function () {
    function loadFonts() {
      try {
        var fontCss = document.createElement('link');
        fontCss.rel = 'stylesheet';
        fontCss.href = 'https://fonts.googleapis.com/css2?family=Onest:wght@400;500;600;700&family=Unbounded:wght@600&family=JetBrains+Mono:wght@400;500&display=swap';
        document.head.appendChild(fontCss);
      } catch (e) { /* без шрифтов страница открывается на системных */ }
    }
    if (document.readyState === 'complete') loadFonts();
    else if (window.addEventListener) window.addEventListener('load', loadFonts, { once: true });
    else setTimeout(loadFonts, 0);
  })();
  var BASE = '/api/oq/v1/db/';
  var subs = {};
  // Выбор продукта вверху страницы (page-products.ts): код страницы получает пункты и задачи «Хода работ» только этого
  // продукта — список, счётчики, графики и отчёт по одному продукту. Полный снимок — у __oqDocs (метки продукта, кнопки
  // мёржа). Ответы (checks) и направления (kind track) — без отбора. Пункт из ссылки «#item=<id>» и перенесённый на
  // странице (__oqKeep) видны при любом выборе. Сохранённый выбор действует сразу: без мигания чужими пунктами.
  var VIEWED = { items: 1, work: 1 }, view = '', keep = Object.create(null);
  var DEFAULT = __OQ_DEFAULT_PRODUCT__, BOARD_OF = Object.create(null);
  try { view = localStorage.getItem('oq-product-filter') || ''; } catch (e) { view = ''; }
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(view)) view = '';
  // Продукт документа. Задача «Хода работ» с id «w-<slug>-…» или «<slug>-w-…» — в продукте slug: так строки плана
  // делят eval/tools/queue_focus.py и синхронизация плана с досками (TB-106), а строка tAIBE может вести карточки с
  // доски HR. Иначе задача, сводка и карта доски — в продукте своих досок (ws карточек или data.ws, карта
  // пространств — GET /products, page-products.ts), когда все известные доски одного продукта: документы tAIBE
  // пишет токен HR. Иначе — столбец product. Продукты известны после GET /products (BOARD_OF).
  function prefixProduct(id) {
    var best = '';
    Object.keys(BOARD_OF).forEach(function (w) {
      var slug = BOARD_OF[w];
      if (slug !== DEFAULT && typeof id === 'string' && (id.indexOf('w-' + slug + '-') === 0 || id.indexOf(slug + '-w-') === 0) && slug.length > best.length) best = slug;
    });
    return best;
  }
  function productOfDoc(col, d) {
    var home = d.product || DEFAULT, x = d.data, ws = [], p = '';
    if (col !== 'work' || !x) return home;
    if (!x.kind) {
      var byId = prefixProduct(d.id);
      if (byId) return byId;
    }
    if (typeof x.ws === 'string') ws = [x.ws];
    else if (Array.isArray(x.cards)) ws = x.cards.map(function (c) { return c && c.ws; });
    for (var i = 0; i < ws.length; i++) {
      var q = typeof ws[i] === 'string' ? BOARD_OF[ws[i]] : '';
      if (!q) continue;
      if (p && q !== p) return home;
      p = q;
    }
    return p || home;
  }
  function hashTarget() {
    var m = /^#item=(.+)$/.exec((typeof location !== 'undefined' && location.hash) || '');
    try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
  }
  function inView(col, docs) {
    if (!view || !VIEWED[col]) return docs;
    var target = col === 'items' ? hashTarget() : '';
    return docs.filter(function (d) {
      return productOfDoc(col, d) === view || (d.data && d.data.kind === 'track') || d.id === target || !!keep[d.id];
    });
  }
  function deliver(col) {
    var s = subs[col];
    if (!s || !s.last) return;
    var docs = inView(col, s.last);
    s.cbs.forEach(function (cb) { try { cb.ok(docs); } catch (e) { console.error(e); } });
  }
  function json(res) {
    if (!res.ok) return res.text().then(function (t) { var m = ''; try { m = JSON.parse(t).error || ''; } catch (e) {} var err = new Error(m || ('HTTP ' + res.status)); err.status = res.status; throw err; });
    return res.status === 204 ? null : res.json();
  }
  // Связь с консолью по коллекции — для бота очереди (window.__oqConn, читает frame-scripts.mjs snapshotPage): время
  // последнего удачного опроса, последняя ошибка и её HTTP-статус (0 — сеть). Бот пишет причину в сигнал «Очередь не
  // подключилась к консоли» (просьба владельца 14.11). Только числа и текст ошибки — без токенов и данных пунктов.
  var conn = window.__oqConn = window.__oqConn || {};
  function noteConn(col, e) {
    var c = conn[col] || (conn[col] = { okAt: 0, errAt: 0, err: '', status: 0, fails: 0 });
    if (!e) { c.okAt = Date.now(); c.fails = 0; return; }
    c.errAt = Date.now(); c.err = String((e && e.message) || e).slice(0, 200); c.status = (e && e.status) || 0; c.fails++;
  }
  function poll(col) {
    var s = subs[col];
    // Один запрос коллекции за раз: WebSocket queue.ready и visibilitychange звали poll поверх уже идущего и
    // качали items/checks по два раза (лишние ~4 МБ на телефоне); повтор после ответа — флагом again.
    if (s.inflight) { s.again = true; return; }
    s.inflight = true;
    clearTimeout(s.timer);
    fetch(BASE + col + (col === 'items' ? '?lean=1' : ''), { credentials: 'same-origin', headers: s.etag ? { 'If-None-Match': s.etag } : {} })
      .then(function (res) {
        if (res.status === 304) return null;
        if (!res.ok) { var err = new Error('HTTP ' + res.status); err.status = res.status; throw err; }
        s.etag = res.headers.get('ETag');
        return res.json();
      })
      .then(function (j) {
        // Связь вернулась после сбоя (выкатка консоли, сеть): снимок не изменился (304), но страница уже ушла в «только в
        // этом браузере» — отдаём последний снимок заново, и она возвращается к общей базе без перезагрузки.
        var recovered = (s.fail || 0) >= 3;
        s.fail = 0;
        noteConn(col, null);
        if (!j) { if (recovered) deliver(col); return; }
        // version — чтобы страница отличала снимок, снятый до своего сохранения (ревью #324, minor).
        // product — продукт документа (v2-lite): метка и фильтр страницы (page-products.ts), рядом с data.
        // createdAt — время создания (мс): порядок пунктов страницы при равной дате added; updatedAt — запасной ключ.
        s.last = j.docs.map(function (d) { return { id: d.id, data: d.data, version: d.version, product: d.product, updatedAt: d.updatedAt, createdAt: d.createdAt }; });
        deliver(col);
      })
      .catch(function (e) {
        s.fail = (s.fail || 0) + 1;
        noteConn(col, e);
        if (s.fail === 3) s.cbs.forEach(function (cb) { if (cb.err) cb.err(e); });
      })
      .then(function () {
        s.inflight = false;
        if (s.again) { s.again = false; poll(col); return; }
        s.timer = setTimeout(function () { poll(col); }, wsOpen ? (document.hidden ? 300000 : 60000) : (document.hidden ? 30000 : 4000));
      });
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) Object.keys(subs).forEach(function (col) { poll(col); });
  });
  // Живые события (docs/specs/queue-rust.md, фаза 2): WebSocket /api/oq/v1/ws присылает queue.changed — коллекция
  // перечитывается сразу, а не через опрос. Пока сокет открыт, опрос редкий (60 с, в фоне 5 мин); сокет закрылся —
  // прежний опрос раз в 4 с и повторное подключение с нарастающей паузой.
  var wsOpen = false, wsSocket = null, wsTries = 0, wsTimer = 0;
  function pollAll() { Object.keys(subs).forEach(function (col) { poll(col); }); }
  function wsConnect() {
    if (typeof WebSocket !== 'function' || typeof location === 'undefined') return;
    var sock;
    try { sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/oq/v1/ws'); }
    catch (e) { return; }
    wsSocket = sock;
    sock.onopen = function () { wsOpen = true; wsTries = 0; };
    sock.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m) return;
      if (m.method === 'queue.ready') { pollAll(); return; }
      if (m.method !== 'queue.changed') return;
      var col = m.params && m.params.collection;
      if (col && subs[col]) poll(col);
      else pollAll();
    };
    sock.onclose = sock.onerror = function () {
      if (wsSocket !== sock) return;
      wsSocket = null; wsOpen = false;
      var delay = [1000, 2000, 5000, 15000, 30000][Math.min(wsTries, 4)];
      wsTries++;
      clearTimeout(wsTimer);
      wsTimer = setTimeout(wsConnect, delay);
    };
  }
  wsConnect();
  var db = {
    collection: function (col) {
      return {
        onSnapshot: function (ok, err) {
          var s = subs[col] || (subs[col] = { cbs: [] });
          s.cbs.push({ ok: ok, err: err });
          if (s.cbs.length === 1) poll(col); else if (s.last) ok(inView(col, s.last));
          return function () {};
        },
        get: function () {
          return fetch(BASE + col, { credentials: 'same-origin' }).then(json).then(function (j) { return j.docs; });
        },
      };
    },
    doc: function (path) {
      var p = String(path).split('/');
      var col = p[0], id = p.slice(1).join('/');
      // opts.ifVersion: 0 — создать только если документа ещё нет (иначе 409, ошибка несёт status).
      function write(method, data, opts) {
        var body = opts && typeof opts.ifVersion === 'number' ? { data: data, ifVersion: opts.ifVersion } : { data: data };
        // ifAnswerAt — at ответа владельца, от которого начата правка: другой сохранённый ответ даст 409.
        if (opts && typeof opts.ifAnswerAt === 'string') body.ifAnswerAt = opts.ifAnswerAt;
        return fetch(BASE + col + '/' + encodeURIComponent(id), {
          method: method, credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Ops-Csrf': '1' },
          body: JSON.stringify(body),
        }).then(json).then(function (r) { if (subs[col]) poll(col); return r; });
      }
      return {
        // set — замена документа целиком (PUT); update — слияние присланных полей (PATCH), остальные поля не трогает.
        set: function (data, opts) { return write('PUT', data, opts); },
        update: function (data, opts) { return write('PATCH', data, opts); },
        // Один документ { id, data, version }; нет такого — ошибка со status 404.
        get: function () {
          return fetch(BASE + col + '/' + encodeURIComponent(id), { credentials: 'same-origin' }).then(json);
        },
      };
    },
  };
  window.claude = { use: function (cap) { return Promise.resolve(cap === 'db' ? db : null); } };
  // Последний снимок коллекции — для кнопок ENHANCE (одобрена ли голова PR), без лишнего запроса.
  window.__oqDocs = function (col) { var s = subs[col]; return s && s.last ? s.last : []; };
  // Перечитать коллекцию сейчас — после записи мимо db (смена продукта, page-products.ts).
  window.__oqRefresh = function (col) { if (subs[col]) poll(col); };
  // Выбор продукта: '' — все. Смена отдаёт коду страницы последние снимки заново, без запроса к серверу.
  window.__oqView = function (slug) {
    view = slug || '';
    keep = Object.create(null);
    Object.keys(VIEWED).forEach(deliver);
  };
  window.__oqViewOf = function () { return view; };
  window.__oqDefaultProduct = DEFAULT;
  window.__oqProductOfDoc = productOfDoc;
  // Пространства t-boards продуктов из GET /products ({slug, boards}); задачи «Хода работ» перевыдаются по новой карте.
  window.__oqBoards = function (products) {
    BOARD_OF = Object.create(null);
    (products || []).forEach(function (p) { (p && Array.isArray(p.boards) ? p.boards : []).forEach(function (w) { if (typeof w === 'string') BOARD_OF[w] = p.slug; }); });
    if (view) deliver('work');
  };
  window.__oqKeep = function (id) { keep[id] = 1; };
  // Ссылка «#item=<id>» на пункт другого продукта: отдать его странице до её обработчика (он — следующий в очереди).
  if (window.addEventListener) window.addEventListener('hashchange', function () { if (view) deliver('items'); });
})();
export {};
