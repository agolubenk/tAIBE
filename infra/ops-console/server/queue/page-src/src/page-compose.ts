// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.
  // ── Форма «Поставить задачу» ────────────────────────────────────────────────────────────────────────────────
  // Тип, срочность и важность угадываются по тексту, пока владелец не выбрал их сам; выбор кнопкой фиксирует ось.
  // id черновика живёт до успешной отправки: повтор после сбоя сети не создаст второй пункт — 409 сверяется с тем, что
  // уже лежит под этим id (inboxConflictOutcome).
  var composer = (function () {
    var form = document.getElementById('compose-form');
    var textEl = document.getElementById('compose-text');
    var sendEl = document.getElementById('compose-send');
    var statusEl = document.getElementById('compose-status');
    var sevGroup = form.querySelector('[data-dim="severity"]');
    var draft = { type: 'task', urgency: 'queue' };
    var manual = {};
    // Черновик отправки: id и «эта вкладка его уже отправляла» — только тогда 409 может быть своей прошлой попыткой.
    var send = { draftId: null, draftSent: false };
    var db = null;
    var busy = false;
    // Файлы к задаче (page-files.ts): «Отправить» активна и с одним файлом, форма не сворачивается, пока они есть.
    var files = FILES && FILES.compose;
    function hasFiles() { return !!(files && files.count()); }
    // Последняя задача, к которой дошли не все файлы: повтор загрузил остальное — итог переписывается без «не дошло».
    var lastUp = null;

    function newId() {
      var rand = new Uint8Array(2);
      try { crypto.getRandomValues(rand); } catch (e) { rand[0] = Math.random() * 256; rand[1] = Math.random() * 256; }
      return inboxDraftId(new Date(), rand);
    }
    function status(html, tone) { statusEl.innerHTML = html; statusEl.className = 'compose-status' + (tone ? ' ' + tone : ''); }
    // Итог отправки; up — итог загрузки файлов ({ done, total }) или null. Дошли не все — тон предупреждения.
    function savedStatus(id, now, up) {
      var partial = !!up && up.done < up.total;
      var saved = '📥 Задача сохранена во «Входящих»' + (partial
        ? ', загружено файлов ' + up.done + ' из ' + up.total + ' — что не дошло, перечислено под полем текста'
        : up && up.done ? ', файлов: ' + up.done : '');
      var live = relayLive();
      status(live
        ? saved + (live.session === 'nerve-coord'
          ? ' — передаю координатору через Нерв: он доставит сессии, статус появится у пункта. Номер: <code>' + esc(id) + '</code>'
          : ' — передаю сессии ' + lineHtml(live.session) + ': возьмёт в течение минуты, статус появится у пункта. Номер: <code>' + esc(id) + '</code>')
        : now
          ? saved + '. ' + (relay ? 'Автопередача сейчас не работает. ' : '') + 'Чтобы агент взял её сейчас, вставьте в сессию Claude: ' +
            '<span><code>Возьми входящее ' + esc(id) + '</code> <button type="button" class="copy">Копировать</button></span>'
          : saved + ' — её возьмёт агент-сессия. Номер: <code>' + esc(id) + '</code>', partial ? 'err' : 'ok');
    }
    var openBtn = document.getElementById('compose-open');
    var liveEl = document.getElementById('compose-live');
    // Черновик — в sessionStorage вкладки: закрыли окно или обновили страницу — текст и свой выбор на месте.
    var DRAFT_KEY = 'owner-queue-draft';
    var DIMS = { type: INBOX_TYPE, urgency: INBOX_URGENCY, severity: INBOX_SEVERITY };
    function saveDraft() {
      openBtn.setAttribute('data-draft', textEl.value ? '1' : '');
      openBtn.title = textEl.value ? 'Есть черновик — откройте, чтобы дописать' : '';
      try {
        if (!textEl.value && !Object.keys(manual).length) sessionStorage.removeItem(DRAFT_KEY);
        else sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ text: textEl.value.slice(0, 8000), draft: draft, manual: manual }));
      } catch (e) { /* приватное окно или квота — черновик живёт до перезагрузки */ }
    }
    function loadDraft() {
      var d = null;
      try { d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null'); } catch (e) { d = null; }
      if (!d || typeof d.text !== 'string') return;
      textEl.value = d.text.slice(0, 8000);
      Object.keys(DIMS).forEach(function (k) {
        var v = d.draft && d.draft[k];
        if (d.manual && d.manual[k] === true && typeof v === 'string' && Object.prototype.hasOwnProperty.call(DIMS[k], v)) { draft[k] = v; manual[k] = true; }
      });
      saveDraft();
    }
    function clearDraft() { openBtn.setAttribute('data-draft', ''); openBtn.title = ''; try { sessionStorage.removeItem(DRAFT_KEY); } catch (e) { /* нечего чистить */ } }
    // Горячие клавиши (входящее владельца 21.10) — по коду клавиши, не по букве (inboxHotkey в блоке oq-pure): на Mac —
    // Ctrl (браузер его не занимает, macOS-команды поля ввода здесь перехватываем), на Windows и Linux ещё и Alt —
    // Ctrl+T и Ctrl+N в Chrome до страницы не доходят (новая вкладка и окно).
    // userAgentData.platform в Chrome — «macOS», navigator.platform — «MacIntel»: без учёта регистра.
    var MAC = /mac|iphone|ipad|ipod/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '');
    var MOD = MAC ? 'Ctrl' : 'Alt';
    form.querySelectorAll('.compose-group .opt').forEach(function (b) {
      Object.keys(INBOX_HOTKEYS).forEach(function (code) {
        var hk = INBOX_HOTKEYS[code];
        if (/^Numpad/.test(code) || hk[1] !== b.dataset.val) return;
        var k = code.replace(/^(Key|Digit)/, '');
        b.setAttribute('aria-keyshortcuts', MAC ? 'Control+' + k : 'Alt+' + k + ' Control+' + k);
        b.title = MOD + '+' + k;
      });
    });
    document.getElementById('compose-keys').innerHTML = '<kbd>' + MOD + '</kbd> + <kbd>B</kbd> <kbd>I</kbd> <kbd>T</kbd> <kbd>A</kbd> — тип · ' +
      '<kbd>N</kbd> <kbd>Q</kbd> — срочность · <kbd>1</kbd>…<kbd>4</kbd> — важность ошибки и алерта · <kbd>' + (MAC ? '⌘' : 'Ctrl') + '</kbd> + <kbd>Enter</kbd> — отправить';
    function submitNow() {
      if (sendEl.disabled) return;
      // Safari младше 16 не знает requestSubmit — нажатие кнопки отправки делает то же.
      if (typeof form.requestSubmit === 'function') form.requestSubmit(); else sendEl.click();
    }
    function paint() {
      var hasSev = draft.type === 'bug' || draft.type === 'alert';
      sevGroup.hidden = !hasSev;
      // Пока идёт отправка, текст не правится: успех очищает поле, и дописанное пропало бы.
      textEl.readOnly = busy;
      form.querySelectorAll('.compose-group').forEach(function (g) {
        var dim = g.getAttribute('data-dim');
        g.querySelectorAll('.opt').forEach(function (b) {
          b.setAttribute('aria-pressed', String(draft[dim] === b.dataset.val));
          // Пункт уже собран и летит: выбор во время отправки не попал бы ни в него, ни в следующую задачу.
          b.disabled = busy;
        });
      });
      if (files) files.sync({ busy: busy, online: !!db });
      sendEl.disabled = !db || busy || (!inboxCleanText(textEl.value) && !hasFiles());
    }
    function guess() {
      var g = classifyOwnText(textEl.value);
      if (!manual.type) draft.type = g.type;
      if (!manual.urgency) draft.urgency = g.urgency;
      if (!manual.severity) draft.severity = g.severity;
      if (draft.type !== 'bug' && draft.type !== 'alert') delete draft.severity;
      else if (!draft.severity) draft.severity = draft.type === 'alert' ? 'high' : 'medium';
      paint();
    }
    textEl.addEventListener('input', function () {
      // Итог прошлой задачи (номер, «Копировать») не стираем первым символом — приглушаем до следующей отправки.
      if (statusEl.classList.contains('ok')) statusEl.classList.add('prev');
      guess(); saveDraft();
    });
    if (files) files.onChange(function () {
      if (statusEl.classList.contains('ok')) statusEl.classList.add('prev');
      // Итог прошлой отправки — по факту после каждого повтора (частичный повтор тоже меняет «загружено N из M»).
      if (lastUp) {
        var left = files.unresolved(lastUp.id);
        savedStatus(lastUp.id, lastUp.now, { done: lastUp.total - left, total: lastUp.total });
        if (!left) lastUp = null;
      }
      paint();
    });
    form.addEventListener('keydown', function (e) {
      // ⌘/Ctrl+Enter — из любого места формы (кнопки типа, «📎»), не только из текста.
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitNow(); return; }
      var hk = inboxHotkey(e, MAC);
      if (!hk || busy) return;
      if (hk[0] === 'severity' && sevGroup.hidden) return; // важность — только у ошибки и алерта
      e.preventDefault();
      draft[hk[0]] = hk[1];
      manual[hk[0]] = true;
      guess(); saveDraft();
      liveEl.textContent = { type: 'Тип', urgency: 'Срочность', severity: 'Важность' }[hk[0]] + ': ' + DIMS[hk[0]][hk[1]];
    });
    form.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('.compose-group .opt');
      if (!b || busy) return;
      var dim = b.closest('.compose-group').getAttribute('data-dim');
      draft[dim] = b.dataset.val;
      manual[dim] = true;
      guess(); saveDraft();
    });
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      if (sendEl.disabled) return;
      send.draftId = send.draftId || newId();
      // Только файлы, без текста — задача называется по первому файлу («Вложение: отчёт.pdf»).
      var plan = files ? files.plan() : null;
      var text = inboxCleanText(textEl.value) ? textEl.value : plan ? plan.fallbackText : '';
      var item = inboxItemOf({ text: text, type: draft.type, urgency: draft.urgency, severity: draft.severity, files: plan }, new Date().toISOString());
      busy = true; lastUp = null; paint(); status('Отправляю…');
      var now = draft.urgency === 'now';
      try {
        var id = await inboxCreateOnce(db, item, send, newId);
        if (!id) {
          // Прошлая попытка дошла со старым текстом, а здесь его дописали. Дописанное не сохранено — говорим прямо;
          // текст остаётся, следующая отправка уйдёт новой задачей с новым номером.
          status('Прошлая попытка дошла раньше — со старым текстом, номер <code>' + esc(send.draftId) + '</code>. ' +
            'Дописанное здесь не сохранено: «Отправить» ещё раз — уйдёт новой задачей, а прошлая останется. Получится дубль: ' +
            'если старая не нужна, отметьте её во «Входящих» «Принято».', 'err');
          send.draftId = null; send.draftSent = false;
          return;
        }
        // Пункт записан — текст уже в нём: форма очищается сразу, а не после загрузки файлов (десятки секунд на
        // медленной сети). Поле только для чтения, пока идёт загрузка, — новое не начнётся поверх (линза GLM #313).
        textEl.value = ''; send.draftId = null; send.draftSent = false; manual = {}; draft = { type: 'task', urgency: 'queue' }; clearDraft();
        // Файлы грузятся к созданному пункту; «Возьми входящее» — только когда загрузка кончилась. Сбой загрузки —
        // не «Не отправлено»: пункт есть, говорим, сколько файлов дошло.
        var up = null;
        if (plan) {
          try { up = await files.upload(id, function (t) { status('📥 Задача сохранена. ' + esc(t)); }); }
          catch (upErr) { up = { done: 0, total: plan.expected, failed: plan.expected }; }
        }
        if (up && up.done < up.total) lastUp = { id: id, now: now, total: up.total };
        savedStatus(id, now, up);
      } catch (err) {
        status('Не отправлено: ' + esc(err && err.message ? err.message : String(err)) + '. Текст на месте — попробуйте ещё раз.', 'err');
      } finally {
        busy = false; guess();
        // На сенсорном экране фокус в поле снова поднял бы клавиатуру поверх итога отправки — не возвращаем.
        if (!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches)) textEl.focus();
      }
    });
    loadDraft();
    guess();
    return {
      enable: function (shared) {
        db = shared;
        textEl.disabled = false;
        status('');
        paint();
      },
      offline: function () {
        db = null;
        textEl.disabled = true;
        status('Нет связи с очередью — задача не отправится. Обновите страницу; если не поможет, перешлите её боту в Telegram.', 'err');
        paint();
      },
    };
  })();

  // ── «Сохранить в памятки»: выбрать пункты раздела и отправить агенту запрос на памятку ─────────────────────
  // Модаль «Памятки» пишут агенты (work/memo-*). Кнопка в шапке разделов «На сервере» и «Проверить руками» шлёт им
  // входящее с промптом: сессия-создатель дорабатывает текст промптом, Контроль проверяет вторым проходом.
  (function () {
    var dlg = document.getElementById('memo-save-dlg'), noteEl = document.getElementById('memo-save-note'), listEl = document.getElementById('memo-save-list');
    var ta = document.getElementById('memo-save-prompt'), sendBtn = document.getElementById('memo-save-send'), statusEl = document.getElementById('memo-save-status');
    if (!dlg || !listEl || !ta || !sendBtn) return;
    var kindNow = '', touched = false, busy = false;
    var draftState = { draftId: null, draftSent: false };
    function newInboxId() {
      var rand = new Uint8Array(2);
      try { crypto.getRandomValues(rand); } catch (e) { rand[0] = Math.random() * 256; rand[1] = Math.random() * 256; }
      return inboxDraftId(new Date(), rand);
    }
    function chosen() {
      var out = [];
      listEl.querySelectorAll('input[type="checkbox"]:checked').forEach(function (cb) {
        var it = itemById(cb.value) || allItems().filter(function (x) { return x.id === cb.value; })[0];
        if (it) out.push(it);
      });
      return out;
    }
    function promptFor(items) {
      var label = KIND_NAME[kindNow] || kindNow;
      var lines = ['Вынеси в памятки команды и действия из раздела «' + label + '» очереди задач:'];
      items.forEach(function (it) { lines.push('- ' + it.id + ' — ' + it.title); });
      lines.push('');
      lines.push('Перед сохранением доработай текст промптом: переформулируй шаги и команды коротко и понятно, сохранив точные команды и порядок действий.');
      lines.push('Проверь результат со стороны сессии-создателя пункта и Контроля (второй проход) и исправь замечания.');
      lines.push('Запиши памятку в «Памятки» (/queue, work/memo-<id>): title, body, cmds[{label, cmd}] — команды с кнопкой «Скопировать». Мёржить и выкатывать ничего не нужно.');
      return lines.join('\n');
    }
    function refreshPrompt() {
      if (touched) return;
      ta.value = promptFor(chosen()).slice(0, 8000);
    }
    function say(text, tone) { statusEl.textContent = text || ''; statusEl.className = 'compose-status' + (tone ? ' ' + tone : ''); }
    function paint() {
      var picked = chosen().length;
      sendBtn.disabled = busy || !picked;
      if (!busy && statusEl.classList.contains('ok')) return;
    }
    function open(kind) {
      kindNow = kind;
      touched = false; draftState = { draftId: null, draftSent: false };
      var label = KIND_NAME[kind] || kind;
      var list = allItems().filter(function (it) { return it.kind === kind && !isDone(it, state[it.id] || {}); });
      noteEl.textContent = 'Раздел «' + label + '». Отметьте пункты, команды и действия которых сохранить в памятки, и отправьте агенту — сессия-создатель доработает текст, Контроль проверит вторым проходом.';
      listEl.innerHTML = list.length
        ? list.map(function (it) {
            return '<label class="memo-pick"><input type="checkbox" value="' + esc(it.id) + '" checked>' +
              '<span><b>' + esc(it.title) + '</b><br><small>' + esc(it.id) + '</small></span></label>';
          }).join('')
        : '<p class="sec-note">В разделе нет открытых пунктов для сохранения.</p>';
      ta.value = list.length ? promptFor(list).slice(0, 8000) : '';
      say('', '');
      busy = false; paint();
      if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    }
    document.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('[data-save-memo]') : null;
      if (!b) return;
      open(b.getAttribute('data-save-memo'));
    });
    // Клик по подложке и кнопкам data-close закрывает окно.
    dlg.addEventListener('click', function (ev) {
      if (ev.target.closest && ev.target.closest('[data-close]')) { if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open'); return; }
      if (ev.target === dlg) { var r = dlg.getBoundingClientRect(); if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) { if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open'); } }
    });
    ta.addEventListener('input', function () { touched = true; if (statusEl.classList.contains('ok')) statusEl.classList.add('prev'); });
    listEl.addEventListener('change', function () { if (!touched) refreshPrompt(); paint(); });
    sendBtn.addEventListener('click', async function () {
      if (busy) return;
      var text = inboxCleanText(ta.value);
      if (!text) { say('Напишите, что сохранить в памятки.', 'err'); return; }
      busy = true; sendBtn.disabled = true; say('Отправляю агенту…');
      try {
        var db = window.claude && window.claude.use ? await window.claude.use('db') : null;
        if (!db) throw new Error('нет связи с очередью');
        if (!draftState.draftId) draftState.draftId = newInboxId();
        var item = inboxItemOf({ text: text, type: 'task', urgency: 'queue' }, new Date().toISOString());
        item.title = ('В памятки: ' + ((KIND_NAME[kindNow] || kindNow) + ' — ' + chosen().map(function (x) { return x.id; }).join(', '))).slice(0, 120);
        var id = await inboxCreateOnce(db, item, draftState, newInboxId);
        if (!id) { say('Прошлая попытка дошла со старым текстом — допишите заново.', 'err'); draftState = { draftId: null, draftSent: false }; }
        else { draftState = { draftId: null, draftSent: false }; say('Отправлено агенту, номер ' + id + '. Памятка появится в «Памятках» после доработки.', 'ok'); }
      } catch (e) {
        say('Не отправлено: ' + (e && e.message ? e.message : 'нет связи с сервером') + '.', 'err');
      } finally {
        busy = false; paint();
      }
    });
  })();

  // Сбой до первого снимка коллекции — числа вшитого снимка с пометкой «нет связи».
  function markStale(loaded) {
    if (loaded || OFFLINE) return;
    OFFLINE = true;
    render();
  }
  (async function connect() {
    var db = null;
    try { db = window.claude && window.claude.use ? await window.claude.use('db') : null; } catch (e) { db = null; }
    if (!db) { setMode('local'); composer.offline(); markStale(false); return; }
    try {
      composer.enable(db);
      var col = db.collection('checks');
      remote = { save: function (id, e, base) { return saveOwnerAnswer(db, id, e, base); } };
      setMode('shared');
      // Ответы, не сохранённые до перезагрузки, — повтор с той же проверкой ifAnswerAt (ревью #324, п. 2).
      Object.keys(state).forEach(function (id) { if (state[id] && state[id].pending) persist(id); });
      if (typeof col.onSnapshot === 'function') col.onSnapshot(apply, function () { setMode('local'); markStale(LIVE.checks); });
      else if (typeof col.get === 'function') apply(await col.get());
      var items = db.collection('items');
      if (typeof items.onSnapshot === 'function') items.onSnapshot(applyItems, function () { markStale(LIVE.items); });
      else if (typeof items.get === 'function') applyItems(await items.get());
      var work = db.collection('work');
      if (typeof work.onSnapshot === 'function') work.onSnapshot(applyDbWork, function () { markStale(DB_WORK_LOADED); });
      else if (typeof work.get === 'function') applyDbWork(await work.get());
    } catch (e) { remote = null; setMode('local'); composer.offline(); markStale(false); }
  })();
