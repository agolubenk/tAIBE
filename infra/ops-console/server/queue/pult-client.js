/**
 * Клиент страницы /queue в дизайне «Пульт» (прототип из PR #944): очередь задач на живых данных очереди.
 * Данные — те же документы базы консоли, что у прежней страницы: GET /api/oq/v1/db/items?open=1, /db/checks,
 * /products. Ответы владельца пишутся в checks/<id> слиянием (PATCH) — как это делает прежняя страница.
 */
(function () {
  'use strict';

  var KINDS = [
    { id: 'decision', label: 'решения', single: 'Решение', icon: '?', confirm: 'Готово' },
    { id: 'permit', label: 'разрешения', single: 'Разрешение', icon: '§', confirm: 'Разрешить' },
    { id: 'merge', label: 'мёржи', single: 'Мёрж', icon: '⇥', confirm: 'Влить' },
    { id: 'server', label: 'на сервере', single: 'На сервере', icon: '☰', confirm: 'Выполнил' },
    { id: 'check', label: 'проверить', single: 'Проверить руками', icon: '✓', confirm: 'Проверил' },
    { id: 'inbox', label: 'входящие', single: 'Входящее', icon: '!', confirm: 'Готово' },
    { id: 'prompt', label: 'промпты', single: 'Промпт', icon: '»', confirm: 'Готово' }
  ];
  var KIND_BY_ID = {};
  KINDS.forEach(function (k) { KIND_BY_ID[k.id] = k; });

  var DEF = {
    filter: 'all', query: '', showWaiting: false, order: 'sections',
    view: 'split', layout: 'list-left', theme: 'auto', density: 'comfortable',
    products: null
  };
  var STORE = 'pult-state';

  function loadState() {
    var s = null;
    try { s = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch (e) { s = null; }
    var out = Object.assign({}, DEF, s || {});
    if (!Array.isArray(out.products)) out.products = [];
    return out;
  }
  function save() { try { localStorage.setItem(STORE, JSON.stringify(state)); } catch (e) { /* приватный режим */ } }

  var state = loadState();
  var ITEMS = [], PRODUCTS = [];
  var CHECKS = {};
  var currentId = null, loading = false, again = false, live = false;
  var sel = {}, gsel = {};
  var PAGE_TITLES = { queue: 'Очередь задач', inbox: 'Входящие задачи и идеи' };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function toast(text, opts) {
    opts = opts || {};
    var kind = opts.kind || 'info';
    var el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    el.innerHTML = '<span class="tx"><span class="tt">' + esc(text) + '</span>' +
      (opts.desc ? '<span class="td">' + esc(opts.desc) + '</span>' : '') + '</span>';
    $('toasts').appendChild(el);
    setTimeout(function () { el.classList.add('out'); setTimeout(function () { el.remove(); }, 400); }, opts.duration || 3600);
  }
  function api(path, opts) {
    var init = Object.assign({ credentials: 'same-origin', headers: {} }, opts || {});
    if (init.body) init.headers['Content-Type'] = 'application/json';
    return fetch(path, init).then(function (r) {
      if (!r.ok) {
        var err = new Error('HTTP ' + r.status);
        err.status = r.status;
        throw err;
      }
      return r.json();
    });
  }

  function parseAdded(v) {
    if (typeof v !== 'string') return 0;
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
    if (!m) return 0;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], 12, 0, 0);
  }
  function fmtAge(ts) {
    if (!ts) return '';
    var m = Math.floor((Date.now() - ts) / 60000);
    if (m < 1) return 'сейчас';
    if (m < 60) return m + ' мин';
    var h = Math.floor(m / 60);
    if (h < 24) return h + ' ч';
    var d = Math.floor(h / 24);
    return d + ' дн';
  }
  function fmtWhen(iso) {
    var t = Date.parse(iso);
    if (!t) return '';
    try {
      return new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }
  function prodName(id) {
    for (var i = 0; i < PRODUCTS.length; i++) if (PRODUCTS[i].id === id) return PRODUCTS[i].name;
    return id || '';
  }
  function repoShort(repo) {
    var s = String(repo || '');
    var p = s.split('/');
    return p.length > 1 ? p[p.length - 1] : s;
  }
  function mergeCmd(d) {
    if (!d || !d.pr) return '';
    var flag = d.mergeMethod === 'squash' ? '--squash' : d.mergeMethod === 'rebase' ? '--rebase' : '--merge';
    var cmd = 'gh pr merge ' + d.pr + ' ' + flag;
    if (d.sha) cmd += ' --match-head-commit ' + String(d.sha).slice(0, 12);
    if (d.repo) cmd += ' -R ' + d.repo;
    if (d.base && d.base !== 'main' && d.base !== 'board-agents') cmd += ' --base ' + d.base;
    return cmd;
  }
  function grillingOf(d) {
    var g = d && d.grilling;
    if (!g || typeof g !== 'object' || !Array.isArray(g.questions)) return null;
    var qs = g.questions.slice(0, 10).map(function (q) {
      if (!q || typeof q.id !== 'string' || typeof q.title !== 'string' || !Array.isArray(q.options)) return null;
      var opts = q.options.slice(0, 8).map(function (o) {
        if (!o || typeof o.id !== 'string' || typeof o.label !== 'string') return null;
        return { id: o.id, label: o.label.slice(0, 300), hint: typeof o.hint === 'string' ? o.hint.slice(0, 300) : '' };
      }).filter(Boolean);
      if (!opts.length) return null;
      return { id: q.id.slice(0, 40), title: q.title.slice(0, 500), hint: typeof q.hint === 'string' ? q.hint.slice(0, 500) : '', options: opts };
    }).filter(Boolean);
    return qs.length ? { questions: qs } : null;
  }
  function prototypesOf(d) {
    var out = [];
    if (Array.isArray(d.prototypes)) {
      d.prototypes.slice(0, 10).forEach(function (p) {
        if (!p || typeof p.href !== 'string' || !/^https:\/\//.test(p.href) || p.href.length > 2000) return;
        out.push({ href: p.href, text: String(p.text || p.title || 'Прототип').slice(0, 120) });
      });
    }
    if (Array.isArray(d.links)) {
      d.links.slice(0, 10).forEach(function (l) {
        if (!l || typeof l.href !== 'string' || !/^https?:\/\//.test(l.href) || l.href.length > 2000) return;
        out.push({ href: l.href, text: String(l.text || l.href).slice(0, 120) });
      });
    }
    return out;
  }
  function mapItem(doc) {
    var d = doc.data || {};
    var kind = String(d.kind || '');
    var k = KIND_BY_ID[kind] || { id: kind || 'inbox', single: kind || 'Пункт', icon: '•', confirm: 'Готово' };
    var name = prodName(doc.product);
    var ts = doc.createdAt || parseAdded(d.added);
    var scheduled = !!(d.scheduledAt && Date.parse(d.scheduledAt) > Date.now());
    var src = String(d.source || d.from || '').slice(0, 60);
    var g = grillingOf(d);
    var opts = null;
    if (Array.isArray(d.options)) {
      opts = d.options.slice(0, 20).map(function (o, i) {
        if (!o || typeof o !== 'object') return null;
        var label = typeof o.label === 'string' ? o.label : String(o.id || ('Вариант ' + (i + 1)));
        return { id: String(o.id == null ? i : o.id).slice(0, 60), label: label.slice(0, 300), hint: typeof o.hint === 'string' ? o.hint.slice(0, 300) : '' };
      }).filter(Boolean);
      if (!opts.length) opts = null;
    }
    var meta = [];
    if (src) meta.push('от: ' + src);
    if (name) meta.push(name);
    if (scheduled) meta.push('⏳ ждёт до ' + fmtWhen(d.scheduledAt));
    else if (ts) meta.push('ждёт ' + fmtAge(ts));
    var item = {
      id: doc.id,
      kind: kind || k.id,
      kindLabel: k.single,
      icon: k.icon,
      age: fmtAge(ts),
      product: doc.product || '',
      from: src || '—',
      title: String(d.title || doc.id),
      text: String(d.body || d.text || ''),
      meta: meta,
      scheduled: scheduled,
      confirm: k.confirm,
      comment: true
    };
    if (opts) item.options = opts;
    if (g) item.grilling = g.questions.map(function (q) { return { id: q.id, q: q.title, hint: q.hint, opts: q.options }; });
    var cmd = typeof d.cmd === 'string' && d.cmd.trim() ? d.cmd : mergeCmd(d);
    if (cmd) item.command = cmd;
    var protos = prototypesOf(d);
    if (protos.length) item.prototypes = protos;
    if (typeof d.expect === 'string' && d.expect.trim()) item.field = 'Ответ: ' + d.expect.trim().slice(0, 200);
    return item;
  }

  /* ── загрузка снимков и опрос ────────────────────────────────────── */
  var errShown = false, hashDone = false;
  function setOffline(on) {
    live = !on;
    if (on === errShown) return;
    errShown = on;
    $('err').hidden = !on;
  }
  function load() {
    if (loading) { again = true; return; }
    loading = true;
    Promise.all([
      api('/api/oq/v1/db/items?open=1'),
      api('/api/oq/v1/products')
    ]).then(function (r) {
      var docs = (r[0] && r[0].docs) || [];
      var prods = (r[1] && Array.isArray(r[1].products) ? r[1].products : []);
      PRODUCTS = prods.map(function (p) { return { id: p.slug, name: p.name || p.slug }; });
      ITEMS = docs.map(mapItem);
      var ids = PRODUCTS.map(function (p) { return p.id; });
      if (!Array.isArray(state.products) || !state.products.length) state.products = ids.slice();
      state.products = state.products.filter(function (id) { return ids.indexOf(id) !== -1; });
      if (!state.products.length && ids.length) state.products = ids.slice();
      if (!hashDone) { hashDone = true; applyHash(); }
      setOffline(false);
      renderAll();
    }).catch(function () {
      setOffline(true);
      if (!ITEMS.length) renderAll();
    }).then(function () {
      loading = false;
      if (again) { again = false; load(); }
    });
  }
  function applyHash() {
    var m = /[#&]item=([^&]+)/.exec(location.hash || '');
    if (!m) return;
    var id = decodeURIComponent(m[1]);
    var it = ITEMS.filter(function (x) { return x.id === id; })[0];
    if (!it) return;
    if (state.products.indexOf(it.product) === -1) { state.products.push(it.product); save(); }
    currentId = id;
  }

  /* ── рендер ──────────────────────────────────────────────────────── */
  function isDeleted(it) {
    var c = CHECKS[it.id];
    return !!(c && c.agentStatus === 'done' && c.done);
  }
  function matches(it) {
    if (state.products.indexOf(it.product) === -1) return false;
    if (!state.showWaiting && it.scheduled) return false;
    if (state.filter !== 'all' && it.kind !== state.filter) return false;
    if (state.query && (it.title + ' ' + it.text + ' ' + it.from).toLowerCase().indexOf(state.query) === -1) return false;
    return true;
  }
  function visible() { return ITEMS.filter(matches); }
  function openAll() {
    return ITEMS.filter(function (it) {
      return state.products.indexOf(it.product) !== -1 && (state.showWaiting || !it.scheduled);
    });
  }

  function renderCounters() {
    var open = openAll();
    var counts = {};
    open.forEach(function (it) { counts[it.kind] = (counts[it.kind] || 0) + 1; });
    var kindList = KINDS;
    $('counters').innerHTML =
      '<button class="ct all" type="button" data-k="all" aria-pressed="' + (state.filter === 'all') + '"><span>Все · ' + open.length + '</span></button>' +
      kindList.map(function (k) {
        return '<button class="ct ' + k.id + '" type="button" data-k="' + k.id + '" aria-pressed="' + (state.filter === k.id) + '"><b>' + (counts[k.id] || 0) + '</b><span>' + k.label + '</span></button>';
      }).join('');
    $('counters').querySelectorAll('.ct').forEach(function (b) {
      b.addEventListener('click', function () {
        state.filter = b.dataset.k;
        if (state.page === 'inbox' && state.filter !== 'inbox') state.page = 'queue';
        save(); renderAll();
      });
    });
  }

  function renderPickers() {
    $('prod-cnt').textContent = String(state.products.length);
    $('pop-products').innerHTML = '<h4>Показать продукты</h4>' + PRODUCTS.map(function (p) {
      var n = ITEMS.filter(function (it) { return it.product === p.id; }).length;
      return '<label><input type="checkbox" data-p="' + esc(p.id) + '"' + (state.products.indexOf(p.id) !== -1 ? ' checked' : '') + '><span>' + esc(p.name) + '</span><small>' + n + '</small></label>';
    }).join('') || '<div class="empty">Продуктов нет</div>';
    $('pop-products').querySelectorAll('input').forEach(function (cb) {
      cb.addEventListener('change', function () {
        var id = cb.dataset.p;
        var i = state.products.indexOf(id);
        if (cb.checked && i === -1) state.products.push(id);
        if (!cb.checked && i !== -1) state.products.splice(i, 1);
        if (!state.products.length) { state.products = [id]; cb.checked = true; }
        save(); renderAll();
      });
    });
  }

  function colsSpec() {
    if (state.view === 'feed') return [{ type: 'feed', size: 'minmax(0,1fr)' }];
    if (state.layout === 'single') return [{ type: 'single', size: 'minmax(0,1fr)' }];
    if (state.layout === 'list-right') return [{ type: 'detail', size: 'minmax(0,1fr)' }, { type: 'list', size: '380px' }];
    return [{ type: 'list', size: '380px' }, { type: 'detail', size: 'minmax(0,1fr)' }];
  }

  function bodyHtml(it, selOpt, gAns) {
    var html = '';
    if (it.grilling) {
      html += it.grilling.map(function (g, gi) {
        var picked = gAns && gAns[g.id];
        return '<div class="grill" data-g="' + esc(g.id) + '" style="margin-bottom:14px"><div style="font-size:12.5px;color:var(--muted);margin-bottom:6px">' + esc(g.q) + '</div><div class="opts">' +
          g.opts.map(function (o, oi) {
            return '<button type="button" class="opt" data-g="' + esc(g.id) + '" data-o="' + esc(o.id) + '" aria-pressed="' + (picked === o.id) + '"><span class="k">' + (oi + 1) + '</span><span><b>' + esc(o.label) + '</b>' + (o.hint ? '<small>' + esc(o.hint) + '</small>' : '') + '</span></button>';
          }).join('') + '</div></div>';
      }).join('');
    } else if (it.options) {
      html += '<div class="opts">' + it.options.map(function (o, i) {
        return '<button type="button" class="opt" data-opt="' + esc(o.id) + '" aria-pressed="' + (selOpt === o.id) + '"><span class="k">' + (i + 1) + '</span><span><b>' + esc(o.label) + '</b>' + (o.hint ? '<small>' + esc(o.hint) + '</small>' : '') + '</span></button>';
      }).join('') + '</div>';
    }
    if (it.command) html += '<div class="codewrap"><pre>' + esc(it.command) + '</pre><button class="copy" type="button">Копировать</button></div>';
    if (it.prototypes) html += '<div class="links">' + it.prototypes.map(function (p) {
      return '<a class="btn ghost" href="' + esc(p.href) + '" target="_blank" rel="noopener noreferrer">🔗 ' + esc(p.text) + '</a>';
    }).join('') + '</div>';
    if (it.comment || it.field) html += '<textarea class="field" data-note rows="2" placeholder="' + esc(it.field || 'Комментарий: необязательно') + '"></textarea>';
    var pickOne = !!(it.options || it.grilling);
    var ready = !pickOne || (it.grilling ? it.grilling.every(function (q) { return gAns && gAns[q.id]; }) : !!selOpt);
    html += '<div class="actions"><button class="btn primary" data-confirm type="button" ' + (ready ? '' : 'disabled') + '>' + esc(it.confirm) + '</button>' +
      '<button class="btn ghost" data-later type="button">Позже</button>' +
      '<span class="hints">' + (pickOne ? '<kbd>1</kbd>–<kbd>3</kbd> выбрать · ' : '') + '<kbd>↵</kbd> подтвердить</span></div>';
    return html;
  }

  function detailHtml(vis) {
    var it = vis.filter(function (x) { return x.id === currentId; })[0];
    if (!it) return '<div class="empty">Пунктов нет — всё разобрано.</div>';
    var meta = (it.meta || []).map(function (m) {
      var cls = /✓/.test(m) ? ' ok' : /ждёт/.test(m) ? ' wait' : '';
      return '<span class="chip' + cls + '">' + esc(m) + '</span>';
    }).join('');
    return '<div class="dwrap" data-id="' + esc(it.id) + '"><div class="dk"><span class="badge ' + esc(it.kind) + '">' + esc(it.kindLabel) + '</span>' + meta + '</div>' +
      '<h2>' + esc(it.title) + '</h2>' +
      '<p class="txt">' + esc(it.text) + '</p>' +
      bodyHtml(it, sel[it.id], gsel[it.id]) + '</div>';
  }
  function rowHtml(it) {
    return '<button class="row k-' + esc(it.kind) + '" type="button" data-id="' + esc(it.id) + '" aria-current="' + (it.id === currentId) + '">' +
      '<span class="ic" aria-hidden="true">' + esc(it.icon) + '</span>' +
      '<span class="tx"><span class="ttl">' + esc(it.title) + '</span><span class="sub">' + esc(it.kindLabel) + ' · от: ' + esc(it.from) + (it.scheduled ? ' · ⏳ ждёт' : '') + '</span></span>' +
      '<span class="age">' + esc(it.age) + '</span></button>';
  }
  function listHtml(vis) {
    if (!vis.length) return '<div class="empty">По этому фильтру ничего нет.</div>';
    if (state.order === 'sections') {
      return KINDS.map(function (k) {
        var items = vis.filter(function (it) { return it.kind === k.id; });
        if (!items.length) return '';
        return '<div class="sec-h">' + k.label + ' <span class="n">' + items.length + '</span></div>' + items.map(rowHtml).join('');
      }).join('');
    }
    return '<div class="sec-h">по порядку выполнения <span class="n">' + vis.length + '</span></div>' + vis.map(rowHtml).join('');
  }
  function feedHtml(vis) {
    if (!vis.length) return '<div class="empty">По этому фильтру ничего нет.</div>';
    return vis.map(function (it) {
      var meta = (it.meta || []).map(function (m) {
        var cls = /✓/.test(m) ? ' ok' : /ждёт/.test(m) ? ' wait' : '';
        return '<span class="chip' + cls + '">' + esc(m) + '</span>';
      }).join('');
      return '<article class="feed-item" data-id="' + esc(it.id) + '">' +
        '<div class="fk"><span class="badge ' + esc(it.kind) + '">' + esc(it.kindLabel) + '</span>' + meta + '<span style="margin-left:auto">' + esc(it.age) + '</span></div>' +
        '<h3>' + esc(it.title) + '</h3><p>' + esc(it.text) + '</p>' + bodyHtml(it, sel[it.id], gsel[it.id]) + '</article>';
    }).join('');
  }
  function singleHtml(vis) {
    if (currentId && vis.some(function (it) { return it.id === currentId; })) {
      return '<button class="back-btn" type="button" data-back>← К списку</button>' + detailHtml(vis);
    }
    return listHtml(vis);
  }

  var wsEl = $('workspace');
  function renderWorkspace() {
    if (!live && !ITEMS.length) {
      wsEl.style.gridTemplateColumns = 'minmax(0,1fr)';
      wsEl.innerHTML = '<div class="col detail" style="grid-column:1/-1"><div class="in"><div class="loading">Загружаю очередь…</div></div></div>';
      return;
    }
    var cols = colsSpec();
    wsEl.style.gridTemplateColumns = cols.map(function (c) { return c.size; }).join(' ');
    var vis = visible();
    if (currentId && !vis.some(function (it) { return it.id === currentId; })) currentId = null;
    var single = state.view === 'split' && state.layout === 'single';
    if (!currentId && vis.length && !single) currentId = vis[0].id;
    wsEl.innerHTML = cols.map(function (c) {
      if (c.type === 'list') return '<section class="col list" aria-label="Список пунктов">' + listHtml(vis) + '</section>';
      if (c.type === 'detail') return '<section class="col detail" aria-label="Выбранный пункт"><div class="in">' + detailHtml(vis) + '</div></section>';
      if (c.type === 'feed') return '<section class="col feed" aria-label="Очередь одной лентой"><div class="in">' + feedHtml(vis) + '</div></section>';
      return '<section class="col detail" aria-label="Список пунктов"><div class="in">' + singleHtml(vis) + '</div></section>';
    }).join('');
    bindWorkspace();
  }

  function setChoice(it, optId) {
    sel[it.id] = optId;
    renderWorkspace();
  }
  function toggleGrill(it, qid, optId) {
    gsel[it.id] = gsel[it.id] || {};
    gsel[it.id][qid] = optId;
    renderWorkspace();
  }
  function nextAfter(it) {
    var vis = visible();
    var i = vis.findIndex(function (x) { return x.id === it.id; });
    if (vis.length > 1) currentId = vis[(i + 1) % vis.length].id;
    renderWorkspace();
  }
  function saveAnswer(btn, it) {
    var host = btn.closest('[data-id]');
    var noteEl = host ? host.querySelector('[data-note]') : null;
    var note = noteEl ? noteEl.value.trim() : '';
    var kind = it.kind;
    var data = { note: note, at: new Date().toISOString() };
    if (it.grilling) {
      var g = (it.grilling || []).every(function (q) { return gsel[it.id] && gsel[it.id][q.id]; });
      if (!g) { toast('Ответьте на все вопросы', { kind: 'warn' }); return; }
      var answers = {};
      (it.grilling || []).forEach(function (q) { answers[q.id] = { option: gsel[it.id][q.id] }; });
      data.answers = answers;
      data.choice = 'grilled';
      data.done = true;
    } else if (it.options) {
      var pick = sel[it.id];
      if (!pick) { toast('Выберите вариант', { kind: 'warn' }); return; }
      data.choice = pick;
      data.done = true;
    } else {
      data.done = true;
    }
    var base = (CHECKS[it.id] && typeof CHECKS[it.id].at === 'string') ? CHECKS[it.id].at : '';
    var body = { data: data };
    if (base) body.ifAnswerAt = base;
    btn.disabled = true;
    api('/api/oq/v1/db/checks/' + encodeURIComponent(it.id), {
      method: 'PATCH', headers: { 'X-Ops-Csrf': '1' }, body: JSON.stringify(body)
    }).then(function () {
      delete sel[it.id]; delete gsel[it.id];
      toast(it.kindLabel + ' · отмечено', { kind: 'success', desc: it.title });
      nextAfter(it);
      load();
    }).catch(function (e) {
      btn.disabled = false;
      if (e && e.status === 409) {
        toast('Ответ уже изменён в другом окне', { kind: 'warn', desc: 'Загружаю свежий снимок.' });
        load();
      } else {
        toast('Не сохранилось — попробуйте ещё раз', { kind: 'error' });
      }
    });
  }
  function bindWorkspace() {
    wsEl.querySelectorAll('.row').forEach(function (b) {
      b.addEventListener('click', function () {
        currentId = b.dataset.id;
        renderWorkspace();
        if (window.innerWidth <= 860 && state.view === 'split') {
          var d = wsEl.querySelector('.col.detail');
          if (d) d.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    });
    var back = wsEl.querySelector('[data-back]');
    if (back) back.addEventListener('click', function () { currentId = null; renderWorkspace(); });
    wsEl.querySelectorAll('.opt').forEach(function (b) {
      b.addEventListener('click', function () {
        var host = b.closest('[data-id]');
        var it = ITEMS.filter(function (x) { return x.id === host.dataset.id; })[0];
        if (!it) return;
        if (b.dataset.g !== undefined) toggleGrill(it, b.dataset.g, b.dataset.o);
        else setChoice(it, b.dataset.opt);
      });
    });
    wsEl.querySelectorAll('.copy').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var t = btn.closest('.codewrap').querySelector('pre').textContent;
        (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () {
          toast('Команда скопирована', { kind: 'success', duration: 2200 });
        }, function () { toast('Скопируйте командой ⌘C', { kind: 'warn' }); });
      });
    });
    wsEl.querySelectorAll('[data-confirm]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var host = btn.closest('[data-id]');
        var it = ITEMS.filter(function (x) { return x.id === host.dataset.id; })[0];
        if (it) saveAnswer(btn, it);
      });
    });
    wsEl.querySelectorAll('[data-later]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var host = btn.closest('[data-id]');
        var it = ITEMS.filter(function (x) { return x.id === host.dataset.id; })[0];
        if (it) nextAfter(it);
        toast('Оставили на потом', { kind: 'info', desc: 'Пункт вернётся в очередь.' });
      });
    });
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    $('theme-name').textContent = state.theme === 'dark' ? 'тёмная' : state.theme === 'light' ? 'светлая' : 'авто';
  }
  function renderNav() {
    document.querySelectorAll('#nav [data-nav]').forEach(function (b) {
      if (b.dataset.nav === (state.page === 'inbox' ? 'inbox' : 'queue')) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    $('nav-inbox-cnt').textContent = String(ITEMS.filter(function (it) { return it.kind === 'inbox' && !it.scheduled; }).length);
  }
  function renderSel() {
    document.querySelectorAll('#seg-view button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(state.view === b.dataset.v));
    });
    document.querySelectorAll('#seg-layout button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(state.layout === b.dataset.v));
    });
    $('order-name').textContent = state.order === 'sections' ? 'по разделам' : 'по порядку';
    $('waiting-name').textContent = state.showWaiting ? 'показаны' : 'скрыты';
    document.body.classList.toggle('compact', state.density === 'compact');
    var filterInbox = state.page === 'inbox';
    $('page-title').textContent = PAGE_TITLES[filterInbox ? 'inbox' : 'queue'] || 'Очередь задач';
  }
  function renderAll() {
    applyTheme();
    renderNav();
    renderPickers();
    renderCounters();
    renderSel();
    renderWorkspace();
  }

  /* ── события интерфейса ──────────────────────────────────────────── */
  $('rail').addEventListener('click', function (e) {
    var nav = e.target.closest('[data-nav]');
    if (nav) {
      if (nav.dataset.nav === 'inbox') { state.page = 'inbox'; state.filter = 'inbox'; }
      else { state.page = 'queue'; state.filter = 'all'; }
      save(); renderAll();
      return;
    }
    var act = e.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'theme') {
      state.theme = state.theme === 'auto' ? 'light' : state.theme === 'light' ? 'dark' : 'auto';
      save(); applyTheme();
    } else if (act.dataset.act === 'order') {
      state.order = state.order === 'sections' ? 'order' : 'sections';
      save(); renderAll();
    } else if (act.dataset.act === 'waiting') {
      state.showWaiting = !state.showWaiting;
      save(); renderAll();
    }
  });
  document.querySelectorAll('#seg-view button').forEach(function (b) {
    b.addEventListener('click', function () { state.view = b.dataset.v; save(); renderAll(); });
  });
  document.querySelectorAll('#seg-layout button').forEach(function (b) {
    b.addEventListener('click', function () { state.layout = b.dataset.v; state.view = 'split'; save(); renderAll(); });
  });
  $('q').addEventListener('input', function () {
    state.query = $('q').value.trim().toLowerCase();
    renderCounters(); renderWorkspace();
  });
  $('hamb').addEventListener('click', function () {
    $('rail').classList.toggle('open');
  });
  $('refresh').addEventListener('click', function () { load(); });
  $('err-retry').addEventListener('click', function () { load(); });
  $('pick-products').querySelector('.pill').addEventListener('click', function (e) {
    e.stopPropagation();
    document.querySelectorAll('.picker.open').forEach(function (p) { if (p.id !== 'pick-products') p.classList.remove('open'); });
    $('pick-products').classList.toggle('open');
  });
  document.addEventListener('click', function (e) {
    if (!e.target.closest('.picker')) document.querySelectorAll('.picker.open').forEach(function (p) { p.classList.remove('open'); });
  });
  document.addEventListener('keydown', function (e) {
    var tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Escape') {
      document.querySelectorAll('.picker.open').forEach(function (p) { p.classList.remove('open'); });
      return;
    }
    if (e.key === 'Enter') {
      var btn = wsEl.querySelector('[data-confirm]');
      if (btn && !btn.disabled) { e.preventDefault(); btn.click(); }
      return;
    }
    if (e.key >= '1' && e.key <= '9') {
      var host = wsEl.querySelector('.dwrap[data-id], .feed-item[data-id]');
      if (!host) return;
      var btns = host.querySelectorAll('.opt');
      var target = null;
      if (host.querySelector('.grill')) {
        var gs = host.querySelectorAll('.grill');
        for (var i = 0; i < gs.length; i++) {
          if (!gs[i].querySelector('.opt[aria-pressed="true"]')) { target = gs[i].querySelectorAll('.opt')[+e.key - 1]; break; }
        }
      } else {
        target = btns[+e.key - 1];
      }
      if (target) { e.preventDefault(); target.click(); }
    }
  });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });

  applyTheme();
  renderAll();
  load();
  setInterval(function () { if (!document.hidden) load(); }, 8000);
  var hashTimer = 0;
  window.addEventListener('hashchange', function () {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(function () { applyHash(); renderWorkspace(); }, 30);
  });
})();
