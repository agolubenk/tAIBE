// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.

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
