// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.

  // Пункт долей — постоянный: отметку /team пишет любой токен агента, она не выбирает, в какой ответ писать.
  var API = '/api/oq/v1/db/', TEAM = '/api/oq/v1/team', ITEM = 'd-team-split';
  // Пункт удалён или перенесён, а ответ остался (в нём может стоять пауза) — кнопка с долями без подписей пункта.
  var FALLBACK = { options: [{ id: '6-6', label: '6-6' }, { id: '8-4', label: '8-4' }, { id: '4-8', label: '4-8' }] };
  var css = document.createElement('style');
  css.textContent = '.hb-team { position: relative; }' +
    '.hb-team .hb-dot { display: none; position: absolute; top: 5px; right: 5px; width: 8px; height: 8px; border-radius: 50%; background: var(--warn); box-shadow: 0 0 0 2px var(--bg); }' +
    '.hb-team.warn .hb-dot, .hb-team.quiet .hb-dot { display: block; }' +
    '.hb-team.quiet .hb-dot { background: var(--muted); }' +
    '.hb-team.warn .hb-long { color: var(--warn); }' +
    '.team-mac { padding: 6px 10px 10px; margin-bottom: 4px; border-bottom: 1px solid var(--line); color: var(--muted); font-size: 13px; line-height: 1.45; max-width: 340px; }' +
    '.team-opt { display: flex; width: 100%; min-height: 40px; align-items: center; justify-content: space-between; gap: 12px; padding: 9px 10px; border: 0; border-radius: 6px; background: none; color: var(--ink); font: inherit; font-size: 14px; text-align: left; cursor: pointer; }' +
    '.team-opt:hover, .team-opt:focus-visible { background: var(--accent-soft); color: var(--accent); outline-offset: -2px; }' +
    '.team-opt[aria-pressed="true"] { font-weight: 600; }' +
    '.team-opt[aria-pressed="true"]::after { content: "✓"; }' +
    '.team-opt:disabled { opacity: .5; cursor: progress; }' +
    '.oq-toast { position: fixed; left: 50%; bottom: calc(16px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%); z-index: 60; width: max-content; max-width: min(560px, calc(100vw - 32px)); box-sizing: border-box; padding: 10px 44px 10px 14px; border-radius: 10px; background: var(--ink); color: var(--bg); box-shadow: 0 8px 28px rgba(0, 0, 0, .25); font-size: 14px; line-height: 1.45; }' +
    '.oq-toast[hidden] { display: none; }' +
    '.oq-toast.err { background: var(--warn); color: #fff; }' +
    '.oq-toast p { margin: 0; } .oq-toast p + p { margin-top: 4px; opacity: .85; }' +
    '.oq-toast .oq-toast-x { position: absolute; top: 4px; right: 4px; width: 36px; height: 36px; border: 0; background: none; color: inherit; font-size: 16px; cursor: pointer; }' +
    '.oq-toast .oq-toast-undo { margin-top: 8px; min-height: 36px; padding: 0 12px; border: 1px solid currentColor; border-radius: 8px; background: none; color: inherit; font: inherit; font-weight: 600; cursor: pointer; }' +
    '@media (max-width: 1399.98px) { .hb-team .hb-long { display: none; } .hb-team .hb-ico { display: block; } .hb-team { flex: none; width: 40px; padding: 0; justify-content: center; } .hb-team::after { display: none; } }';
  document.head.appendChild(css);
  var st = { id: ITEM, item: null, check: null, mac: null }, opts = [], box = null, sum = null, list = null;
  var toastEl = null, toastTimer = 0, busy = false, macSeq = 0, painted = '', macAt = 0;
  function find(col, id) {
    var docs = window.__oqDocs ? window.__oqDocs(col) : [];
    for (var i = 0; i < docs.length; i++) if (docs[i].id === id) return docs[i];
    return null;
  }
  /** Состояние Mac; ответ старше последнего запроса и сбой не трогают прежнее. */
  function loadMac() {
    var seq = ++macSeq;
    macAt = Date.now();
    return fetch(TEAM, { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (m) { if (seq === macSeq && m && typeof m === 'object') { st.mac = m.at ? m : null; schedule(); } }, function () {});
  }
  function read() {
    var it = find('items', st.id), ch = find('checks', st.id);
    st.item = it && it.data ? it.data : null;
    // Свой только что сохранённый ответ новее снимка, снятого до записи: снимок его не откатывает.
    if (!busy && !(st.check && st.check.mine && ch && ch.data && ch.data.at !== st.check.at && Date.parse(ch.data.at) < Date.parse(st.check.at))) {
      st.check = ch && ch.data ? ch.data : null;
    }
    opts = oqtOptions(st.item || (st.check ? FALLBACK : null), st.mac);
    paint();
  }
  var queued = false;
  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(function () { queued = false; read(); });
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }
  function mount() {
    var jq = document.getElementById('jump-queue');
    if (!jq || box) return;
    painted = '';
    box = el('details', 'jump');
    box.id = 'jump-team';
    sum = el('summary', 'hb-btn hb-team');
    sum.innerHTML = '<svg class="hb-ico" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM16 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM2 20c.6-3.4 3-5 6-5s5.4 1.6 6 5M14.5 15.2c.5-.1 1-.2 1.5-.2 3 0 5.4 1.6 6 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><span class="hb-long"></span><i class="hb-dot" aria-hidden="true"></i>';
    list = el('ul', 'jump-list');
    box.appendChild(sum);
    box.appendChild(list);
    box.addEventListener('toggle', function () {
      if (!box.open) return;
      document.querySelectorAll('details.jump[open]').forEach(function (d) { if (d !== box) d.open = false; });
      loadMac();
    });
    jq.parentNode.insertBefore(box, jq.nextSibling);
  }
  function paint() {
    if (!opts.length) { if (box) { box.remove(); box = null; painted = ''; } return; }
    mount();
    if (!document.hidden && Date.now() - macAt > 5 * 60000) loadMac();
    var now = Date.now(), s = oqtState(st.check, opts, st.mac, now), line = oqtMacLine(st.mac, now), want = oqtWanted(st.check, st.mac);
    // Снимки items и checks приходят часто (статусы агентов) — меню не пересобирается под пальцем без нужды.
    var key = JSON.stringify([s, line, want, busy, opts]);
    if (key === painted) return;
    painted = key;
    sum.querySelector('.hb-long').textContent = s.label;
    sum.classList.toggle('warn', s.warn);
    sum.classList.toggle('quiet', s.quiet);
    sum.setAttribute('aria-label', s.label + '. ' + line);
    sum.setAttribute('title', line);
    list.textContent = '';
    list.appendChild(el('li', 'team-mac', line));
    opts.forEach(function (o) {
      var li = el('li'), b = el('button', 'team-opt', o.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', o.id === want ? 'true' : 'false');
      b.disabled = busy;
      b.addEventListener('click', function () { choose(o); });
      li.appendChild(b);
      list.appendChild(li);
    });
  }
  function toast(lines, err, undo) {
    if (!toastEl) {
      toastEl = el('div', 'oq-toast');
      toastEl.hidden = true;
      document.body.appendChild(toastEl);
    }
    clearTimeout(toastTimer);
    toastEl.textContent = '';
    toastEl.className = 'oq-toast' + (err ? ' err' : '');
    toastEl.setAttribute('role', err ? 'alert' : 'status');
    lines.filter(Boolean).forEach(function (t) { toastEl.appendChild(el('p', '', t)); });
    if (undo) {
      var u = el('button', 'oq-toast-undo', 'Отменить');
      u.type = 'button';
      u.addEventListener('click', function () { toastEl.hidden = true; undo(); });
      toastEl.appendChild(u);
    }
    var x = el('button', 'oq-toast-x', '✕');
    x.type = 'button';
    x.setAttribute('aria-label', 'Закрыть');
    x.addEventListener('click', function () { toastEl.hidden = true; });
    toastEl.appendChild(x);
    toastEl.hidden = false;
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, err ? 15000 : undo ? 12000 : 8000);
  }
  function save(answer) {
    var base = st.check && typeof st.check.at === 'string' ? st.check.at : '';
    return fetch(API + 'checks/' + encodeURIComponent(st.id), {
      method: 'PATCH', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Ops-Csrf': '1' },
      body: JSON.stringify({ data: answer, ifAnswerAt: base }),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (!res.ok) { var e = new Error(j.error || ''); e.status = res.status; throw e; }
        return j;
      });
    });
  }
  function fail(e) {
    if (e.status === 409) {
      if (st.check) st.check.mine = false;
      busy = false;
      read();
      if (window.__oqRefresh) window.__oqRefresh('checks'); // новый ответ — сразу, не через 4 с опроса
      return toast(['Ответ уже изменили (другое окно или бот). Выберите ещё раз.'], true);
    }
    toast([e.status ? 'Не сохранено: ' + (e.message || 'ошибка сервера ' + e.status) + '.' : 'Не сохранено: нет связи с сервером. Попробуйте ещё раз.'], true);
  }
  /** Выбор доли или паузы; prev — ответ до выбора (для «Отменить»), undo — это возврат прежнего ответа. */
  function choose(o, prev, undo) {
    if (busy) return;
    if (box) box.open = false;
    if (sum) sum.focus();
    var was = oqtWanted(st.check, st.mac);
    if (!undo && o.id === was) { toast([st.check && st.check.choice === OQT_PAUSE ? 'Пауза уже включена.' : 'Эта доля уже выбрана.', oqtMacLine(st.mac, Date.now())]); return; }
    var before = st.check ? { choice: st.check.choice, note: st.check.note } : null;
    var answer = undo ? { done: true, choice: prev.choice, note: typeof prev.note === 'string' ? prev.note : '', at: new Date().toISOString() }
      : { done: true, choice: o.id, note: '', at: new Date().toISOString() };
    busy = true;
    paint();
    save(answer).then(function (doc) {
      st.check = doc && doc.data ? doc.data : answer;
      st.check.mine = true;
      if (window.__oqRefresh) window.__oqRefresh('checks');
      // Тост — по свежему состоянию Mac: на 3G меню могло открыться раньше, чем пришло состояние.
      return loadMac().then(function () {
        if (undo) toast(['Отменено: снова ' + oqtState(st.check, opts, st.mac, Date.now()).label.replace(/^Роли: /, '') + '.']);
        else toast([oqtSavedText(o, was === OQT_PAUSE, st.mac, Date.now()), oqtMacLine(st.mac, Date.now())], false,
          before && typeof before.choice === 'string' ? function () { choose(o, before, true); } : null);
      });
    }, fail).then(function () { busy = false; paint(); });
  }
  if (window.claude) window.claude.use('db').then(function (db) {
    if (!db) return;
    ['items', 'checks'].forEach(function (col) { db.collection(col).onSnapshot(schedule); });
  });
  loadMac();
  document.addEventListener('visibilitychange', function () { if (!document.hidden) loadMac(); });
