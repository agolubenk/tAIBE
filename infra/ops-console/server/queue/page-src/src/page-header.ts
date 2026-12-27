// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.
  // ── Шапка: переходы с числами, тема, окна «Поставить задачу» и «Отчёты» ─────────────────────────────────────
  var rootEl = document.documentElement, headBar = document.getElementById('head-bar');
  var phoneMq = window.matchMedia ? window.matchMedia('(max-width: 640px)') : null;
  function isPhone() { return !!(phoneMq && phoneMq.matches); }
  function smooth() { return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'; }
  // Высота липкой шапки: отступ прокрутки к якорям (scroll-padding-top) и верх липкой колонки отчётов.
  function syncBar() { rootEl.style.setProperty('--bar-h', Math.round(headBar.getBoundingClientRect().height) + 'px'); queueCols(); }
  if (window.ResizeObserver) new ResizeObserver(syncBar).observe(headBar);
  syncBar();
  // Выбор продукта встаёт в шапку после ответа /products (page-products.ts): «Ход работ» перерисуется с подписями продукта.
  if (window.MutationObserver) new MutationObserver(scheduleDash).observe(headBar, { childList: true });

  // Разделы очереди — сколько открыто; «ждёт вас снова» — отдельным числом. Входящие ведут агенты — в общее число не идут.
  var jumpQ = document.getElementById('jump-queue'), jumpQN = document.getElementById('jump-queue-n');
  function jumpQueue(openBy, againBy) {
    var total = 0, ready = queueReady(), stale = queueStale();
    jumpQ.querySelectorAll('a[data-kind]').forEach(function (a) {
      var k = a.dataset.kind, n = openBy[k] || 0, ag = againBy[k] || 0, c = a.querySelector('.jump-c');
      if (k !== 'inbox' && k !== 'prompt') total += n;
      c.textContent = !ready ? '…' : !n ? 'всё закрыто' : k === 'inbox' || k === 'prompt' ? 'у агентов: ' + n : 'ждут: ' + n + (ag ? ' · снова: ' + ag : '');
      c.classList.toggle('hot', ready && ag > 0);
    });
    jumpQN.textContent = ready ? String(total) : '…';
    jumpQN.classList.toggle('zero', ready && !total);
    jumpQN.classList.toggle('stale', stale);
    jumpQN.title = stale ? 'Нет связи с очередью — число из снимка страницы 16.10'
      : ready ? 'Открытых пунктов: решения, мёржи, сервер, проверки; входящие и промпты ведут агенты' : 'Загружаю очередь…';
  }
  // «Ход работ» — те же числа, что в плитках показателей. У графика очереди по дням своего числа здесь нет: он считает
  // и входящие, а «Очередь» рядом — только ваши пункты, два разных «ждут вас» в одной шапке путали бы.
  var jumpD = document.getElementById('jump-dash');
  function jumpDash(c, ws, lag, st) {
    var done = ws.filter(function (w) { return w.status === 'done'; }).length, cp = cardsInPlan(ws), cards = cp.dated + cp.undated + cp.owner;
    var v = {
      plan: [done + ' из ' + ws.length + ' готово'],
      status: [st && st.total ? 'закрыто ' + st.closed + ' из ' + st.total : '', !!st && st.closed < st.due],
      cards: [cards ? 'карточек: ' + cards : ''],
      lag: [lag.late ? 'просрочено: ' + lag.late : 'в срок', lag.late > 0],
      pr: [c.pr && c.pr.merged7 ? 'медиана ' + nf(c.pr.median, 1) + ' ч' : ''],
      report: [ws.length + ' ' + plural(ws.length, 'задача', 'задачи', 'задач')],
    };
    jumpD.querySelectorAll('a[data-dash]').forEach(function (a) {
      var x = v[a.dataset.dash] || [''], cnt = a.querySelector('.jump-c');
      cnt.textContent = dashReady() ? x[0] : '…'; cnt.classList.toggle('hot', dashReady() && !!x[1]);
      if (a.dataset.dash === 'cards' || a.dataset.dash === 'pr') a.parentElement.hidden = document.getElementById(a.dataset.dash === 'pr' ? 'card-pr' : 'plan-cards').hidden;
    });
  }
  function closeJumps(except) { document.querySelectorAll('details.jump[open]').forEach(function (d) { if (d !== except) d.open = false; }); }
  // Телефон: строки меню «Очередь» нажимают скрытые кнопки шапки — подписи берут у них же (что будет по нажатию).
  function paintProxies() {
    jumpQ.querySelectorAll('.jump-act').forEach(function (b) {
      var src = document.getElementById(b.dataset.proxy);
      if (!src) return; // строки-статические («Памятки» до загрузки кнопки) не теряют подпись
      var label = b.dataset.proxy === 'theme-btn' ? document.getElementById('theme-text').textContent : src.getAttribute('aria-label');
      b.textContent = label;
      if (label) b.setAttribute('aria-label', label);
    });
  }
  jumpQ.addEventListener('toggle', function () { if (jumpQ.open) paintProxies(); });
  jumpQ.addEventListener('click', function (ev) {
    var b = ev.target.closest && ev.target.closest('.jump-act');
    if (!b) return;
    // Тему видно сразу — меню остаётся, можно листать дальше. Не src.click(): кнопка вне меню, её клик закрыл бы его (Q-45).
    if (b.dataset.proxy === 'theme-btn') { nextTheme(); paintProxies(); return; }
    var src = document.getElementById(b.dataset.proxy);
    if (src) src.click();
    jumpQ.open = false;
  });
  document.querySelectorAll('details.jump').forEach(function (d) { d.addEventListener('toggle', function () { if (d.open) closeJumps(d); }); });
  document.addEventListener('click', function (ev) { if (!(ev.target.closest && ev.target.closest('details.jump'))) closeJumps(null); });
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    var d = document.querySelector('details.jump[open]');
    if (d) { d.open = false; d.querySelector('summary').focus(); }
  });
  headBar.addEventListener('click', function (ev) {
    var a = ev.target.closest && ev.target.closest('.jump-list a');
    if (!a) return;
    var d = a.closest('details.jump'); if (d) d.open = false;
    // «Одной очередью» четыре раздела скрыты: якорь никуда не ведёт — переход к пункту этого вида в общем списке.
    if (a.dataset.kind && listOfKind(a.dataset.kind, LAYOUT) === 'queue') { ev.preventDefault(); jumpToKind(a.dataset.kind); return; }
    if (!a.dataset.dash) return; // разделы очереди — обычный якорь, отступ под шапку даёт scroll-padding-top
    ev.preventDefault();
    showDash(a.getAttribute('href').slice(1));
  });
  // Карточка «Хода работ»: на телефоне — в окне «Отчёты», в две колонки — прокрутка своей колонки (окно не дёргается).
  function showDash(id) {
    var el = document.getElementById(id);
    if (!el) return;
    if (id === 'report-card') el.open = true;
    if (isPhone()) openReports(null);
    if (!isPhone() && getComputedStyle(repCol).overflowY === 'auto' && repCol.contains(el)) {
      repCol.scrollTo({ top: el.getBoundingClientRect().top - repCol.getBoundingClientRect().top + repCol.scrollTop - 8, behavior: smooth() });
    } else el.scrollIntoView({ block: 'start', behavior: smooth() });
  }

  // Тема: авто → светлая → тёмная; выбор — в localStorage (его же читает скрипт в начале страницы, до отрисовки).
  var THEME_KEY = 'owner-queue-theme', THEMES = ['auto', 'light', 'dark'];
  var THEME_NAME = { auto: 'авто', light: 'светлая', dark: 'тёмная' }, THEME_ICON = { auto: '◐', light: '☀', dark: '☾' };
  var themeBtn = document.getElementById('theme-btn');
  function themeNow() { var t = rootEl.getAttribute('data-theme'); return t === 'light' || t === 'dark' ? t : 'auto'; }
  function themeNext(t) { return THEMES[(THEMES.indexOf(t) + 1) % THEMES.length]; }
  function paintTheme() {
    var t = themeNow();
    document.getElementById('theme-icon').textContent = THEME_ICON[t];
    document.getElementById('theme-text').textContent = 'Тема: ' + THEME_NAME[t];
    themeBtn.setAttribute('aria-label', 'Тема: ' + THEME_NAME[t] + '. Нажмите — ' + THEME_NAME[themeNext(t)]);
    themeBtn.title = 'Тема: ' + THEME_NAME[t] + ' → ' + THEME_NAME[themeNext(t)];
  }
  function nextTheme() {
    var t = themeNext(themeNow());
    if (t === 'auto') rootEl.removeAttribute('data-theme'); else rootEl.setAttribute('data-theme', t);
    try { if (t === 'auto') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, t); } catch (e) { /* приватное окно — до перезагрузки */ }
    paintTheme();
    scheduleDash();
  }
  themeBtn.addEventListener('click', nextTheme);
  paintTheme();

  // Автопередача входящих сессии (server/queue/relay.ts, входящее владельца 9654): процесс под Monitor сессии
  // отмечается раз в минуту. Жив — «Возьми входящее» владельцу вставлять не нужно; нет — говорим прямо и даём команду.
  // Опрос — раз в минуту (вкладка в фоне — раз в 5 минут), ответ — меньше килобайта; старая консоль без /relay — молчим.
  // По продуктам (OPS-51): у каждого продукта своя сессия автопередачи; без product — основной продукт.
  var relay = null, relayTimer = null;
  function relayOf(product) {
    var p = product || window.__oqDefaultProduct;
    return relay ? relay.sessions.filter(function (s) { return relaySessionFits(s, p); }) : [];
  }
  function relayLive(product) { return relayOf(product).filter(function (s) { return s.alive; })[0] || null; }
  function relayCmd(id) { return '<span><code>Возьми входящее ' + esc(id) + '</code> <button type="button" class="copy">Копировать</button></span>'; }
  function relayHtml(id, product) {
    var x = relayItemState(relay, id, Date.now(), product);
    if (!x) return '';
    if (x.k === 'wait') return '📨 Передано сессии ' + lineHtml(x.session) + ' в ' + esc(fmtTime(x.at)) + ' — ждём «взял»';
    if (x.k === 'nerve') return '📨 Передано координатору через Нерв — он доставит сессии';
    if (x.k === 'sending') return '📨 Передаётся сессии ' + lineHtml(x.session) + '…';
    if (x.k === 'stuck') return '<span class="warn">📨 Передано сессии ' + lineHtml(x.session) + ' в ' + esc(fmtTime(x.at)) + ', но «взял» нет' + (x.dead ? ', а автопередача не работает' : ' 10 минут') + ' — вставьте в сессию сами:</span> ' + relayCmd(id);
    return '<span class="warn">⚠️ Автопередача не работает — чтобы агент взял сейчас, вставьте в сессию:</span> ' + relayCmd(id);
  }
  // Строка у входящего без статуса агента (после «взял» — обычный статус агента).
  function paintRelayItem(el, it, e, d) {
    var rl = el.querySelector('.relay-st');
    if (!rl) return;
    var product = window.__oqProductOf ? window.__oqProductOf(it.id) : window.__oqDefaultProduct;
    // Консоль до автопередачи по продуктам (в ответе нет products) передаёт только входящие основного продукта.
    // relay null — ответа /relay ещё нет или консоль без него: молчим, а не «никто не возьмёт» (ревью #173).
    var old = !!relay && product !== window.__oqDefaultProduct && !relay.products;
    var html = d || e.agentStatus || !relay ? '' : old ? '<span class="warn">⚠️ Автопередачи для этого продукта пока нет — задачу никто не возьмёт</span>' : relayHtml(it.id, product);
    if (rl.innerHTML !== html) rl.innerHTML = html;
    rl.hidden = !html;
    paintHolder(el, e, d, product);
  }
  // Метка держателя у входящего со статусом агента (holderState); бот читает её из .holder-st (frame-scripts.mjs).
  function paintHolder(el, e, d, product) {
    var hl = el.querySelector('.holder-st');
    if (!hl) return;
    // Линия держателя — хвостом, полная — в подсказке (OPS-39); бот берёт текст метки (frame-scripts.mjs) — тоже хвост.
    var x = d ? null : holderState(relay, e, Date.now(), product), who = x && x.session ? ' ' + lineHtml(x.session) : '';
    var html = !x ? '' : x.k === 'online' ? '🟢 Держатель' + who + ' в сети'
      : '🔇 Держатель' + who + ' молчит ' + x.hours + ' ч — координатор передаст пункт живой сессии (проверка в 09:30)';
    if (hl.innerHTML !== html) hl.innerHTML = html;
    hl.classList.toggle('warn', !!x && x.k === 'silent');
    hl.hidden = !html;
  }
  // Продукты строки «Автопередача»: выбранный в фильтре, иначе все продукты владельца (основной — первым).
  function relayProducts() {
    var def = window.__oqDefaultProduct, view = window.__oqViewOf ? window.__oqViewOf() : '';
    if (view) return [view];
    var names = relay && relay.products ? productNames() : null, list = [def];
    if (names) Object.keys(names).forEach(function (p) { if (p !== def) list.push(p); });
    return list;
  }
  function relayLine(product, named) {
    var live = relayLive(product), last = relayOf(product)[0];
    var names = named ? productNames() || {} : {}, who = named ? (names[product] || product) + ': ' : '';
    // Консоль до автопередачи по продуктам (нет products): её сессии — только основного продукта (ревью #173).
    if (!relay.products && product !== window.__oqDefaultProduct) return { ok: false, text: '⚠️ ' + who + 'автопередачи для этого продукта пока нет' };
    // Линия — хвостом (OPS-39), полная — в full для подсказки заметки.
    if (live && live.session === 'nerve-coord') return { ok: true, full: String(live.session), text: '🔁 ' + who + (named ? 'н' : 'Н') + 'овые входящие передаются координатору через Нерв (отметка в ' + fmtTime(live.at) + ')' };
    if (live) return { ok: true, full: String(live.session), text: '🔁 ' + who + (named ? 'н' : 'Н') + 'овые входящие сами уходят сессии ' + lineTail(live.session, 120) + ' (отметка в ' + fmtTime(live.at) + ')' };
    return { ok: false, full: last ? String(last.session) : '', text: '⚠️ ' + who + (last ? (named ? 'а' : 'А') + 'втопередача не работает: сессия ' + lineTail(last.session, 120) + ' не отмечалась с ' + fmtDT(new Date(last.at)) : (named ? 'а' : 'А') + 'втопередача не включена') };
  }
  function paintRelay() {
    var note = document.getElementById('relay-note');
    var list = relayProducts(), named = list.length > 1 || list[0] !== window.__oqDefaultProduct;
    var lines = relay ? list.map(function (p) { return relayLine(p, named); }) : [];
    var allOk = lines.every(function (l) { return l.ok; });
    note.hidden = !relay;
    note.classList.toggle('warn', !!relay && !allOk);
    note.textContent = !relay ? '' : lines.map(function (l) { return l.text; }).join(' · ') + (allOk
      ? ': «Возьми входящее» вставлять не нужно.'
      : '. Чтобы агент взял задачу сейчас, вставьте в сессию «Возьми входящее» с номером — команда и «Копировать» есть у пункта.');
    // Текст заметки — textContent, подсказка с полными линиями — у всей заметки (OPS-39).
    note.title = lines.map(function (l) { return l.full; }).filter(Boolean).join(' · ');
    allItems().forEach(function (it) {
      if (it.kind !== 'inbox') return;
      var el = document.querySelector('.item[data-id="' + it.id + '"]'), e = state[it.id] || {};
      if (el) paintRelayItem(el, it, e, isDone(it, e));
    });
  }
  function pollRelay() {
    clearTimeout(relayTimer);
    fetch('/api/oq/v1/relay', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { relay = j && Array.isArray(j.sessions) && j.relayed && typeof j.relayed === 'object' ? j : null; paintRelay(); }, function () { /* нет связи — прежнее состояние */ })
      .then(function () { relayTimer = setTimeout(pollRelay, document.hidden ? 300000 : 60000); });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) pollRelay(); });
  pollRelay();

  // Окна шапки: showModal — фокус внутри, Esc закрывает; ✕ (data-close) и клик по подложке — тоже. После — фокус на кнопку.
  var composeDlg = document.getElementById('compose'), reportsDlg = document.getElementById('reports-dlg'), historyDlg = document.getElementById('oq-history');
  var dashEl = document.getElementById('agents'), reportsBody = document.getElementById('reports-dlg-body');
  var openers = {}, reportsScroll = 0;
  reportsDlg.addEventListener('scroll', function () { reportsScroll = reportsDlg.scrollTop; }, { passive: true });
  function openDialog(dlg, opener) {
    if (dlg.open) return;
    openers[dlg.id] = opener || document.activeElement;
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }
  function closeDialog(dlg) { if (typeof dlg.close === 'function') dlg.close(); else { dlg.removeAttribute('open'); dlg.dispatchEvent(new Event('close')); } }
  [composeDlg, reportsDlg, historyDlg].forEach(function (dlg) {
    dlg.addEventListener('click', function (ev) {
      if (ev.target.closest && ev.target.closest('[data-close]')) { closeDialog(dlg); return; }
      if (ev.target !== dlg) return;
      var r = dlg.getBoundingClientRect(); // клик по подложке приходит самому окну, но вне его прямоугольника
      if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) closeDialog(dlg);
    });
    dlg.addEventListener('close', function () {
      var o = openers[dlg.id]; openers[dlg.id] = null;
      if (o && typeof o.focus === 'function' && document.contains(o)) o.focus();
    });
  });
  document.getElementById('compose-open').addEventListener('click', function () {
    openDialog(composeDlg, this);
    var t = document.getElementById('compose-text');
    if (!t.disabled) t.focus();
  });
  // Файлы тащат на страницу — открыть форму: бросить их можно в любую точку окна (page-files-compose.ts слушает его).
  document.addEventListener('dragenter', function (ev) {
    var dt = ev.dataTransfer;
    if (composeDlg.open || reportsDlg.open || !dt || Array.prototype.indexOf.call(dt.types || [], 'Files') < 0) return;
    openDialog(composeDlg, null);
  });
  // «Отчёты» на телефоне: «Ход работ» переезжает в окно и возвращается в колонку при закрытии.
  function openReports(opener) {
    if (reportsDlg.open) return;
    reportsBody.appendChild(dashEl);
    openDialog(reportsDlg, opener);
    reportsDlg.scrollTop = reportsScroll;
  }
  document.getElementById('reports-open').addEventListener('click', function () { openReports(this); });
  reportsDlg.addEventListener('close', function () { repCol.appendChild(dashEl); });
  // Окно стало шире телефона — отчёты возвращаются на страницу.
  function onPhoneChange() { if (!isPhone() && reportsDlg.open) closeDialog(reportsDlg); }
  if (phoneMq) { if (phoneMq.addEventListener) phoneMq.addEventListener('change', onPhoneChange); else if (phoneMq.addListener) phoneMq.addListener(onPhoneChange); }

  render();

