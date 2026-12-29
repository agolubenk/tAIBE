// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.
  // ── Уточнения владельца и ответы сессий ────────────────────────────────────────────────────────────────────
  // Вопрос — поле note при clarify:true; ответ — agentNote/agentAt сессии после вопроса. «Ознакомился» кладёт
  // пару вопрос/ответ в clarifyLog (прежние уточнения сворачиваются), очищает поле и разрешает уточнить снова.
  function clarifyAnswered(e) {
    if (!e || e.clarify !== true) return false;
    var a = typeof e.agentNote === 'string' ? e.agentNote.trim() : '';
    if (!a) return false;
    var qAt = Date.parse(e.ownerAt || e.at || '');
    var aAt = Date.parse(e.agentAt || '');
    return isNaN(qAt) || (!isNaN(aAt) && aAt > qAt);
  }
  function ackClarify(e) {
    var log = Array.isArray(e.clarifyLog) ? e.clarifyLog.slice(-9) : [];
    log.push({
      q: String(e.note || '').trim().slice(0, 1500),
      qAt: typeof e.ownerAt === 'string' && e.ownerAt ? e.ownerAt : (e.at || ''),
      a: String(e.agentNote || '').trim().slice(0, 1500),
      aAt: typeof e.agentAt === 'string' ? e.agentAt : '',
      ackAt: new Date().toISOString(),
    });
    e.clarifyLog = log;
    e.clarify = false;
    e.clarifyClear = true;
    e.note = '';
    if (e.done) e.done = false;
    markOwnAnswer(e);
    return e;
  }
  function clarifyThreadHtml(e) {
    var log = Array.isArray(e.clarifyLog) ? e.clarifyLog : [];
    var html = '';
    if (log.length) {
      html += '<details class="clarify-log"><summary>Прошлые уточнения · ' + log.length + '</summary><div class="clarify-log-body">';
      log.forEach(function (x) {
        html += '<div class="clarify-log-entry">' +
          '<div class="clarify-qa clarify-question"><div class="clarify-who">Вы</div><div class="clarify-text">' + textToHtml(String(x && x.q || '').slice(0, 1500)) + '</div></div>' +
          (x && x.a ? '<div class="clarify-qa clarify-answer"><div class="clarify-who">Ответ сессии</div><div class="clarify-text">' + textToHtml(String(x.a).slice(0, 1500)) + '</div></div>' : '') +
          '</div>';
      });
      html += '</div></details>';
    }
    if (e.clarify === true) {
      var q = String(e.note || '').trim();
      var answered = clarifyAnswered(e);
      html += '<div class="clarify-current">' +
        (q ? '<div class="clarify-qa clarify-question"><div class="clarify-who">Уточнение агенту</div><div class="clarify-text">' + textToHtml(q) + '</div></div>' : '') +
        (answered
          ? '<div class="clarify-qa clarify-answer"><div class="clarify-who">Ответ сессии</div><div class="clarify-text">' + textToHtml(String(e.agentNote || '')) + '</div></div>'
          : '<div class="clarify-wait">' + (q ? 'Ждёт ответа агента…' : 'Напишите уточнение в поле ниже — агент получит его, задача останется открытой.') + '</div>') +
        '</div>';
    }
    return html;
  }

  // ── История карточки: прежние версии пункта из журнала (GET /api/oq/v1/history/items/:id) ──
  var HIST_SNAPSHOT = { set: 1, update: 1, import: 1 };
  var HIST_ACTION = { set: 'создано', update: 'изменено', import: 'импорт', merge: 'мёрж', product: 'смена продукта', delete: 'удалено' };
  var HIST_FIELD = { title: 'заголовок', body: 'текст', cmd: 'команда 1', cmd2: 'команда 2', after: 'текст после', after2: 'текст после 2', options: 'варианты', chips: 'метки', links: 'ссылки', archived: 'архив', field: 'подпись поля', placeholder: 'подсказка', inbox: 'входящее', source: 'источник', added: 'дата' };
  var histReq = 0, histItem = '', histLastSnap = undefined;
  function histFieldName(k) { return HIST_FIELD[k] || k; }
  var HIST_TAGS = { P: 1, BR: 1, STRONG: 1, B: 1, EM: 1, I: 1, CODE: 1, PRE: 1, UL: 1, OL: 1, LI: 1, A: 1, DIV: 1, SPAN: 1 };
  // Текст версии: обычные строки — как на карточке (textToHtml), HTML — безопасно, по белому списку тегов и https-ссылкам.
  function histRichHtml(t) {
    if (typeof t !== 'string' || !t.trim()) return '';
    if (!/<\/?[a-z][^>]*>/i.test(t)) return textToHtml(t);
    var tmp = document.createElement('div');
    tmp.innerHTML = t;
    function clean(node) {
      if (node.nodeType === 3) return esc(node.nodeValue || '');
      if (node.nodeType !== 1) return '';
      var tag = node.tagName.toLowerCase(), inner = '';
      for (var i = 0; i < node.childNodes.length; i++) inner += clean(node.childNodes[i]);
      if (!HIST_TAGS[node.tagName]) return inner;
      if (tag === 'br') return '<br>';
      if (tag === 'a') {
        var href = node.getAttribute('href') || '';
        if (/^https:\/\/[^\s"<>]+$/.test(href)) return '<a href="' + esc(href) + '" target="_blank" rel="noopener">' + inner + '</a>';
        return inner;
      }
      return '<' + tag + '>' + inner + '</' + tag + '>';
    }
    var out = '';
    for (var i = 0; i < tmp.childNodes.length; i++) out += clean(tmp.childNodes[i]);
    return out;
  }
  function histSnapHtml(snap) {
    if (!snap || typeof snap !== 'object' || snap.truncated === true) {
      if (!snap) return '';
      if (snap.truncated === true) return '<p class="hist-note">Снимок обрезан в журнале' + (snap.afterLen ? ' (' + esc(String(snap.afterLen)) + ' симв.)' : '') + '.</p>';
      return '<pre>' + esc(JSON.stringify(snap, null, 2).slice(0, 4000)) + '</pre>';
    }
    var h = '<div class="hist-snap">';
    if (typeof snap.kind === 'string') h += '<div class="hist-keys">вид: ' + esc(snap.kind) + '</div>';
    if (typeof snap.title === 'string') h += '<div class="hist-title">' + esc(snap.title) + '</div>';
    if (typeof snap.body === 'string' && snap.body) h += histRichHtml(snap.body.slice(0, 4000));
    if (typeof snap.cmd === 'string' && snap.cmd) h += '<div class="hist-keys">Команда 1</div><pre>' + esc(snap.cmd.slice(0, 4000)) + '</pre>';
    if (typeof snap.after === 'string' && snap.after) h += histRichHtml(snap.after.slice(0, 4000));
    if (typeof snap.cmd2 === 'string' && snap.cmd2) h += '<div class="hist-keys">Команда 2</div><pre>' + esc(snap.cmd2.slice(0, 4000)) + '</pre>';
    if (typeof snap.after2 === 'string' && snap.after2) h += histRichHtml(snap.after2.slice(0, 4000));
    if (Array.isArray(snap.options) && snap.options.length) h += '<div class="hist-keys">Варианты: ' + snap.options.map(function (o) { return o && typeof o.label === 'string' ? esc(o.label) : ''; }).filter(Boolean).join(' · ') + '</div>';
    if (snap.archived === true) h += '<div class="hist-keys">архив</div>';
    return h + '</div>';
  }
  function histEventHtml(e, prev, current) {
    var time = isNaN(new Date(e.at)) ? '' : fmtDT(new Date(e.at));
    var keys = histChangedKeys(e.after, prev);
    var h = '<details class="hist-ev"' + (current ? ' open' : '') + '><summary><span class="hist-at">' + esc(time) + '</span><span>' + esc(HIST_ACTION[e.action] || e.action || '') + '</span>' +
      (current ? '<span class="chip chip-updated">текущая версия</span>' : '') + '<span class="hist-actor">' + esc(e.actor || '') + '</span></summary>';
    if (keys && keys.length) h += '<div class="hist-keys">Поля: ' + esc(keys.map(histFieldName).join(', ')) + '</div>';
    h += histSnapHtml(e.after);
    return h + '</details>';
  }
  function loadHistory(id, before, append) {
    var body = document.getElementById('oq-history-body');
    if (!body) return;
    var token = ++histReq;
    if (!append) { histLastSnap = undefined; body.innerHTML = '<p class="hist-note">Загружаю историю…</p>'; }
    var url = '/api/oq/v1/history/items/' + encodeURIComponent(id) + '?limit=25' + (before ? '&before=' + encodeURIComponent(before) : '');
    fetch(url, { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      if (token !== histReq) return;
      var events = Array.isArray(j.events) ? j.events : [];
      if (!append) body.innerHTML = '';
      var html = '', carry = histLastSnap, oldestSnap = histLastSnap, haveOldest = histLastSnap !== undefined;
      events.forEach(function (e, i) {
        var prev = j.next ? null : undefined;
        if (i === 0 && append && carry !== undefined) prev = carry;
        for (var k = i + 1; k < events.length; k++) if (HIST_SNAPSHOT[events[k].action]) { prev = events[k].after; break; }
        html += histEventHtml(e, prev, !append && i === 0);
      });
      for (var z = events.length - 1; z >= 0; z--) {
        if (HIST_SNAPSHOT[events[z].action]) { oldestSnap = events[z].after; haveOldest = true; break; }
      }
      histLastSnap = haveOldest ? oldestSnap : undefined;
      if (!events.length && !append) html = '<p class="hist-note">История пуста.</p>';
      if (j.next) html += '<button type="button" class="hist-more" data-next="' + esc(String(j.next)) + '">Показать более старые</button>';
      body.insertAdjacentHTML('beforeend', html);
    }).catch(function (e) {
      if (token !== histReq) return;
      if (!append) body.innerHTML = '';
      body.insertAdjacentHTML('beforeend', '<p class="hist-note">Не удалось загрузить историю: ' + esc(e.message || String(e)) + '</p>');
    });
  }
  function openHistory(id, opener) {
    var dlg = document.getElementById('oq-history'); if (!dlg) return;
    var h = document.getElementById('oq-history-h'), it = itemById(id);
    if (h) h.textContent = 'История карточки' + (it && it.title ? ': ' + it.title : '');
    histReq = 0; histItem = id; histLastSnap = undefined;
    loadHistory(id, '', false);
    openDialog(dlg, opener);
  }

  var DB_ITEMS = [], dbItemsKey = '';
  // Выбран продукт не HR (выбор вверху, page-scripts.ts __oqView): вшитые пункты — HR, их нет в числах.
  function otherProduct() { var v = window.__oqViewOf ? window.__oqViewOf() : ''; return !!v && v !== window.__oqDefaultProduct; }
  function allItems() { return (otherProduct() ? [] : ITEMS).concat(DB_ITEMS); }
  // До ответов и пунктов очереди — «…», не числа вшитого снимка 16.10 (QA, 23.10); без связи — снимок с пометкой.
  var LIVE = { checks: false, items: false }, OFFLINE = false;
  function queueLive() { return LIVE.checks && LIVE.items; }
  function queueReady() { return queueLive() || OFFLINE; }
  function queueStale() { return OFFLINE && !queueLive(); }
  function dashReady() { return (queueLive() && DB_WORK_LOADED) || OFFLINE; }
  function dashStale() { return OFFLINE && !(queueLive() && DB_WORK_LOADED); }
  // Пункт из ссылки «#item=<id>»: выделение ставит mount (пункты базы перемонтируются при каждом их изменении),
  // прокрутка — один раз, когда пункт появился на странице: пункты базы приходят после загрузки.
  var TARGET = targetFromHash(location.hash), targetShown = false;
  function mount(it, fromDb) {
    var list = document.querySelector('#sec-' + it.kind + ' .list');
    if (!list) return;
    var html = renderItem(it);
    if (fromDb) html = html.replace('<article class="item"', '<article class="item" data-src="db"');
    if (it.id === TARGET) html = html.replace('<article class="item"', '<article class="item is-target"');
    list.insertAdjacentHTML('beforeend', html);
  }
  // Раскладка очереди (просьба владельца 13.11): «по разделам» (по умолчанию) или «одной очередью» — решения, мёржи,
  // сервер и проверки одним списком #sec-queue по порядку выполнения. Выбор — в этом браузере (localStorage
  // oq-queue-layout); приватное окно или запрет хранилища — до перезагрузки.
  var LAYOUT_KEY = 'oq-queue-layout', LAYOUT = 'sections';
  try { LAYOUT = layoutOf(localStorage.getItem(LAYOUT_KEY)); } catch (e) { LAYOUT = 'sections'; }
  // Пункты в списках — по порядку orderItems (от старых к новым; «одной очередью» выполненные — после открытых). Узлы
  // переносятся, только если порядок другой: ответ в поле и раскрытые блоки переживают перенос, фокус возвращается.
  function placeItems() {
    var byId = {}, groups = {};
    document.querySelectorAll('section .list > .item[data-id]').forEach(function (el) { byId[el.dataset.id] = el; });
    ITEMS.concat(DB_ITEMS).forEach(function (it) {
      var key = listOfKind(it.kind, LAYOUT);
      if (byId[it.id]) (groups[key] = groups[key] || []).push(it);
    });
    var active = document.activeElement;
    // Тающий пункт — на месте открытого: «одной очередью» он не уезжает к выполненным, пока тает.
    var doneOf = function (it) { return isDone(it, state[it.id]) && !MELT[it.id]; };
    Object.keys(groups).forEach(function (key) {
      var list = document.querySelector('#sec-' + key + ' .list');
      if (!list) return;
      var els = orderItems(groups[key], key === 'queue' ? doneOf : null).map(function (it) { return byId[it.id]; });
      var same = list.children.length === els.length && els.every(function (el, i) { return list.children[i] === el; });
      if (!same) els.forEach(function (el) { list.appendChild(el); });
    });
    if (active && active !== document.activeElement && active.isConnected && active.focus) active.focus({ preventScroll: true });
  }
  // Кнопка раскладки в шапке называет ту раскладку, на которую переключит; значок — тоже её (полосы — один список,
  // блоки — разделы). «К решениям ↓» «одной очередью» ведёт к общему списку: раздел решений скрыт.
  var LAYOUT_ICON = { one: 'M4 6h16M4 10h16M4 14h16M4 18h16', sections: 'M4 5h6M4 9h6M14 5h6M14 9h6M4 15h6M4 19h6M14 15h6M14 19h6' };
  var layoutBtn = document.getElementById('layout-btn');
  // Инструкция ssh живёт в разделе «На сервере»; «одной очередью» он скрыт, и ссылка «как подключиться» вела бы в
  // невидимый узел. Поэтому инструкция переезжает в конец общего списка (команды сервера теперь там) и обратно.
  var sshHowto = document.getElementById('ssh-howto');
  // Памятка «Вход и выход на сервер» живёт в «Памятках» (page-memos.ts, work/<продукт>-memo-…); старый блок — ссылка.
  var sshMemoBtn = document.getElementById('ssh-memo-open');
  if (sshMemoBtn) sshMemoBtn.addEventListener('click', function () {
    var b = document.getElementById('memos-open');
    if (b) b.click();
  });
  function placeSshHowto(one) {
    var sec = document.getElementById(one ? 'sec-queue' : 'sec-server');
    // Нет узла (правка разметки) — инструкция не переезжает, но переключатель раскладки работает.
    if (!sshHowto || !sec) return;
    if (one) sec.appendChild(sshHowto); else sec.insertBefore(sshHowto, sec.querySelector('.list'));
  }
  function paintLayout() {
    var one = LAYOUT === 'one', next = one ? 'По разделам' : 'Одной очередью';
    document.getElementById('sec-queue').hidden = !one;
    ['decision', 'merge', 'server', 'check'].forEach(function (k) { document.getElementById('sec-' + k).hidden = one; });
    placeSshHowto(one);
    document.getElementById('layout-text').textContent = next;
    document.getElementById('layout-ico').setAttribute('d', LAYOUT_ICON[one ? 'sections' : 'one']);
    layoutBtn.setAttribute('aria-label', next);
    layoutBtn.title = one ? 'Вернуть разделы: решения, мёржи, на сервере, проверить руками'
      : 'Решения, мёржи, сервер и проверки — одним списком по порядку выполнения';
    var toDec = document.querySelector('.hb-to-dec');
    if (toDec) { toDec.setAttribute('href', one ? '#sec-queue' : '#sec-decision'); toDec.textContent = one ? 'К очереди ↓' : 'К решениям ↓'; }
  }
  layoutBtn.addEventListener('click', function () {
    LAYOUT = LAYOUT === 'one' ? 'sections' : 'one';
    try { localStorage.setItem(LAYOUT_KEY, LAYOUT); } catch (e) { /* приватное окно — до перезагрузки */ }
    paintLayout();
    placeItems();
  });
  paintLayout();
  // Переход «Очередь → Решения» и т. п. «одной очередью»: раздела нет — к первому видимому открытому пункту этого вида в
  // общем списке (выбор продукта и «Скрыть выполненные» прячут пункты), нет такого — к началу списка.
  function jumpToKind(kind) {
    var els = document.querySelectorAll('#sec-queue .item[data-kind="' + kind + '"]'), el = null;
    for (var i = 0; i < els.length && !el; i++) if (!els[i].classList.contains('is-done') && els[i].getClientRects().length) el = els[i];
    if (!el) { document.getElementById('sec-queue').scrollIntoView({ block: 'start', behavior: smooth() }); return; }
    el.setAttribute('tabindex', '-1');
    el.scrollIntoView({ block: 'start', behavior: smooth() });
    el.focus({ preventScroll: true });
  }
  function showTarget() {
    if (!TARGET || targetShown) return;
    var el = document.querySelector('.item[data-id="' + TARGET + '"]');
    if (!el) return;
    targetShown = true;
    el.setAttribute('tabindex', '-1');
    el.scrollIntoView({ block: 'center' });
    el.focus({ preventScroll: true });
  }
  window.addEventListener('hashchange', function () {
    var prev = document.querySelector('.item.is-target');
    if (prev) prev.classList.remove('is-target');
    TARGET = targetFromHash(location.hash); targetShown = false;
    var el = TARGET && document.querySelector('.item[data-id="' + TARGET + '"]');
    if (el) el.classList.add('is-target');
    showTarget();
  });
  // Выбранная карточка: клик по карточке или стрелки — is-target + #item=<id> без перезагрузки и без прыжка.
  // Горячие клавиши выбранной карточки — как в «Пульте»: h история, i id, l ссылка, q отложить, e изменить ответ.
  function selectCard(id: any, scroll: any): void {
    if (!id) return;
    var prev: any = document.querySelector('.item.is-target');
    if (prev && prev.dataset.id !== id) prev.classList.remove('is-target');
    TARGET = id; targetShown = true;
    var el: any = itemEl(id);
    if (el) el.classList.add('is-target');
    try { history.replaceState(null, '', '#item=' + encodeURIComponent(id)); } catch (e) { /* приватное окно */ }
    if (scroll && el) el.scrollIntoView({ block: 'center' });
  }
  function visibleCards(): any[] {
    var all = document.querySelectorAll('section .list > .item[data-id]');
    var out: any[] = [];
    for (var i = 0; i < all.length; i++) if ((all[i] as any).getClientRects().length > 0) out.push(all[i]);
    return out;
  }
  function stepCard(dir: any): void {
    var cards = visibleCards(); if (!cards.length) return;
    var i = cards.findIndex(function (el: any) { return el.dataset.id === TARGET; });
    if (i < 0) i = 0; else i = Math.max(0, Math.min(cards.length - 1, i + dir));
    selectCard(cards[i].dataset.id, true);
    try { cards[i].focus({ preventScroll: true }); } catch (e) { /* не фокусируется — не беда */ }
  }
  document.addEventListener('click', function (ev: any) {
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('button, a, input, textarea, select, summary, label, details')) return;
    var el = t.closest('.item[data-id]');
    if (el) selectCard(el.dataset.id, false);
  });
  document.addEventListener('keydown', function (ev: any) {
    if (ev.defaultPrevented) return;
    var t = ev.target;
    var tag = t && t.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || (t && t.isContentEditable)) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (document.querySelector('dialog[open]')) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      if (t && t.closest && t.closest('.options, .grill, .gq, .dates')) return;
      ev.preventDefault();
      stepCard(ev.key === 'ArrowDown' ? 1 : -1); return;
    }
    if (ev.code === 'KeyJ' || ev.key === 'j') { ev.preventDefault(); stepCard(1); return; }
    if (ev.code === 'KeyK' || ev.key === 'k') { ev.preventDefault(); stepCard(-1); return; }
    var el: any = TARGET ? itemEl(TARGET) : null;
    if (!el) { var cards = visibleCards(); if (!cards.length) return; el = cards[0]; selectCard(el.dataset.id, false); }
    if (ev.code === 'KeyH') { var hb = el.querySelector('.hist-btn'); if (hb) { ev.preventDefault(); hb.click(); } return; }
    if (ev.code === 'KeyI') { var bi = el.querySelector('[data-copy-id]'); if (bi) { ev.preventDefault(); bi.click(); } return; }
    if (ev.code === 'KeyL') { var bl = el.querySelector('[data-copy-link]'); if (bl) { ev.preventDefault(); bl.click(); } return; }
    if (ev.code === 'KeyQ') {
      var dz: any = el.querySelector('details.snooze-more');
      if (dz) { ev.preventDefault(); dz.open = !dz.open; var f: any = dz.open && dz.querySelector('.snooze-set'); if (f && f.focus) f.focus(); }
      return;
    }
    if (ev.code === 'KeyE') { var br: any = el.querySelector('.reopen'); if (br) { ev.preventDefault(); br.click(); } return; }
  });
  // Таяние ответа (просьба владельца 15.11): MELT[id] — пункт, на который владелец только что ответил на этой странице.
  // Пока он тает, он не прячется к выполненным и стоит на месте открытого; вид и 10 с — CSS (.is-melting, oq-melt),
  // конец — animationend. Ответ с другого устройства или от агента не тает: при загрузке страницы выполненных много.
  var MELT: any = {};
  var MELT_MS = 10000, meltTick = 0;
  function meltRemaining(el) {
    if (typeof el.getAnimations !== 'function') return null;
    var anims = el.getAnimations();
    for (var i = 0; i < anims.length; i++) {
      var a = anims[i];
      if (a.animationName && /^oq-melt/.test(a.animationName) && a.currentTime != null) {
        return Math.max(0, Math.ceil((MELT_MS - Number(a.currentTime)) / 1000));
      }
    }
    return null;
  }
  // Обратный отсчёт на тающей карточке: число секунд от 10 до 0 идёт по времени CSS-анимации и исчезает вместе с ней.
  // Секунда отсчёта — тик 250 мс; карточка и её .melt-left кэшируются, пока узел в DOM (render перемонтирует карточки).
  var MELT_CELLS = {};
  function meltCell(id) {
    var c = MELT_CELLS[id];
    if (c && c.isConnected) return c;
    var el = itemEl(id); c = el ? el.querySelector('.melt-left') : null;
    if (c) MELT_CELLS[id] = c; else delete MELT_CELLS[id];
    return c;
  }
  function updateMeltCount() {
    var any = false;
    Object.keys(MELT).forEach(function (id) {
      var c = meltCell(id); if (!c) return;
      var el = c.closest('.item'); if (!el) { delete MELT_CELLS[id]; return; }
      var left = document.body.classList.contains('hide-done') ? meltRemaining(el) : null;
      if (left === null) { c.hidden = true; if (c.textContent) c.textContent = ''; return; }
      c.hidden = false;
      var txt = left > 0 ? left + ' с' : '';
      if (c.textContent !== txt) c.textContent = txt;
      if (left > 0) any = true;
    });
    clearTimeout(meltTick); meltTick = 0;
    if (any) meltTick = setTimeout(updateMeltCount, 250);
  }
  function kickMeltCount() { if (meltTick) clearTimeout(meltTick); meltTick = 0; updateMeltCount(); if (Object.keys(MELT).length) setTimeout(updateMeltCount, 250); }
  function itemEl(id) { return id ? document.querySelector('.item[data-id="' + id + '"]') : null; }
  function itemById(id) { var all = allItems(); for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i]; return null; }
