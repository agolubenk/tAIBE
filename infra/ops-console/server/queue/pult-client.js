
(function(){
  var PRODUCTS = [];
  var ITEMS = [];
  var KINDS = [
    { id:'decision', label:'решения' },
    { id:'merge', label:'мёржи' },
    { id:'server', label:'на сервере' },
    { id:'check', label:'проверить' },
    { id:'inbox', label:'входящие' }
  ];

  var DEF = {
    view:'split', layout:'list-left', reports:'off',
    order:'sections', theme:'auto', density:'comfortable',
    page:'queue', inboxFilter:'all', metricsPeriod:'14', metricsRange:{ preset:'14', from:'', to:'' },
    prioMode:'auto', defaultProduct:'hr', sound:false,
    filter:'all', query:'', showWaiting:false, showDone:false, reportKind:'kpi',
    products:[], roles:['all']
  };
  var state = load();
  var PAGE_KEYS = ['queue','inbox','dashboard','metrics','work','priorities','roadmap','epochs','settings'];
  try { var h = (location.hash || '').replace('#',''); if (PAGE_KEYS.indexOf(h) !== -1) state.page = h; } catch(e){}
  var chosen = null;
  var currentId = (function () { try { return localStorage.getItem('pult-current-id') || null; } catch (e) { return null; } })();

  var wsEl = document.getElementById('workspace');
  var toastsEl = document.getElementById('toasts');
  var NOTIFS = [];

  function load(){
    var s = {}; try { s = JSON.parse(localStorage.getItem('pult-live') || '{}') || {}; } catch(e){}
    var out = Object.assign({}, DEF, s);
    out.done = s.done || {};
    out.products = Array.isArray(s.products) ? s.products : [];
    out.roles = out.roles || DEF.roles.slice();
    out.inboxStatus = s.inboxStatus || {};
    out.prio = s.prio || {};
    out.prioOrder = s.prioOrder || [];
    out.metricsRange = s.metricsRange && typeof s.metricsRange === 'object' ? s.metricsRange : { preset: out.metricsPeriod || '14', from: '', to: '' };
    return out;
  }
  function save(){ try { localStorage.setItem('pult-live', JSON.stringify(state)); } catch(e){} }
  function esc(s){ return String(s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
  var TOAST_ICONS = { success:'✓', info:'i', warn:'!', error:'✕' };
  function toast(text, opts){
    opts = opts || {};
    var kind = opts.kind || 'info';
    var el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    el.innerHTML = '<span class="tico" aria-hidden="true">' + (TOAST_ICONS[kind] || 'i') + '</span>' +
      '<span class="tx"><span class="tt">' + esc(text) + '</span>' + (opts.desc ? '<span class="td">' + esc(opts.desc) + '</span>' : '') + '</span>' +
      (opts.action ? '<button class="tact" type="button">' + esc(opts.action.label) + '</button>' : '') +
      '<button class="tclose" type="button" aria-label="Закрыть">✕</button>' +
      '<i class="tprog"></i>';
    toastsEl.appendChild(el);
    var stack = toastsEl.querySelectorAll('.toast');
    if (stack.length > 4){ stack[0].remove(); }
    var duration = opts.duration || (kind === 'error' ? 6000 : kind === 'info' ? 3200 : 4000);
    el.style.setProperty('--dur', duration + 'ms');
    var timer = null, left = duration, startedAt = 0;
    function close(){ clearTimeout(timer); timer = null; el.classList.add('out'); setTimeout(function(){ el.remove(); }, 170); }
    function start(){ startedAt = Date.now(); clearTimeout(timer); timer = setTimeout(close, left); el.classList.remove('paused'); }
    function pause(){ if (!timer) return; clearTimeout(timer); timer = null; left -= Date.now() - startedAt; el.classList.add('paused'); }
    el.addEventListener('mouseenter', pause); el.addEventListener('mouseleave', start);
    el.addEventListener('focusin', pause); el.addEventListener('focusout', start);
    el.querySelector('.tclose').addEventListener('click', close);
    var act = el.querySelector('.tact');
    if (act) act.addEventListener('click', function(){ close(); if (opts.action.fn) opts.action.fn(); });
    start();
    return { close: close };
  }
  function notify(n){ NOTIFS.unshift({ id:'n' + Date.now(), kind:n.kind || 'info', title:n.title, desc:n.desc || '', unread:true }); if (NOTIFS.length > 12) NOTIFS.pop(); renderNotifs(); }
  function renderNotifs(){
    var unread = NOTIFS.filter(function(n){ return n.unread; }).length;
    var cnt = document.getElementById('bell-cnt');
    cnt.textContent = unread;
    cnt.style.display = unread ? '' : 'none';
    document.getElementById('pop-notifs').innerHTML =
      '<div class="nh"><h4>Уведомления</h4>' + (unread ? '<button type="button" id="notifs-read">Прочитать все</button>' : '') + '</div>' +
      (NOTIFS.length ? NOTIFS.map(function(n){
        return '<div class="nitem' + (n.unread ? '' : ' read') + '"><span class="nd" aria-hidden="true"></span><span><span class="nt">' + esc(n.title) + '</span><span class="ns">' + esc(n.desc) + '</span></span></div>';
      }).join('') : '<div class="nempty">Пока нет уведомлений</div>');
    var read = document.getElementById('notifs-read');
    if (read) read.addEventListener('click', function(){ NOTIFS.forEach(function(n){ n.unread = false; }); renderNotifs(); });
  }
  function applyTheme(){
    if (state.theme === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', state.theme);
    document.getElementById('theme-name').textContent = state.theme === 'auto' ? 'авто' : state.theme === 'dark' ? 'тёмная' : 'светлая';
  }
  var SEEN_KEY = 'pult-item-seen';
  var itemSeen = (function () { try { var o = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } })();
  function saveSeen(){ try { localStorage.setItem(SEEN_KEY, JSON.stringify(itemSeen)); } catch(e){} }
  function markSeen(it){ if (!it.updated) return; itemSeen[it.id] = { v: it.version || 0, at: it.updatedAt || 0 }; saveSeen(); delete it.updated; }
  var ST_LABEL = { taken: 'взял', doing: 'в работе', done: 'сделано', blocked: 'ждёт', planned: 'в плане' };
  var MELT = {}, HELD = {}, meltTimer = null;
  function stopMelt(id){ if (!MELT[id]) return; delete MELT[id]; HELD[id] = true; }
  function meltLeftOf(id){ var t0 = MELT[id]; if (!t0) return ''; var sec = Math.ceil((10000 - (Date.now() - t0)) / 1000); return sec > 0 ? 'исчезнет через ' + sec + ' с' : ''; }
  function tickMelt(){
    var ids = Object.keys(MELT); if (!ids.length) { if (meltTimer) { clearInterval(meltTimer); meltTimer = null; } return; }
    var expired = false;
    ids.forEach(function (id) { if (Date.now() - MELT[id] >= 10000) { delete MELT[id]; expired = true; } });
    if (expired) { loadLive(); return; }
    document.querySelectorAll('.melt-left').forEach(function (el) { el.textContent = meltLeftOf(el.dataset.meltLeft); });
  }
  function startMelt(){ if (!meltTimer) meltTimer = setInterval(tickMelt, 500); }
  function done(it){ return !!(state.done[it.id] && state.done[it.id].done); }
  function matches(it){
    if (it.state === 'done' && !state.showDone && !MELT[it.id] && !(HELD[it.id] && it.id === currentId)) return false;
    if (it.state !== 'done' && done(it)) return false;
    if (state.products.indexOf(it.product) === -1) return false;
    if (!state.showWaiting && it.scheduled && it.state !== 'done') return false;
    if (state.filter !== 'all' && it.kind !== state.filter) return false;
    if (state.query && (it.title + ' ' + it.text).toLowerCase().indexOf(state.query) === -1) return false;
    return true;
  }
  function visible(){ return ITEMS.filter(matches); }
  function openAll(){ return ITEMS.filter(function(it){ return it.state !== 'done' && !done(it) && state.products.indexOf(it.product) !== -1 && (state.showWaiting || !it.scheduled); }); }

  /* ── верх: счётчики ─────────────────────────────────────────────── */
  function renderCounters(){
    var open = openAll();
    var counts = {};
    open.forEach(function(it){ counts[it.kind] = (counts[it.kind] || 0) + 1; });
    document.getElementById('counters').innerHTML =
      '<button class="ct all" type="button" data-k="all" aria-pressed="' + (state.filter === 'all') + '"><span>Все · ' + open.length + '</span></button>' +
      KINDS.map(function(k){
        return '<button class="ct ' + k.id + '" type="button" data-k="' + k.id + '" aria-pressed="' + (state.filter === k.id) + '"><b>' + (counts[k.id] || 0) + '</b><span>' + k.label + '</span></button>';
      }).join('') +
      '<button class="work-btn" id="show-done-btn" type="button" aria-pressed="' + (state.showDone) + '">' + (state.showDone ? 'Скрыть выполненные' : 'Показать выполненные') + '</button>' +
      '<button class="work-btn" id="work-btn" type="button" aria-pressed="' + (state.reports !== 'off') + '"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 20h16M7 16v-5M12 16V6M17 16v-8"/></svg>Ход работ</button>' +
      '<button class="work-btn" id="sverka-btn" type="button" title="Сверить PR пунктов с GitHub: влито или ещё нет">Сверка</button>';
    document.querySelectorAll('#counters .ct').forEach(function(b){
      b.addEventListener('click', function(){ state.filter = b.dataset.k; save(); renderAll(); });
    });
    document.getElementById('show-done-btn').addEventListener('click', function(){
      state.showDone = !state.showDone; save(); renderAll();
    });
    document.getElementById('sverka-btn').addEventListener('click', function(){ sverkaRun(); });
    document.getElementById('work-btn').addEventListener('click', function(){
      state.reports = state.reports === 'off' ? 'right' : 'off'; save(); renderAll();
    });
  }

  /* ── верх: продукты и роли ──────────────────────────────────────── */
  /* ── роли: доли по продуктам, локально и облако ─────────────────── */
  var ROLE_UI = { slugs: [], names: {}, split: {}, cloud: 0, total: 12, least: 2, dirty: false, saving: false };
  function roleNum(v, fallback) { return typeof v === 'number' && isFinite(v) ? v : fallback; }
  function roleTeam() { return LIVE && LIVE.team && typeof LIVE.team === 'object' ? LIVE.team : null; }
  function roleSlugs() {
    var out = [];
    PRODUCTS.forEach(function (p) { if (p.id && out.indexOf(p.id) === -1) out.push(p.id); });
    var t = roleTeam() || {};
    var pairs = Array.isArray(t.split) && t.split.length ? t.split : Array.isArray(t.max) ? t.max : [];
    pairs.forEach(function (pr) {
      var id = Array.isArray(pr) ? pr[0] : '';
      if (typeof id === 'string' && id && out.indexOf(id) === -1) out.push(id);
    });
    return out;
  }
  function roleNames(slugs) {
    var names = {};
    slugs.forEach(function (s) {
      var p = PRODUCTS.filter(function (x) { return x.id === s; })[0];
      names[s] = p ? p.name : s;
    });
    return names;
  }
  function roleTotal(slugs) {
    var t = roleTeam();
    var total = t ? roleNum(t.total, 12) : 12;
    return total > 0 ? Math.round(total) : 12;
  }
  function roleLeast(total, n) {
    if (n <= 0) return 0;
    return Math.min(2, Math.floor(total / n));
  }
  function roleEven(slugs, total) {
    var out = {}, n = slugs.length || 1;
    var base = Math.floor(total / n), rest = total % n;
    slugs.forEach(function (s, i) { out[s] = base + (i < rest ? 1 : 0); });
    return out;
  }
  function roleParse(choice, slugs, total, least) {
    if (typeof choice !== 'string' || !/^\d{1,2}(-\d{1,2})+$/.test(choice)) return null;
    var nums = choice.split('-').map(Number);
    if (nums.length !== slugs.length || nums.reduce(function (a, b) { return a + b; }, 0) !== total) return null;
    if (nums.some(function (n) { return n < least; })) return null;
    var out = {};
    slugs.forEach(function (s, i) { out[s] = nums[i]; });
    return out;
  }
  function roleFromPairs(pairs, slugs, total, least) {
    if (!Array.isArray(pairs) || !pairs.length) return null;
    var bySlug = {};
    pairs.forEach(function (pr) {
      if (Array.isArray(pr) && typeof pr[0] === 'string' && typeof pr[1] === 'number') bySlug[pr[0]] = pr[1];
    });
    if (slugs.some(function (s) { return typeof bySlug[s] !== 'number'; })) return null;
    var nums = slugs.map(function (s) { return bySlug[s]; });
    if (nums.reduce(function (a, b) { return a + b; }, 0) !== total || nums.some(function (n) { return n < least; })) return null;
    var out = {};
    slugs.forEach(function (s, i) { out[s] = nums[i]; });
    return out;
  }
  function roleSavedSplit(slugs, total, least) {
    var t = roleTeam() || {};
    var ch = (LIVE && LIVE.checks && LIVE.checks['d-team-split']) || {};
    var fromTeam = roleFromPairs(t.split, slugs, total, least);
    if (ch.choice === 'pause') return fromTeam || roleEven(slugs, total);
    var note = typeof ch.note === 'string' ? ch.note : '';
    var m = /\b(\d{1,2}(?:-\d{1,2})+)\b/.exec(note);
    return (m && roleParse(m[1], slugs, total, least)) || roleParse(ch.choice, slugs, total, least) || fromTeam || roleEven(slugs, total);
  }
  function roleAdjust(slugs, split, changed, val, total, least) {
    var out = {}, n = slugs.length;
    slugs.forEach(function (s) { out[s] = Math.max(least, Math.round(roleNum(split[s], least))); });
    if (n <= 1) { if (n) out[slugs[0]] = total; return out; }
    var hi = total - least * (n - 1);
    var asked = Number(val);
    val = Math.max(least, Math.min(hi, Math.round(isFinite(asked) ? asked : least)));
    out[changed] = val;
    var others = slugs.filter(function (s) { return s !== changed; });
    var extra = total - val - least * others.length;
    var weights = others.map(function (s) { return Math.max(0, roleNum(split[s], least) - least); });
    var wsum = weights.reduce(function (a, b) { return a + b; }, 0);
    if (!wsum) { weights = others.map(function () { return 1; }); wsum = others.length; }
    var left = extra;
    others.forEach(function (s, i) {
      var add = i === others.length - 1 ? left : Math.max(0, Math.min(left, Math.round(extra * weights[i] / wsum)));
      left -= add;
      out[s] = least + add;
    });
    return out;
  }
  function roleSplitStr(slugs, split) { return slugs.map(function (s) { return split[s]; }).join('-'); }
  function roleCloudMax() { return 8; }
  function roleCloud() {
    var n = LIVE && LIVE.cloud ? roleNum(LIVE.cloud.limit, 0) : 0;
    return Math.max(0, Math.min(roleCloudMax(), Math.round(n)));
  }
  function roleSync(force) {
    var slugs = roleSlugs(), total = roleTotal(slugs), least = roleLeast(total, slugs.length);
    if (!force && ROLE_UI.dirty && ROLE_UI.slugs.join(',') === slugs.join(',') && ROLE_UI.total === total) return;
    ROLE_UI.slugs = slugs;
    ROLE_UI.names = roleNames(slugs);
    ROLE_UI.total = total;
    ROLE_UI.least = least;
    ROLE_UI.split = roleSavedSplit(slugs, total, least);
    ROLE_UI.cloud = roleCloud();
    ROLE_UI.dirty = false;
  }
  function rolePaused() { return !!LIVE && ((LIVE.checks || {})['d-team-split'] || {}).choice === 'pause'; }
  function roleLocalHtml() {
    var t = roleTeam();
    if (!t || !t.at) return '<div class="role-local">Локально: Mac ещё не присылал состояние.</div>';
    var at = Date.parse(t.at), fresh = !isNaN(at) && (Date.now() - at) / 60000 <= 25;
    var live = t.live === null || t.live === undefined ? null : roleNum(t.live, null);
    var cap = t.cap === null || t.cap === undefined ? null : roleNum(t.cap, null);
    var extra = roleNum(t.extra, 0);
    var h = '<div class="role-local"><b>Локально:</b> ' + (live !== null && cap !== null ? 'открыто ' + live + ' из ' + cap + ' ролей' : 'сколько ролей открыто — неизвестно') +
      (live !== null && cap !== null && extra > 0 ? ', сверх доли ещё ' + extra : '') + '.</div>';
    if (typeof t.mem === 'number' && isFinite(t.mem)) h += '<div class="role-note">Свободно памяти: ' + Math.round(t.mem) + '%</div>';
    if (t.pause === 'mac') h += '<div class="role-warn">Пауза включена на Mac — новые роли не открываются.</div>';
    else if (t.pause === 'queue') h += '<div class="role-warn">Пауза включена в очереди — новые роли не открываются.</div>';
    if (typeof t.hold === 'string' && t.hold) h += '<div class="role-warn">' + esc(t.hold) + '.</div>';
    if (t.seen === false) h += '<div class="role-warn">Mac не видит пункт долей — выбор до него не дойдёт.</div>';
    if (!fresh) h += '<div class="role-warn">Mac не на связи с ' + esc(fmtWhen(t.at)) + ' — выбор применится, когда он включится.</div>';
    else h += '<div class="role-note">Отметка Mac: ' + esc(fmtWhen(t.at)) + '</div>';
    return h;
  }
  function rolePatch(data) {
    var cc = LIVE.checks['d-team-split'] || {};
    var payload = { data: data };
    if (typeof cc.at === 'string' && cc.at) payload.ifAnswerAt = cc.at;
    return apiFetch('/api/oq/v1/db/checks/' + encodeURIComponent('d-team-split'), { method: 'PATCH', body: payload });
  }
  function roleSetMsg(text) {
    var el = document.querySelector('#pop-roles [data-role-msg]');
    if (el) el.textContent = text || '';
  }
  function roleSave() {
    if (ROLE_UI.saving) return;
    var slugs = ROLE_UI.slugs, split = ROLE_UI.split, total = ROLE_UI.total, least = ROLE_UI.least;
    var sum = slugs.reduce(function (a, s) { return a + (split[s] || 0); }, 0);
    if (!slugs.length) return roleSetMsg('Нет продуктов для распределения.');
    if (sum !== total || slugs.some(function (s) { return (split[s] || 0) < least; })) {
      return roleSetMsg('Сумма долей должна быть ' + total + ', не меньше ' + least + ' на продукт.');
    }
    var choice = roleSplitStr(slugs, split);
    var limit = ROLE_UI.cloud;
    ROLE_UI.saving = true;
    roleSetMsg('Сохраняю…');
    rolePatch({ done: true, choice: choice, note: '', at: new Date().toISOString() }).then(function () {
      return apiFetch('/api/oq/v1/team/cloud', { method: 'PUT', body: { limit: limit } }).then(function () { return true; }, function () { return false; });
    }).then(function (cloudOk) {
      ROLE_UI.saving = false;
      ROLE_UI.dirty = false;
      state.roles = [choice];
      save();
      toast('Роли: ' + choice + ' · облако ' + limit + ' из ' + roleCloudMax() + (cloudOk ? '' : ' (облако не сохранилось)'), { kind: cloudOk ? 'success' : 'warn' });
      loadLive();
    }, function (err) {
      ROLE_UI.saving = false;
      if (err && err.status === 409) { toast('Ответ уже изменён в другом окне', { kind: 'warn' }); loadLive(); }
      else { roleSetMsg('Не сохранилось — попробуйте ещё раз.'); toast('Не сохранилось — попробуйте ещё раз', { kind: 'error' }); }
    });
  }
  function rolePauseToggle() {
    if (ROLE_UI.saving) return;
    if (rolePaused()) return roleSave();
    ROLE_UI.saving = true;
    roleSetMsg('Ставлю паузу…');
    rolePatch({ done: true, choice: 'pause', note: '', at: new Date().toISOString() }).then(function () {
      ROLE_UI.saving = false;
      ROLE_UI.dirty = false;
      state.roles = ['pause'];
      save();
      toast('Пауза включена — новые роли не открываются до выбора долей', { kind: 'success' });
      loadLive();
    }, function (err) {
      ROLE_UI.saving = false;
      if (err && err.status === 409) { toast('Ответ уже изменён в другом окне', { kind: 'warn' }); loadLive(); }
      else { roleSetMsg('Не сохранилось — попробуйте ещё раз.'); toast('Не сохранилось — попробуйте ещё раз', { kind: 'error' }); }
    });
  }
  function renderRoles() {
    var pop = document.getElementById('pop-roles');
    if (!pop) return;
    roleSync();
    var cnt = document.getElementById('role-cnt');
    if (cnt) cnt.textContent = rolePaused() ? 'пауза' : (ROLE_UI.slugs.length ? roleSplitStr(ROLE_UI.slugs, ROLE_UI.split) : '');
    if (ROLE_UI.dirty && pop.querySelector('[data-role-form]')) {
      var loc = pop.querySelector('[data-role-local]');
      if (loc) loc.innerHTML = roleLocalHtml();
      return;
    }
    var slugs = ROLE_UI.slugs, total = ROLE_UI.total, least = ROLE_UI.least, paused = rolePaused();
    var hi = Math.max(least, total - least * Math.max(0, slugs.length - 1));
    var rows = slugs.map(function (s) {
      var v = ROLE_UI.split[s], name = esc(ROLE_UI.names[s] || s);
      return '<label class="role-row"><span class="role-name">' + name + '</span>' +
        '<input type="range" data-role-range="' + esc(s) + '" min="' + least + '" max="' + hi + '" step="1" value="' + v + '" aria-label="Ролей у ' + name + '">' +
        '<input type="number" class="role-num" data-role-num="' + esc(s) + '" min="' + least + '" max="' + hi + '" step="1" value="' + v + '" aria-label="Ролей у ' + name + ' числом">' +
        '</label>';
    }).join('');
    var sum = slugs.reduce(function (a, s) { return a + ROLE_UI.split[s]; }, 0);
    pop.innerHTML = '<div data-role-form>' +
      '<h4>Роли по продуктам</h4>' +
      '<div class="role-sub">Всего ролей <b>' + total + '</b> — сумма долей продуктов</div>' +
      (rows || '<div class="role-note">Нет продуктов для распределения.</div>') +
      '<div class="role-sum">Итого: <b data-role-sum>' + sum + '</b> из ' + total + '</div>' +
      '<div data-role-local>' + roleLocalHtml() + '</div>' +
      '<h4>Облако</h4>' +
      '<label class="role-row"><span class="role-name">Облачные роли</span>' +
      '<input type="range" data-cloud-range min="0" max="' + roleCloudMax() + '" step="1" value="' + ROLE_UI.cloud + '" aria-label="Облачных ролей">' +
      '<input type="number" class="role-num" data-cloud-num min="0" max="' + roleCloudMax() + '" step="1" value="' + ROLE_UI.cloud + '" aria-label="Облачных ролей числом"></label>' +
      '<div class="role-note">Потолок — ' + roleCloudMax() + ' параллельных облачных сессий: <b data-cloud-sum>' + ROLE_UI.cloud + ' из ' + roleCloudMax() + '</b></div>' +
      '<div class="role-actions"><button class="btn primary" type="button" data-role-save>Сохранить доли</button>' +
      '<button class="btn" type="button" data-role-pause>' + (paused ? 'Снять паузу' : 'Пауза') + '</button></div>' +
      '<div class="role-msg" data-role-msg role="status"></div>' +
      '</div>';
    function paintRoleInputs() {
      slugs.forEach(function (s) {
        pop.querySelectorAll('[data-role-range="' + s + '"], [data-role-num="' + s + '"]').forEach(function (inp) { inp.value = ROLE_UI.split[s]; });
      });
      var sumEl = pop.querySelector('[data-role-sum]');
      if (sumEl) sumEl.textContent = slugs.reduce(function (a, s) { return a + ROLE_UI.split[s]; }, 0);
    }
    pop.querySelectorAll('[data-role-range], [data-role-num]').forEach(function (inp) {
      var slug = inp.getAttribute('data-role-range') || inp.getAttribute('data-role-num');
      var onInput = function () {
        ROLE_UI.split = roleAdjust(slugs, ROLE_UI.split, slug, inp.value, total, least);
        ROLE_UI.dirty = true;
        paintRoleInputs();
        roleSetMsg('');
      };
      inp.addEventListener('input', onInput);
      inp.addEventListener('change', onInput);
    });
    function paintCloud() {
      pop.querySelectorAll('[data-cloud-range], [data-cloud-num]').forEach(function (inp) { inp.value = ROLE_UI.cloud; });
      var el = pop.querySelector('[data-cloud-sum]');
      if (el) el.textContent = ROLE_UI.cloud + ' из ' + roleCloudMax();
    }
    pop.querySelectorAll('[data-cloud-range], [data-cloud-num]').forEach(function (inp) {
      var onInput = function () {
        ROLE_UI.cloud = Math.max(0, Math.min(roleCloudMax(), Math.round(Number(inp.value) || 0)));
        ROLE_UI.dirty = true;
        paintCloud();
        roleSetMsg('');
      };
      inp.addEventListener('input', onInput);
      inp.addEventListener('change', onInput);
    });
    var saveBtn = pop.querySelector('[data-role-save]');
    if (saveBtn) saveBtn.addEventListener('click', roleSave);
    var pauseBtn = pop.querySelector('[data-role-pause]');
    if (pauseBtn) pauseBtn.addEventListener('click', rolePauseToggle);
  }

  function renderPickers(){
    document.getElementById('prod-cnt').textContent = state.products.length;
    document.getElementById('pop-products').innerHTML = '<h4>Показать продукты</h4>' + PRODUCTS.map(function(p){
      var n = ITEMS.filter(function(it){ return it.state !== 'done' && !done(it) && it.product === p.id; }).length;
      return '<label><input type="checkbox" data-p="' + p.id + '"' + (state.products.indexOf(p.id) !== -1 ? ' checked' : '') + '><span>' + esc(p.name) + '</span><small>' + n + '</small></label>';
    }).join('');
    document.querySelectorAll('#pop-products input').forEach(function(cb){
      cb.addEventListener('change', function(){
        var id = cb.dataset.p;
        var i = state.products.indexOf(id);
        if (cb.checked && i === -1) state.products.push(id);
        if (!cb.checked && i !== -1) state.products.splice(i, 1);
        if (!state.products.length){ state.products = [id]; cb.checked = true; }
        save(); renderAll();
      });
    });

    renderRoles();

    ['pick-products','pick-roles','pick-notifs'].forEach(function(id){
      var el = document.getElementById(id);
      var pill = el.querySelector('.pill');
      if (pill.dataset.bound) return;
      pill.dataset.bound = '1';
      pill.addEventListener('click', function(e){
        e.stopPropagation();
        var wasOpen = el.classList.contains('open');
        document.querySelectorAll('.picker.open').forEach(function(p){ p.classList.remove('open'); });
        el.classList.toggle('open', !wasOpen);
      });
    });
  }
  document.addEventListener('click', function(e){
    if (!e.target.closest('.picker')) document.querySelectorAll('.picker.open').forEach(function(p){ p.classList.remove('open'); });
  });

  /* ── левый рельс ────────────────────────────────────────────────── */
  function renderRail(){
    var set = function(id, v){ document.querySelectorAll('#' + id + ' button').forEach(function(b){ b.setAttribute('aria-pressed', String(b.dataset.v === v)); }); };
    set('seg-view', state.view);
    set('seg-layout', state.layout);
    set('seg-reports', state.reports);
    document.getElementById('order-name').textContent = state.order === 'sections' ? 'по разделам' : 'одной очередью';
    document.getElementById('reports-name').textContent = state.reports === 'off' ? 'скрыт' : state.reports === 'left' ? 'слева' : 'справа';
    var waitN = ITEMS.filter(function(it){ return !done(it) && it.scheduled; }).length;
    document.getElementById('waiting-name').textContent = state.showWaiting ? 'показаны' : 'скрыты (' + waitN + ')';
    document.getElementById('row-cols').style.display = state.view === 'feed' ? 'none' : '';
  }

  /* ── рабочая область ────────────────────────────────────────────── */
  var PAGE_TITLES = { queue:'Очередь задач', inbox:'Входящие задачи и идеи', dashboard:'Дашборд', metrics:'Метрики и графики', work:'Ход работ', priorities:'Приоритеты', roadmap:'Роудмап и Гант', epochs:'Эпохи, фазы и версии', settings:'Настройки' };

  function renderAll(){
    document.body.classList.toggle('compact', state.density === 'compact');
    if (state.page !== 'queue') closeDrawerState();
    document.getElementById('page-title').textContent = PAGE_TITLES[state.page] || 'Очередь задач';
    var queuePage = state.page === 'queue';
    document.getElementById('counters').style.display = queuePage ? '' : 'none';
    wsEl.style.display = queuePage ? '' : 'none';
    var pageEl = document.getElementById('page');
    pageEl.hidden = queuePage;
    renderNav();
    renderRail();
    if (queuePage){
      renderCounters(); renderWorkspace(); pageEl.innerHTML = '';
    } else {
      resetCharts();
      pageEl.innerHTML = pageHtml();
      bindPage();
    }
  }

  function colsSpec(){
    var cols = [];
    if (state.view === 'feed'){
      cols.push({ type:'feed', size:'minmax(0,1fr)' });
    } else if (state.layout === 'single'){
      cols.push({ type:'single', size:'minmax(0,1fr)' });
    } else if (state.layout === 'list-left'){
      cols.push({ type:'list', size:'380px' }, { type:'detail', size:'minmax(0,1fr)' });
    } else {
      cols.push({ type:'detail', size:'minmax(0,1fr)' }, { type:'list', size:'380px' });
    }
    if (state.reports !== 'off'){
      var r = { type:'reports', size:'320px' };
      if (state.reports === 'left') cols.unshift(r); else cols.push(r);
    }
    return cols;
  }

  /* Live-обновление перерисовывает колонки целиком: без этого набранный текст в поле и фокус пропадали на каждом
     опросе/WS-событии. Черновики и позицию каретки держим по стабильному ключу пункта и поля. */
  var DRAFTS = {}, DRAFT_FOCUS = null;
  function draftFields(root){
    return Array.prototype.slice.call(root.querySelectorAll('[data-note], [data-clarify-text], .gcustom, [data-date-part]'));
  }
  function draftKey(el){
    var host = el.closest ? el.closest('[data-id]') : null;
    if (!host) return '';
    var f = '';
    if (el.matches('[data-note]')) f = 'note';
    else if (el.matches('[data-clarify-text]')) f = 'clarify';
    else if (el.matches('.gcustom')) f = 'gcustom:' + (el.dataset.gcustom || '0');
    else if (el.matches('[data-date-part]')) f = 'date:' + (el.dataset.datePart || '');
    return f ? host.dataset.id + '|' + f : '';
  }
  function captureDrafts(){
    DRAFT_FOCUS = null;
    draftFields(wsEl).forEach(function(el){
      var k = draftKey(el); if (!k) return;
      if (el.value) DRAFTS[k] = el.value; else delete DRAFTS[k];
      if (document.activeElement === el) {
        var sel = el.matches('[data-note], [data-clarify-text], .gcustom');
        DRAFT_FOCUS = { k: k, start: sel ? el.selectionStart : null, end: sel ? el.selectionEnd : null };
      }
    });
    if (DRAFT_FOCUS) return;
    var a = document.activeElement;
    if (!a || !a.closest || !wsEl.contains(a)) return;
    var host = a.closest('[data-id]');
    if (!host) return;
    var fk = '';
    if (a.dataset.opt !== undefined) fk = host.dataset.id + '|opt|' + a.dataset.opt;
    else if (a.dataset.g !== undefined && a.dataset.o !== undefined) fk = host.dataset.id + '|gopt|' + a.dataset.g + '|' + a.dataset.o;
    else if (a.hasAttribute && a.hasAttribute('data-confirm')) fk = host.dataset.id + '|confirm';
    else if (a.dataset.r !== undefined) fk = host.dataset.id + '|rtab|' + a.dataset.r;
    if (fk) DRAFT_FOCUS = { k: fk, el: true, start: null, end: null };
  }
  function focusByKey(focus){
    var parts = String(focus.k).split('|');
    var host = null;
    Array.prototype.slice.call(wsEl.querySelectorAll('[data-id]')).forEach(function(h){
      if (!host && h.dataset.id === parts[0]) host = h;
    });
    if (!host) return null;
    if (parts[1] === 'opt') return host.querySelector('[data-opt="' + parts[2] + '"]');
    if (parts[1] === 'gopt') return host.querySelector('.opt[data-g="' + parts[2] + '"][data-o="' + parts[3] + '"]');
    if (parts[1] === 'confirm') return host.querySelector('[data-confirm]');
    if (parts[1] === 'rtab') return host.querySelector('[data-r="' + parts[2] + '"]');
    return null;
  }
  function restoreDrafts(){
    draftFields(wsEl).forEach(function(el){
      var k = draftKey(el); if (!k) return;
      if (!Object.prototype.hasOwnProperty.call(DRAFTS, k)) return;
      el.value = DRAFTS[k];
      if (el.matches('.gcustom') && DRAFTS[k].trim()) el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    var f = DRAFT_FOCUS;
    DRAFT_FOCUS = null;
    if (!f) return;
    var target = f.el ? focusByKey(f) : draftFields(wsEl).filter(function(el){ return draftKey(el) === f.k; })[0];
    if (!target) return;
    try {
      target.focus({ preventScroll: true });
      if (typeof f.start === 'number' && target.setSelectionRange) target.setSelectionRange(f.start, f.end);
    } catch (e) {}
  }
  function clearDrafts(id){
    Object.keys(DRAFTS).forEach(function(k){ if (k.indexOf(id + '|') === 0) delete DRAFTS[k]; });
    // И поле в ещё не перерисованном DOM: иначе следующий captureDrafts снова заберёт старый текст как черновик.
    draftFields(wsEl).forEach(function(el){
      if (draftKey(el).indexOf(id + '|') === 0) el.value = '';
    });
    if (DRAFT_FOCUS && DRAFT_FOCUS.k.indexOf(id + '|') === 0) DRAFT_FOCUS = null;
  }
  var OPEN_DETAILS = {};
  function detailsKey(d){
    var host = d.closest ? d.closest('[data-id]') : null;
    return host ? host.dataset.id + '|' + (d.className || d.tagName) : '';
  }
  function captureDetails(){
    wsEl.querySelectorAll('details[open]').forEach(function(d){
      var k = detailsKey(d); if (k) OPEN_DETAILS[k] = true;
    });
  }
  function restoreDetails(){
    wsEl.querySelectorAll('details').forEach(function(d){
      if (d.open) return;
      var k = detailsKey(d);
      if (k && OPEN_DETAILS[k]) d.open = true;
    });
  }

  function colKey(c){
    if (c.classList.contains('list')) return 'list';
    if (c.classList.contains('feed')) return 'feed';
    if (c.classList.contains('detail')) return 'detail';
    if (c.classList.contains('reports')) return 'reports';
    return '';
  }

  function renderWorkspace(){
    var vis = orderedVisible(visible());
    captureDrafts();
    captureDetails();
    if (LIVE.loaded && currentId && !vis.some(function(it){ return it.id === currentId; })) currentId = null;
    if (LIVE.loaded) try { if (currentId) localStorage.setItem('pult-current-id', currentId); else localStorage.removeItem('pult-current-id'); } catch (e) {}
    if (drawerOpen && (!isMobile() || state.view !== 'split' || !currentId)) closeDrawerState();
    if (isMobile() && state.view === 'split'){
      if (!currentId && vis.length) currentId = vis[0].id;
      var keepList = wsEl.querySelector(':scope > .col.list');
      keepList = keepList ? keepList.scrollTop : 0;
      var keepDrawer = (wsEl.querySelector('.pult-drawer-body') || {}).scrollTop || 0;
      wsEl.style.gridTemplateColumns = 'minmax(0,1fr)';
      wsEl.innerHTML = '<section class="col list" aria-label="Список пунктов">' + listHtml(vis) + '</section>' + (drawerOpen ? drawerHtml(vis) : '');
      var nl = wsEl.querySelector(':scope > .col.list'); if (nl) nl.scrollTop = keepList;
      var nd = wsEl.querySelector('.pult-drawer-body'); if (nd) nd.scrollTop = keepDrawer;
      restoreDrafts();
      restoreDetails();
      bindWorkspace();
      if (drawerOpen) bindDrawer();
      return;
    }
    var cols = colsSpec();
    resetCharts();
    // Перерисовка пересоздаёт колонки: прежний scrollTop каждой колонки сохраняем, иначе очередь прыгает наверх при
    // каждом обновлении/отметке, а читаемая карточка и выбранная строка уезжают из поля зрения.
    var keepScroll = {};
    wsEl.querySelectorAll(':scope > .col').forEach(function(c){
      var t = colKey(c);
      if (t) keepScroll[t] = c.scrollTop;
    });
    wsEl.style.gridTemplateColumns = cols.map(function(c){ return c.size; }).join(' ');
    var single = state.view === 'split' && state.layout === 'single';
    if (!currentId && vis.length && !single) currentId = vis[0].id;

    wsEl.innerHTML = cols.map(function(c){
      if (c.type === 'list') return '<section class="col list" aria-label="Список пунктов">' + listHtml(vis) + '</section>';
      if (c.type === 'detail') return '<section class="col detail" aria-label="Выбранный пункт"><div class="in">' + detailHtml(vis) + '</div></section>';
      if (c.type === 'feed') return '<section class="col feed" aria-label="Очередь одной лентой"><div class="in">' + feedHtml(vis) + '</div></section>';
      if (c.type === 'single') return '<section class="col detail" aria-label="Один столбец"><div class="in">' + singleHtml(vis) + '</div></section>';
      return '<section class="col reports" aria-label="Ход работ">' + reportsHtml() + '</section>';
    }).join('');
    wsEl.querySelectorAll(':scope > .col').forEach(function(c){
      var t = colKey(c);
      if (t && keepScroll[t] !== undefined) c.scrollTop = keepScroll[t];
    });

    restoreDrafts();
    restoreDetails();
    bindWorkspace();
    mountCharts(wsEl);
  }

  function listHtml(vis){
    if (!vis.length) return '<div class="empty">По этому фильтру ничего нет.</div>';
    if (state.order === 'sections'){
      return KINDS.map(function(k){
        var items = vis.filter(function(it){ return it.kind === k.id; });
        if (!items.length) return '';
        return '<div class="sec-h">' + k.label + ' <span class="n">' + items.length + '</span></div>' + items.map(rowHtml).join('');
      }).join('');
    }
    return '<div class="sec-h">по порядку выполнения <span class="n">' + vis.length + '</span></div>' + vis.map(rowHtml).join('');
  }
  function rowHtml(it){
    return '<div class="row k-' + it.kind + '" role="button" tabindex="0" data-id="' + esc(it.id) + '" aria-current="' + (it.id === currentId) + '">' +
      '<span class="ic" aria-hidden="true">' + it.icon + '</span>' +
      '<span class="tx"><span class="ttl">' + esc(it.title) + '</span><span class="sub">' + esc(it.kindLabel) + ' · от: ' + esc(it.from) + (it.scheduled ? ' · ⏳ ждёт' : '') + '</span></span>' +
      '<span class="age">' + esc(it.age) + '</span>' +
      '<span class="row-acts" data-row-acts>' + pultMiniHtml(it.id, false, true) + '</span></div>';
  }

  function bodyHtml(it, optsCls){
    var html = '';
    if (it.grilling){
      html += it.grilling.map(function(g, gi){
        return '<div class="grill" data-g="' + gi + '" style="margin-bottom:14px"><div style="font-size:12.5px;color:var(--muted);margin-bottom:6px">' + esc(g.q) + '</div><div class="opts">' +
          g.opts.map(function(o, oi){
            return '<button type="button" class="opt" data-g="' + gi + '" data-o="' + oi + '" aria-pressed="false"><span class="k">' + (oi+1) + '</span><span><b>' + esc(o) + '</b></span></button>';
          }).join('') + '</div></div>';
      }).join('');
    } else if (it.options){
      html += '<div class="opts">' + it.options.map(function(o, i){
        return '<button type="button" class="opt" data-opt="' + o.id + '" aria-pressed="false"><span class="k">' + (i+1) + '</span><span><b>' + esc(o.label) + '</b><small>' + esc(o.hint || '') + '</small></span></button>';
      }).join('') + '</div>';
    }
    if (it.command) html += '<div class="codewrap"><pre>' + esc(it.command) + '</pre><button class="copy" type="button">Копировать</button></div>';
    if (it.commandNote) html += '<p class="txt cmd-note">' + esc(it.commandNote) + '</p>';
    if (it.command2) html += '<div class="codewrap"><pre>' + esc(it.command2) + '</pre><button class="copy" type="button">Копировать</button></div>';
    if (it.blocked && it.blocked.length) html += '<div class="pult-blocked">Сначала ответьте: ' + esc(it.blocked.join(', ')) + '</div>';
    if (it.proto) html += '<div class="actions" style="margin-bottom:14px"><button class="btn ghost" data-proto type="button">🔗 Открыть прототип</button></div>';
    if (it.prototypes) html += '<div class="actions" style="margin-bottom:14px">' + it.prototypes.map(function(p){
      return '<button class="btn ghost" data-proto="' + esc(p.text) + '" type="button">🔗 ' + esc(p.text) + '</button>';
    }).join('') + '</div>';
    if (it.comment || it.field) html += '<textarea class="field" data-note rows="2" placeholder="' + esc(it.field || 'Комментарий: необязательно') + '"></textarea>';
    var pickOne = !!(it.options || it.grilling);
    var asked = state.clarify && state.clarify[it.id];
    html += '<div class="actions"><button class="btn primary" data-confirm type="button" ' + (pickOne ? 'disabled' : '') + '>' + esc(it.confirm) + '</button>' +
      '<button class="btn ghost" data-later type="button">Позже</button>' +
      (!pickOne ? '<button class="btn ghost" data-clarify type="button">' + (asked ? 'Уточнение отправлено' : 'Уточнить') + '</button>' : '') +
      '<span class="hints">' + (pickOne ? '<kbd>1</kbd>–<kbd>3</kbd> выбрать · ' : '') + '<kbd>↵</kbd> подтвердить</span></div>' +
      '<div class="clarify" data-clarify-box hidden><textarea class="field" data-clarify-text rows="2" placeholder="Уточнение агенту — без закрытия пункта"></textarea>' +
      '<button class="btn" data-clarify-send type="button">Отправить уточнение</button></div>';
    return html;
  }

  function detailHtml(vis){
    var it = vis.filter(function(x){ return x.id === currentId; })[0];
    if (!it) return '<div class="empty">Пунктов нет — всё разобрано.</div>';
    var meta = (it.meta || []).map(function(m){
      var cls = /✓/.test(m) ? ' ok' : /ждёт/.test(m) ? ' wait' : '';
      return '<span class="chip' + cls + '">' + esc(m) + '</span>';
    }).join('');
    return '<div class="dwrap" data-id="' + it.id + '"><div class="dk"><span class="badge ' + it.kind + '">' + it.kindLabel + '</span>' + meta + '</div>' +
      '<h2>' + esc(it.title) + '</h2>' +
      '<p class="txt">' + esc(it.text) + '</p>' +
      bodyHtml(it) + '</div>';
  }

  function feedHtml(vis){
    if (!vis.length) return '<div class="empty">По этому фильтру ничего нет.</div>';
    return vis.map(function(it){
      var meta = (it.meta || []).map(function(m){
        var cls = /✓/.test(m) ? ' ok' : /ждёт/.test(m) ? ' wait' : '';
        return '<span class="chip' + cls + '">' + esc(m) + '</span>';
      }).join('');
      return '<article class="feed-item" data-id="' + esc(it.id) + '" aria-current="' + (it.id === currentId) + '">' +
        '<div class="fk"><span class="badge ' + it.kind + '">' + it.kindLabel + '</span>' + meta +
        '<span class="fk-tools">' + esc(it.age) + pultMiniHtml(it.id, false, true) + '</span></div>' +
        '<h3>' + esc(it.title) + '</h3><p>' + esc(it.text) + '</p>' + bodyHtml(it) + '</article>';
    }).join('');
  }

  function singleHtml(vis){
    if (currentId && vis.some(function(it){ return it.id === currentId; })){
      return '<button class="back-btn" type="button" data-back>← К списку</button>' + detailHtml(vis);
    }
    return '<div class="sec-h">список пунктов <span class="n">' + vis.length + '</span></div>' + (vis.length ? vis.map(rowHtml).join('') : '<div class="empty">По этому фильтру ничего нет.</div>');
  }

  function reportsHtml(){
    var tabs = [['kpi','Показатели'],['versions','Версии'],['pr','PR'],['gantt','Гант']];
    var body = '';
    if (state.reportKind === 'versions'){
      body = '<div class="vcard"><span class="chip">Lavaeon</span><div class="vn">v1.8.3.4</div><div style="font-size:11.5px;color:var(--muted);margin-top:4px">a — глобальная, b — фичи плана, c — вне плана, d — баги</div></div>' +
        '<div class="vcard"><span class="chip">tAIBE</span><div class="vn">v0.2.1.6</div><div style="font-size:11.5px;color:var(--muted);margin-top:4px">номер — предложение панели, владелец решает</div></div>' +
        '<div class="vcard"><span class="chip">план</span><div style="font-size:12.5px;margin-top:4px">−0,4 недели от плана · пересчёт в 00:00 и 12:00 без ИИ</div></div>';
    } else if (state.reportKind === 'pr'){
      body = '<div class="wcard"><h4>Сколько PR ждали мёржа</h4><div class="big">1,3 <small>ч в среднем · цель 1</small></div><div class="spark"><i style="height:80%"></i><i style="height:60%"></i><i style="height:70%"></i><i style="height:40%"></i><i style="height:55%"></i><i class="hi" style="height:30%"></i><i style="height:25%"></i></div></div>' +
        '<div class="wcard"><h4>Открытых PR ждут вас</h4><div class="big">1 <small>hr_helper-v2#8426</small></div></div>';
    } else if (state.reportKind === 'gantt'){
      body = '<div class="gantt"><h4>Диаграмма Ганта: фазы</h4><div class="g">' +
        '<div class="gr"><span>фаза 1</span><div class="bar"><i style="left:0;width:55%;opacity:.4"></i><i class="done" style="left:0;width:40%"></i></div></div>' +
        '<div class="gr"><span>фаза 2</span><div class="bar"><i style="left:35%;width:40%;opacity:.4"></i><i class="done" style="left:35%;width:22%"></i></div></div>' +
        '<div class="gr"><span>фаза 3</span><div class="bar"><i style="left:60%;width:35%;opacity:.4"></i></div></div>' +
        '<div class="gr"><span>релиз</span><div class="bar"><i style="left:90%;width:8%;background:var(--done)"></i></div></div>' +
      '</div></div>';
    } else {
      body = '<div class="wcard"><h4>Ваша очередь по дням</h4><div class="big">4,2 <small>мин/день · было 9,1</small></div><div class="spark"><i style="height:30%"></i><i style="height:55%"></i><i style="height:80%"></i><i class="hi" style="height:100%"></i><i style="height:60%"></i><i style="height:45%"></i><i style="height:35%"></i></div></div>' +
        '<div class="wcard"><h4>Закрыто за неделю</h4><div class="big">31 <small>пункт · 7 вчера</small></div><div class="spark"><i style="height:35%"></i><i style="height:50%"></i><i style="height:45%"></i><i style="height:70%"></i><i style="height:65%"></i><i class="hi" style="height:95%"></i><i style="height:85%"></i></div></div>' +
        '<div class="wcard"><h4>Готовность по разделам</h4><div class="big">94% <small>6 из 7 разделов</small></div><div class="spark"><i style="height:60%"></i><i class="hi" style="height:92%"></i><i style="height:70%"></i><i style="height:80%"></i><i style="height:50%"></i><i class="hi" style="height:88%"></i><i class="hi" style="height:96%"></i></div></div>';
    }
    return '<div class="rhead"><h3>Ход работ</h3><button type="button" data-close-reports>скрыть</button></div>' +
      '<div class="rtabs">' + tabs.map(function(t){ return '<button type="button" data-r="' + t[0] + '" aria-pressed="' + (state.reportKind === t[0]) + '">' + t[1] + '</button>'; }).join('') + '</div>' +
      body +
      '<div class="rasof">на 27.12 12:30 · пересчёт в 00:00 и 12:00</div>';
  }

  /* ── привязка действий в области ────────────────────────────────── */
  function bindWorkspace(){
    wsEl.querySelectorAll('.row').forEach(function(b){
      b.addEventListener('click', function(e){
        if (e.target && e.target.closest && e.target.closest('[data-row-acts]')) return;
        currentId = b.dataset.id;
        if (isMobile() && state.view === 'split'){ openDrawer(); return; }
        renderWorkspace();
        if (window.innerWidth <= 860 && state.view === 'split'){
          var d = wsEl.querySelector('.col.detail');
          if (d) d.scrollIntoView({behavior:'smooth', block:'start'});
        }
      });
      b.addEventListener('keydown', function(e){
        if (e.key === 'Enter' || e.key === ' '){
          e.preventDefault(); e.stopPropagation();
          var rid = b.dataset.id;
          currentId = rid;
          renderWorkspace();
          var again = wsEl.querySelector('.row[aria-current="true"]');
          if (again) try { again.focus(); } catch (er) {}
        }
      });
    });
    wsEl.querySelectorAll('.feed-item').forEach(function(card){
      var act = function(e){
        if (e.target && e.target.closest && e.target.closest('button, a, summary')) return;
        var cid = card.dataset.id;
        if (!cid || currentId === cid) return;
        currentId = cid;
        wsEl.querySelectorAll('.row[data-id], .feed-item[data-id]').forEach(function(el){
          el.setAttribute('aria-current', String(el.dataset.id === currentId));
        });
      };
      card.addEventListener('click', act);
      card.addEventListener('focusin', act);
    });
    wsEl.querySelectorAll('[data-prev-task]').forEach(function(b){
      b.addEventListener('click', function(){ stepTask(-1); });
    });
    wsEl.querySelectorAll('[data-next-task]').forEach(function(b){
      b.addEventListener('click', function(){ stepTask(1); });
    });
    var back = wsEl.querySelector('[data-back]');
    if (back) back.addEventListener('click', function(){ currentId = null; renderWorkspace(); });

    wsEl.querySelectorAll('.opt').forEach(function(b){
      b.addEventListener('click', function(){
        var host = b.closest('[data-id]');
        if (b.dataset.g !== undefined){
          host.querySelectorAll('.opt[data-g="' + b.dataset.g + '"]').forEach(function(x){ x.setAttribute('aria-pressed', 'false'); });
          b.setAttribute('aria-pressed', 'true');
          var cg = host.querySelector('.gcustom[data-gcustom="' + b.dataset.g + '"]');
          if (cg) cg.value = '';
          // Выбор живёт по id пункта: live-перерисовка строит карточку из sel/gsel, и без записи выбранный
          // вариант и разрешение «Подтвердить» пропадали на каждом обновлении.
          gsel[host.dataset.id] = gsel[host.dataset.id] || [];
          gsel[host.dataset.id][+b.dataset.g] = +b.dataset.o;
          var all = Array.prototype.slice.call(host.querySelectorAll('.grill')).every(function(g){
            if (g.querySelector('.opt[aria-pressed="true"]')) return true;
            var inp = g.querySelector('.gcustom');
            return !!(inp && inp.value.trim());
          });
          chosen = all ? 'grill' : null;
          var c = host.querySelector('[data-confirm]');
          if (c) c.disabled = !all;
        } else {
          host.querySelectorAll('.opt[data-opt]').forEach(function(x){ x.setAttribute('aria-pressed', 'false'); });
          b.setAttribute('aria-pressed', 'true');
          sel[host.dataset.id] = b.dataset.opt;
          chosen = sel[host.dataset.id];
          var c2 = host.querySelector('[data-confirm]');
          if (c2) c2.disabled = !sel[host.dataset.id];
        }
      });
    });
    wsEl.querySelectorAll('.copy').forEach(function(btn){
      btn.addEventListener('click', function(){
        var t = btn.closest('.codewrap').querySelector('pre').textContent;
        (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function(){ toast('Команда скопирована', { kind:'success', duration:2200 }); }, function(){ toast('Скопируйте командой ⌘C', { kind:'warn' }); });
      });
    });
    wsEl.querySelectorAll('[data-proto]').forEach(function(b){
      b.addEventListener('click', function(){ openProto(b.dataset.proto || 'Прототип'); });
    });
    wsEl.querySelectorAll('[data-clarify]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var host = btn.closest('[data-id]');
        var box = host && host.querySelector('[data-clarify-box]');
        if (box) box.hidden = !box.hidden;
      });
    });
    wsEl.querySelectorAll('[data-clarify-send]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var host = btn.closest('[data-id]');
        var it = ITEMS.filter(function(x){ return x.id === host.dataset.id; })[0];
        var ta = host.querySelector('[data-clarify-text]');
        var text = ta ? ta.value.trim() : '';
        if (!text){ toast('Напишите уточнение', { kind:'warn', duration:2400 }); return; }
        state.clarify = state.clarify || {};
        state.clarify[it.id] = text;
        save(); toast('Уточнение отправлено агенту', { kind:'success', desc:'Пункт остаётся открытым до ответа.' });
        renderWorkspace();
      });
    });
    wsEl.querySelectorAll('.rtabs button').forEach(function(b){
      b.addEventListener('click', function(){ state.reportKind = b.dataset.r; save(); renderWorkspace(); });
    });
    wsEl.querySelectorAll('[data-confirm]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var host = btn.closest('[data-id]');
        var it = ITEMS.filter(function(x){ return x.id === host.dataset.id; })[0];
        var note = host.querySelector('[data-note]');
        var prevDone = state.done[it.id];
        state.done[it.id] = { done:true, choice:chosen, note: note ? note.value.trim() : '', at:Date.now() };
        chosen = null; save();
        var vis = orderedVisible(visible());
        if (it.id === currentId) currentId = vis.length ? vis[0].id : null;
        renderAll();
        notify({ kind:'success', title: it.kindLabel + ' · отмечено', desc: it.title });
        toast(it.kindLabel + ' · отмечено', { kind:'success', desc: it.title, action:{ label:'Отменить', fn:function(){
          if (prevDone) state.done[it.id] = prevDone; else delete state.done[it.id];
          currentId = it.id; save(); renderAll();
        } } });
      });
    });
    wsEl.querySelectorAll('[data-later]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var host = btn.closest('[data-id]');
        var vis = orderedVisible(visible()); var i = vis.findIndex(function(x){ return x.id === host.dataset.id; });
        if (vis.length > 1){ currentId = vis[(i + 1) % vis.length].id; renderWorkspace(); }
        toast('Оставили на потом', { kind:'info', desc:'Пункт вернётся в очередь.' });
      });
    });
    var closeRep = wsEl.querySelector('[data-close-reports]');
    if (closeRep) closeRep.addEventListener('click', function(){ state.reports = 'off'; save(); renderAll(); });
  }

  /* ── рельс: действия и настройки ────────────────────────────────── */
  document.getElementById('rail').addEventListener('click', function(e){
    var btn = e.target.closest('[data-act]'); if (!btn) return;
    var act = btn.dataset.act;
    if (act === 'theme'){
      state.theme = state.theme === 'auto' ? 'dark' : state.theme === 'dark' ? 'light' : 'auto';
      save(); applyTheme(); toast('Тема: ' + (state.theme === 'auto' ? 'как в системе' : state.theme === 'dark' ? 'тёмная' : 'светлая'), { kind:'info', duration:2200 });
    } else if (act === 'order'){
      state.order = state.order === 'sections' ? 'queue' : 'sections'; save(); renderAll();
      toast('Очередь: ' + (state.order === 'sections' ? 'по разделам' : 'одной очередью'), { kind:'info', duration:2400 });
    } else if (act === 'reports'){
      state.reports = state.reports === 'off' ? 'right' : 'off'; save(); renderAll();
    } else if (act === 'waiting'){
      state.showWaiting = !state.showWaiting; save(); renderAll();
      toast(state.showWaiting ? 'Показаны ожидающие' : 'Ожидающие скрыты', { kind:'info', desc: state.showWaiting ? 'Пункты с отложенной датой видны в списке.' : 'Вернутся в список по расписанию.' });
    } else if (act === 'compose') openDlg('compose');
    else if (act === 'memos') openDlg('memos');
    else if (act === 'howto') openDlg('howto');
    else if (act === 'agents') openDlg('agents');
  });
  document.getElementById('rail').addEventListener('click', function(e){
    var b = e.target.closest('[data-nav]'); if (!b) return;
    state.page = b.dataset.nav; save(); renderAll();
    document.getElementById('rail').classList.remove('open');
    try { if (location.hash !== '#' + state.page) history.replaceState(null, '', '#' + state.page); } catch(e){}
    try { window.scrollTo(0, 0); } catch(e){}
  });
  document.querySelectorAll('#seg-view button').forEach(function(b){
    b.addEventListener('click', function(){ state.view = b.dataset.v; save(); renderAll(); });
  });
  document.querySelectorAll('#seg-layout button').forEach(function(b){
    b.addEventListener('click', function(){ state.layout = b.dataset.v; if (state.layout === 'single') currentId = null; save(); renderAll(); });
  });
  document.querySelectorAll('#seg-view button').forEach(function(b){
    b.addEventListener('click', function(){ if (b.dataset.v === 'feed') currentId = null; });
  });
  document.querySelectorAll('#seg-reports button').forEach(function(b){
    b.addEventListener('click', function(){ state.reports = b.dataset.v; save(); renderAll(); });
  });

  /* ── диалоги рельса ─────────────────────────────────────────────── */
  var dlg = document.getElementById('dlg');
  var dlKind = '';
  var DIALOGS = {
    compose: { title:'Поставить задачу', lead:'Пункт появится во «Входящих» — его возьмёт агент-сессия. Тип, срочность и важность подобраны по тексту: поправьте, если не так.',
      body:'<textarea class="field" id="cmp-text" rows="4" placeholder="Ошибка, идея или задача…"></textarea>' +
        '<div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:12px">' +
          '<div><div class="cmp-l">Тип</div><div data-cmp="type">' + dim([['bug','🐞 ошибка'],['idea','💡 идея'],['task','📝 задача'],['alert','🚨 алерт']], 'task') + '</div></div>' +
          '<div><div class="cmp-l">Срочность</div><div data-cmp="urg">' + dim([['now','⚡ сейчас'],['queue','🗂 в очередь']], 'queue') + '</div></div>' +
          '<div><div class="cmp-l">Важность</div><div data-cmp="sev">' + dim([['critical','🔴 критично'],['high','🟠 высокая'],['medium','средняя'],['low','низкая']], 'medium') + '</div></div>' +
        '</div>' +
        '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button class="btn primary" id="cmp-send" type="button">Поставить</button><label class="btn ghost" style="cursor:pointer">📎 Прикрепить<input type="file" id="cmp-files" multiple hidden></label><span style="color:var(--muted);font-size:12px">📎 до 10 файлов, 20 МБ · картинки, PDF, docx, xlsx, текст/лог</span></div>' },
    memos: { title:'Памятки', lead:'Короткие шпаргалки, которые агенты держат под рукой.',
      body:'<div class="memo-host" id="memo-host"></div>' },
    howto: { title:'Как пользоваться очередью', lead:'Очередь — только то, что требует вас.',
      body:`<ol>
        <li><b>Решения</b> — нажмите кнопку с нужным вариантом. Этого достаточно: пункт считается решённым, я увижу выбор. Мелкая строка под вариантом — подсказка, рекомендация — в тексте пункта. Комментарий — по желанию. У grilling-карточки кнопка с иконкой открывает прототип в отдельном окне, а поле дат просит интервал, «до» или конкретную дату — так, как нужно задаче.</li>
        <li><b>Мёржи</b> — «Влить» вливает PR из пункта: кнопка доступна, когда у пункта есть вердикт «Контроля», в подтверждении видны PR, SHA, база и будет ли деплой. Можно и командой из пункта — тогда поставьте галочку «Влил». «Перезапустить деплой» в заголовке раздела запускает деплой main заново (около 3 минут сайт отвечает 502).</li>
        <li><b>Команды на сервере</b> — подключитесь по ssh (<button type="button" class="memo-link" data-open-memos>как подключиться</button>), нажмите «Копировать» у блока, выполните его, вставьте вывод в поле под ним и поставьте галочку «Выполнил».</li>
        <li><b>Проверить руками</b> — пройдите шаги из пункта и поставьте «Проверил»; что не сработало — в поле под галочкой, пусто — значит, всё в порядке.</li>
        <li><b>Входящие</b> — то, что вы переслали боту в Telegram или поставили кнопкой «Поставить задачу». Ведёт агент-сессия: её статус — в строке «Агент» под пунктом, строка автопередачи показывает, взята ли задача (если нет — команда «Возьми входящее …» с кнопкой «Копировать»). «📎 Добавить файл» прикладывает файлы, «Уточнение для агента» — дописать задачу, «Принято» — результат вас устраивает.</li>
        <li><b>Продукт у пункта</b> — список «Продукт:» в шапке пункта переносит его в другой продукт (кроме мёржа с вердиктом «Контроля»); сессии прежнего продукта его больше не увидят — страница спросит подтверждение.</li>
        <li>Всё сохраняется само, писать мне в чат не нужно; под пунктом видно «сохранено» или ошибку — при ошибке страница повторит сама. Передумали — «Изменить ответ» под пунктом.</li>
        <li><b>«Ждёт вас снова»</b> — вы уже ответили, но агенту снова нужны вы (вопрос в ответ, вывод с ошибкой, «повторите проверку»): что именно — в строке «Агент» под пунктом. Ответьте ещё раз — пункт закроется.</li>
        <li><b>Над списком</b> — строка связи (подключено ли хранилище ответов; «нет связи» — показан последний снимок), полоса и число — сколько пунктов закрыто, «Показать выполненные» / «Скрыть выполненные» — закрытые пункты в списке. Пункты, поставленные на будущее, в обычной очереди не показываются: их открывает кнопка «Ожидающие» в шапке (на телефоне — строкой в меню «Очередь»); когда срок наступает, пункт сам возвращается в обычную очередь. В каждом списке пункты идут от старых к новым. Ссылка вида <code>#item=&lt;id&gt;</code> открывает и подсвечивает один пункт, даже закрытый или из другого продукта.</li>
        <li><b>Шапка</b> — первым идёт выбор продукта (когда вам видно больше одного): очередь, числа и все отчёты «Хода работ» — только по нему, «Все продукты» — по всем, с разбивкой по продуктам под показателями. «＋ Поставить задачу» открывает форму (горячие клавиши — под её кнопками; черновик помнится, точка на кнопке — в форме остался текст). «Очередь» — переходы к разделам с числом открытых; «ждут · снова» — сколько ждут вас и сколько вернулось. «Одной очередью» сводит решения, мёржи, сервер и проверки в один список по порядку выполнения: сначала открытые и «ждут вас снова» от старых к новым, за ними выполненные, у пункта — метка вида; переход «Очередь → Решения» ведёт к первому открытому решению в нём. «По разделам» возвращает разделы; выбор помнится в этом браузере. «Ход работ» — переходы к отчётам с их главными числами. «К решениям ↓» — к первому разделу очереди (на средних экранах). Справа — тема: авто, светлая или тёмная.</li>
        <li><b>Шапка на телефоне</b> — одна строка значков: ＋ — поставить задачу, список с числом — разделы очереди (там же «Одной очередью» и «Памятки»), роли, столбики — «Отчёты» (весь «Ход работ» в отдельном окне, ✕ или Esc закрывают), ◐ / ☀ / ☾ — тема. Название каждого значка — в его подписи для экранного чтения и во всплывающей подсказке.</li>
        <li><b>Сессии</b> — над «Ходом работ», свёрнуты: продукт → координатор → роли → сессии без роли. Полоса — сколько контекста сессии занято до точки сжатия, метка — порог передачи 85 %; между полосами одной роли — передача: время, причина и принял ли наследник. Справа от роли — её текущая карточка или PR, у сессии — число работающих субагентов. Текста промптов здесь нет. Снимок шлёт Mac; «нет данных с …» — Mac не на связи. Свёрнутые не делают запросов.</li>
        <li><b>Ход работ: показатели</b> — плитки сверху: ваша очередь, задачи агентов, просрочки, медиана ожидания мёржа, вехи, открытые карточки t-boards. У каждой карточки отчёта, когда продуктов больше одного, подписано, какой продукт она показывает. Список рядом с заголовком «Ход работ» группирует Гант, роадмап, отчёт и отставание: по блокам (направлениям), проектам или секторам t-boards, по продуктам.</li>
        <li><b>Ваша очередь по дням</b> — левая ось: сколько пунктов поставлено вам и сколько закрыто, нарастающим итогом (разрыв — то, что ждёт вас). Правая ось: сколько пунктов пришло за день; пунктир — медиана за 14 дней, правее красной линии «сегодня» — прогноз на 30 дней. Наведите на график — подсказка с числами дня.</li>
        <li><b>Задачи агентов: план и факт</b> — левая ось, нарастающим итогом: пунктир — сколько задач должно быть готово по плану, сплошная — сколько готово на деле (ниже пунктира — агенты отстают); пунктир от «сегодня» — пересчитанный план: оставшиеся задачи при среднем темпе за 14 дней, над графиком — новый срок и сдвиг от плана. Правая ось — сколько задач готово за день; пунктир — среднее за 14 дней и прогноз на 30 дней. Меньше 7 дат — прогноз не рисуется, подпись «мало данных». Список «Срез» — все задачи или один продукт, проект, сектор или блок. <b>Готовность по разделам</b> — карточки t-boards задач агентов по продуктам, внутри — по проектам, секторам или блокам (список «Разрез»): закрыто, на ревью, открыто и чёрточка — сколько должно быть закрыто по плану к сегодня. <b>Карточки t-boards в плане</b> — сколько карточек прикреплено по продуктам и своему разрезу и сколько закрыто, ниже — открытые карточки по дням сверок.</li>
        <li><b>План и факт по версиям</b> — строки плана по версиям Lavaeon (поле «ver»): сделано, по плану к сегодня, просрочено; разрез «Версии Lavaeon» в списке группировки разбивает Гант, роадмап и отчёт, а в срезе «Плана и факта» — график одной версии. <b>Фазы и версии</b> — закрытые строки плана по неделям за 8 недель и прогноз по тренду окна; фазы-выпуски Lavaeon (Р1, Р2, v1, Р5, v2) и версии с ориентиром по темпу за 8 недель. Зафиксированный план дат — документ <code>work/plans-versions</code>.</li>
        <li><b>Отставание от плана</b> — сверху открытые задачи позже плана, свёрнуто ниже — закрытые со сдвигом срока. <b>Сколько PR ждали мёржа</b> — точка на PR (пустая — ещё открыт), шкала до 36 часов: дольше — треугольник на верхней линии с номером и настоящим числом часов; только PR репозитория HR.</li>
        <li><b>Диаграмма Ганта</b> — рамка — план, заливка — факт, красный хвост — отставание; шкала прокручивается вбок, названия задач остаются слева, наведите на строку — даты и статус. <b>Роадмап</b> — вехи по неделям: залитый ромб — достигнута, пустой — по плану, красная обводка — просрочена. <b>Отчёт по задачам</b> — таблица всех задач (раскрытая помнится); метка «не успевает на N дн.» — прогноз по темпу агентов позже срока строки, число таких строк видно и в свёрнутом заголовке; кнопка «N карточек» открывает список карточек t-boards строки.</li>
      </ol>
      <div class="legend"><span><span class="chip chip-decision">решение</span> выбрать вариант</span><span><span class="chip chip-deploy">деплой</span> мёрж выкатит прод</span><span><span class="chip chip-ssh">ssh</span> команда на сервере</span><span><span class="chip chip-wait">после …</span> сначала другой пункт</span></div>` },
    agents: { title:'Инструкции для агентов', lead:'Что агент делает с очередью, а что — нет.',
      body:`<div class="agent-howto"><h4>Для агентов: как добавить пункт владельцу и отметить свою работу</h4><p>С 18.10.2026 очередь живёт в ops-консоли (переехала из артефакта claude.ai). Писать — MCP-инструментами <code>oq_*</code> из общего хаба или в API <code>/api/oq/v1/db/&lt;коллекция&gt;/&lt;id&gt;</code> (PUT — заменить, PATCH — дополнить; <code>Authorization: Bearer oq_…</code>). Перед правкой существующего документа прочитать его и передать <code>ifVersion</code>. Ответы владельца сервер агенту менять не даст (403), сдвиг planEnd позже без ответа владельца «перенести» (dueRef) — 409.</p>
    <pre>items/&lt;id&gt;  пункт владельцу (id: d-… решение, m-… мёрж, s-… сервер, c-… ручная проверка, p-… промпт агенту)
  Продукт — hr-helper (Lavaeon (HR Helper): id без префикса) или taibe (tAIBE: id начинается с «taibe-», taibe-m-93).
  Продукт пункта меняет только владелец (выбор «Продукт:» у пункта).
  {kind: 'decision'|'merge'|'server'|'check'|'prompt', title, body, cmd, after, cmd2,
   options: [{id, label, hint}]   // только decision; ОБЯЗАТЕЛЬНО: рекомендуемый первым, hint — короткое пояснение, почему он
   grilling: {questions: [{id, title, hint?, options: [{id, label, hint}]}], conflicts?: [{a: {q, option?}, b: {q, option?}, message?}]}
   // decision-опросник: серия вопросов, свой вариант у каждого; оценку согласованности считает сервер
   chips: [['деплой','deploy'] | ['ssh','ssh'] | ['после #N','wait'] | ['текст','']],
   links: [{href: 'https://…', text}], added: 'YYYY-MM-DD', source: '&lt;имя сессии&gt;', archived: false,
   prototypes: [{href: 'https://…', text}]   // grilling-карточка: кнопка с иконкой открывает прототип в модальном окне с iframe
   dates: {mode: 'range'|'until'|'on', label}   // поле выбора дат: интервал (от и до), «до» или конкретная дата
   dependsOn: [&lt;id пункта&gt;]}   // пока пункт-зависимость не решён (done/choice), карточка дизейблится; жёлтая метка-ссылка ведёт к нему
  body — простой текст: абзацы через пустую строку, строки «- » — список, «1. » — нумерованный.

checks/&lt;id&gt;  ответ владельца {done, choice, note, dates: {from, to}, at} — читать, НЕ менять.
  Свой статус по пункту — update полей {agentStatus: 'taken'|'doing'|'blocked'|'done'|'planned', agentNote}.

work/&lt;id&gt;  задача агента для отчёта, Ганта и роадмапа
  {title, track: 'tails'|'providers'|'council'|'secfront'|'ops'|&lt;id направления из базы&gt;, status, who: 'agent'|'owner',
   session, planStart, planEnd, start, end ('YYYY-MM-DD'), milestone: bool, ver: 'v0'…'v12'|'outside' (версия Lavaeon), note, link, linkText, order,
   cards: [{key: '&lt;ключ карточки t-boards, OPS-34&gt;', ws: '&lt;slug пространства, aiboards-eval&gt;', t: заголовок, k: 'bug'|'task',
            s: severity|priority, st: статус (колонка), c: код}]}
  planEnd позже — только по ответу владельца «перенести» в решении d-&lt;продукт&gt;-due[-&lt;тема&gt;]
  (rows, moveTo: {строка: дата}, та же дата — в тексте: DD.MM или YYYY-MM-DD; вариант move подписан «Перенести…»).
  id решения — в поле dueRef записи строки (dueRefs не слать: его ведёт сервер, как и basePlanEnd); срок не позже moveTo.
  Ответ годен, пока пункт не меняли после него: сначала сдвинуть все строки, потом писать в пункт. Один ответ — один
  сдвиг, у строки до 50 сдвигов, дальше — владелец. Снять planEnd может только владелец. Раньше срок — свободно. В строку коллеги — только своё поле (oq_patch, ifVersion).

work/track-&lt;id&gt;  направление «Хода работ» {kind: 'track', name, color: 'var(--c1)'…'var(--c6)', order, archived}
  Пять базовых направлений вшиты в страницу, документ с их id меняет имя и порядок.
  Новое направление без цвета получает общий цвет продуктовых блоков (--c6).

work/plans-versions  зафиксированный план версий и фаз (kind: 'verplan', d-verphases-2612):
  {kind: 'verplan', at: 'YYYY-MM-DD', source: 'd-…', note,
   phases: [{id, name, date: 'YYYY-MM-DD', ver}], versions: [{id: 'v0'…'v12'|'outside', name, release: 'YYYY-MM-DD', status}]}
  График «Фазы и версии» читает его для дат выпусков; прогноз по темпу за 8 недель считается по строкам work.
  Пересчёт и смена дат — новым ответом владельца на решение об изменении плана.

work/cards-stats  сводка сверки с t-boards {kind: 'stats', at, bugs: {critical, high, medium, low, none},
  tasks: {P0, P1, P2, P3, none}, inPlan, notInPlan, halfBaked, history: [{d: 'YYYY-MM-DD', bugs, tasks, inPlan}]}
  Пишет агент при сверке с досками (история — точка на каждый день сверки). Карточка в плане — та, чей ключ есть
  в cards какой-либо строки; новая карточка без строки — кандидат в строку блока.

work/memo-&lt;id&gt;  памятка владельцу (окно «Памятки» в шапке) {kind: 'memo', title, body (простой текст: абзацы через
  пустую строку), cmds: [{label, cmd}] (команды с кнопкой «Скопировать»), order, added, source, archived}. Пишет агент,
  когда владелец просит «вынеси в памятки»; скрывает владелец (archived: true). Не пункт: ни счётчиков, ни бота.

items/i-&lt;…&gt; с intent: 'priorities'  изменение приоритетов из поля «Изменить приоритеты» (карточка «План сейчас»
  в «Ходе работ»), срочность «сейчас». Протокол — в body пункта: на каждую карточку запросить «да» владельца
  (forest_request_approval), связанные в лесах и секторах поднять так же (только вверх, не выше названной), итог «было → стало» — в статус агента; ответ владельца «вернуть» — откат по нему.

Кнопка «Роли» в шапке: ответ на пункт d-team-split — доля «8-4» или «pause» (новые роли не открываются); состояние
  команды ролей Mac — GET /api/oq/v1/team (отметка сторожа eval/tools/team_plan.py раз в 10 мин).</pre></div>` }
  };
  function dim(opts, def){
    return opts.map(function(o){
      return '<button class="cmp-chip" type="button" data-v="' + o[0] + '" aria-pressed="' + (o[0] === def) + '">' + o[1] + '</button>';
    }).join('');
  }
  function openProto(title){
    dlg.innerHTML = '<div class="panel" style="width:min(760px,100%)"><div class="ph"><h3>' + esc(title) + '</h3><button class="close" type="button" data-close>✕</button></div>' +
      '<p class="lead">Прототип открывается во встроенном окне из раздачи консоли — /api/public/prototypes/.</p>' +
      '<div style="border:1px solid var(--line);border-radius:12px;background:var(--surface-2);height:220px;display:grid;place-items:center;color:var(--muted);font-size:13px">Здесь откроется HTML прототипа</div>' +
      '<div class="actions" style="margin-top:12px"><a class="btn" href="#" onclick="return false">Открыть в новой вкладке</a></div></div>';
    dlg.classList.add('open');
    dlg.querySelector('[data-close]').addEventListener('click', closeDlg);
  }
  function openDlg(kind){
    var d = DIALOGS[kind];
    dlKind = kind;
    var wide = kind === 'howto' || kind === 'agents' ? ' wide' : '';
    dlg.innerHTML = '<div class="panel' + wide + '"><div class="ph"><h3>' + d.title + '</h3><button class="close" type="button" data-close>✕</button></div>' +
      '<p class="lead">' + d.lead + '</p>' + d.body + '</div>';
    dlg.classList.add('open');
    var cl = dlg.querySelector('[data-close]'); if (cl) cl.addEventListener('click', closeDlg);
    if (kind === 'memos'){ memoShown = ''; memoErr = ''; renderMemos(); }
    if (kind === 'compose'){
      dlg.querySelectorAll('.cmp-chip').forEach(function(b){
        b.addEventListener('click', function(){
          b.parentNode.querySelectorAll('.cmp-chip').forEach(function(x){ x.setAttribute('aria-pressed', 'false'); });
          b.setAttribute('aria-pressed', 'true');
        });
      });
      dlg.querySelector('#cmp-send').addEventListener('click', function(){
        var ta = dlg.querySelector('#cmp-text');
        var text = ta.value.trim() || 'Без описания';
        var pick = function(sel){ return dlg.querySelector('[data-cmp="' + sel + '"] .cmp-chip[aria-pressed="true"]'); };
        var t = pick('type'), u = pick('urg'), sv = pick('sev');
        var id = 'i' + Date.now();
        ITEMS.unshift({
          id:id, ord: 0, kind:'inbox', kindLabel:'Входящее', icon:'!', age:'сейчас', product: state.products[0] || 'hr', from:'вы',
          title: text.slice(0, 120), text:'Поставлено из очереди: ' + text,
          meta:[t ? t.textContent : '📝 задача', u ? u.textContent : '🗂 в очередь', sv ? sv.textContent : 'средняя'],
          confirm:'Принять'
        });
        INBOX.unshift({
          id:'ib' + Date.now(), type:(t && /ошибка/.test(t.textContent)) ? 'bug' : (t && /идея/.test(t.textContent)) ? 'idea' : (t && /алерт/.test(t.textContent)) ? 'alert' : 'task',
          title: text.slice(0, 120), text:'Поставлено из очереди: ' + text,
          product: state.defaultProduct || state.products[0] || 'hr', from:'владелец', at:'сейчас',
          sev:(sv && /критич/.test(sv.textContent)) ? 'critical' : (sv && /высок/i.test(sv.textContent)) ? 'high' : (sv && /низк/.test(sv.textContent)) ? 'low' : 'medium',
          urg:(u && /сейчас/.test(u.textContent)) ? 'now' : 'queue', status:'new'
        });
        state.inboxFilter = 'all';
        state.filter = 'all';
        currentId = id;
        save(); closeDlg();
        notify({ kind:'info', title:'Задача поставлена во «Входящие»', desc:text.slice(0, 60) });
        toast('Задача поставлена во «Входящие»', { kind:'success', desc:'Агент-сессия возьмёт её в работу.', action:{ label:'Открыть', fn:function(){ currentId = id; renderAll(); } } });
        renderAll();
      });
    }
    var ok = dlg.querySelector('[data-dlg-ok]');
    if (ok) ok.addEventListener('click', function(){ closeDlg(); toast('Готово'); });
  }
  function closeDlg(){ dlKind = ''; memoShown = ''; memoErr = ''; dlg.classList.remove('open'); dlg.innerHTML = ''; }
  dlg.addEventListener('click', function(e){
    if (e.target === dlg){ closeDlg(); return; }
    var cp = e.target.closest('[data-memo-copy]');
    if (cp){
      var mid = cp.dataset.memoCopy, ci = parseInt(cp.dataset.memoCmd, 10) || 0;
      var mm = oqmList(LIVE.work || []).filter(function (m) { return m.id === mid; })[0];
      if (mm && mm.cmds[ci]) memoCopy(mm.cmds[ci].cmd, cp);
      return;
    }
    var ar = e.target.closest('[data-memo-arch]');
    if (ar){
      var am = oqmList(LIVE.work || []).filter(function (m) { return m.id === ar.dataset.memoArch; })[0];
      if (am) memoSave(am, ar.dataset.memoOn === '1');
      return;
    }
    var om = e.target.closest('[data-open-memos]');
    if (om){ e.preventDefault(); closeDlg(); openDlg('memos'); }
  });
  document.addEventListener('keydown', function(e){ if (e.key === 'Escape') closeDlg(); });

  /* ── поиск, меню на телефоне, клавиатура ────────────────────────── */
  document.getElementById('q').addEventListener('input', function(e){ state.query = e.target.value.trim().toLowerCase(); if (state.page === 'queue'){ renderWorkspace(); renderCounters(); } else if (state.page === 'inbox'){ renderAll(); } });
  document.getElementById('hamb').addEventListener('click', function(){ document.getElementById('rail').classList.toggle('open'); });
  document.addEventListener('click', function(e){
    var rail = document.getElementById('rail');
    if (rail.classList.contains('open') && !e.target.closest('.rail') && !e.target.closest('#hamb')) rail.classList.remove('open');
  });

  function scrollRowIntoView(block){
    var sel = wsEl.querySelector('.row[aria-current="true"]') || wsEl.querySelector('.feed-item[aria-current="true"]');
    if (!sel) return;
    if (block === 'center'){
      var col = sel.closest ? sel.closest('.col') : null;
      if (col){
        var cr = col.getBoundingClientRect(), er = sel.getBoundingClientRect();
        col.scrollTop = Math.max(0, col.scrollTop + (er.top - cr.top) - (col.clientHeight - er.height) / 2);
        return;
      }
    }
    if (sel.scrollIntoView){ try { sel.scrollIntoView({ block: block || 'nearest' }); } catch(er){} }
  }
  function hotkeyClick(sel){
    var card = activeCard(); if (!card) return false;
    var b = card.querySelector(sel); if (!b) return false;
    b.click();
    return true;
  }
  function hotkeySnooze(){
    var card = activeCard(); if (!card) return;
    var d = card.querySelector('details.pult-snooze-d');
    if (!d) return;
    if (!d.open){ d.open = true; var f = d.querySelector('[data-snooze-set]'); if (f && f.focus) try { f.focus(); } catch(er){} }
    else d.open = false;
  }
  function stepTask(dir){
    var vis = orderedVisible(visible()); if (!vis.length) return;
    var i = vis.findIndex(function(x){ return x.id === currentId; });
    var n = i < 0 ? (dir > 0 ? 0 : vis.length - 1) : Math.max(0, Math.min(vis.length - 1, i + dir));
    if (vis[n].id === currentId) return;
    currentId = vis[n].id;
    if (MELT[currentId]) stopMelt(currentId);
    renderWorkspace();
    scrollRowIntoView('nearest');
  }
  function activeCard(){
    var vis = orderedVisible(visible());
    if (!vis.length) return null;
    if (!currentId || !vis.some(function(x){ return x.id === currentId; })) currentId = vis[0].id;
    var nodes = wsEl.querySelectorAll('.dwrap[data-id], .feed-item[data-id]');
    for (var i = 0; i < nodes.length; i++) if (nodes[i].dataset.id === currentId) return nodes[i];
    return null;
  }
  document.addEventListener('keydown', function(e){
    if (dlg.classList.contains('open')) return;
    if (state.page !== 'queue') return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var t = e.target;
    var tag = t && t.tagName;
    var typing = tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || (t && t.isContentEditable);
    if (typing) return;
    if (e.key === '?' || (e.code === 'Slash' && e.shiftKey)){ e.preventDefault(); showHotkeys(); return; }
    var vis = visible(); if (!vis.length) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown'){
      e.preventDefault();
      stepTask(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (e.key === 'j'){ e.preventDefault(); stepTask(1); }
    else if (e.key === 'k'){ e.preventDefault(); stepTask(-1); }
    else if (e.key === 'Enter'){
      if (t && t.closest && t.closest('button, a, summary, [role="button"]')) return;
      var card = activeCard(); if (!card) return;
      var c = card.querySelector('[data-confirm]');
      if (c && !c.disabled){ e.preventDefault(); c.click(); }
    }
    else if (e.key >= '1' && e.key <= '3'){
      var host = activeCard();
      var opts = host ? host.querySelectorAll('.opts .opt') : wsEl.querySelectorAll('.opts .opt');
      var opt = opts[+e.key - 1]; if (opt) opt.click();
    }
    else if (e.code === 'KeyH'){ e.preventDefault(); hotkeyClick('[data-hist]'); }
    else if (e.code === 'KeyI'){ e.preventDefault(); hotkeyClick('[data-copy-id]'); }
    else if (e.code === 'KeyL'){ e.preventDefault(); hotkeyClick('[data-copy-link]'); }
    else if (e.code === 'KeyQ'){ e.preventDefault(); hotkeySnooze(); }
    else if (e.code === 'KeyE'){ e.preventDefault(); hotkeyClick('[data-reopen]'); }
    else if (e.code === 'KeyC'){ e.preventDefault(); hotkeyClick('.copy'); }
    else if (e.code === 'KeyU'){ e.preventDefault(); hotkeyClick('[data-clarify]'); }
  });

  /* ── страницы «Пульта»: входящие, дашборд, метрики, приоритеты, роудмап, настройки ── */
  var INBOX = [];
  var IB_TYPES = { idea:'💡 идея', task:'📝 задача', bug:'🐞 ошибка', alert:'🚨 алерт' };
  var IB_STATUS = { 'new':'новая', later:'отложено', done:'принято' };
  var SEV_LABEL = { critical:'🔴 критично', high:'🟠 высокая', medium:'средняя', low:'низкая' };
  var URG_LABEL = { now:'⚡ сейчас', queue:'🗂 в очередь' };

  var PRIO_LABEL = { urgent:'срочно', high:'высокий', medium:'средний', low:'низкий' };
  var PRIO_ORDER = ['urgent','high','medium','low'];

  var WEEK_LABELS = ['23.11','30.11','07.12','14.12','21.12','28.12','04.01','11.01'];
  var ROADMAP = [];
  var MILESTONES = [];

  function renderNav(){
    document.querySelectorAll('#nav [data-nav]').forEach(function(b){
      if (b.dataset.nav === state.page) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    var cnt = document.getElementById('nav-inbox-cnt');
    if (cnt) cnt.textContent = INBOX.filter(function(x){ return inboxStatus(x) === 'new'; }).length;
  }

  function inboxStatus(it){ return it.status || 'new'; }
  function prodName(id){ var p = PRODUCTS.filter(function(x){ return x.id === id; })[0]; return p ? p.name : id; }

  function svgLines(series, opts){
    opts = opts || {};
    var w = 360, h = 120, padL = 24, padR = 8, padT = 8, padB = 18;
    var all = []; series.forEach(function(s){ all = all.concat(s.vals); });
    var max = Math.max.apply(null, all) || 1;
    var n = series[0].vals.length;
    function X(i){ return padL + i * (w - padL - padR) / Math.max(1, n - 1); }
    function Y(v){ return h - padB - v * (h - padT - padB) / max; }
    var grid = [];
    for (var g = 0; g <= 3; g++){
      var gy = (padT + g * (h - padT - padB) / 3).toFixed(1);
      grid.push('<line x1="' + padL + '" y1="' + gy + '" x2="' + (w - padR) + '" y2="' + gy + '" stroke="var(--line)" stroke-width="1"/>' +
        '<text x="' + (padL - 4) + '" y="' + (+gy + 3) + '" font-size="8.5" fill="var(--muted)" text-anchor="end">' + Math.round(max * (3 - g) / 3) + '</text>');
    }
    var lines = series.map(function(s){
      var pts = s.vals.map(function(v, i){ return X(i).toFixed(1) + ',' + Y(v).toFixed(1); }).join(' ');
      var area = pts + ' ' + X(n - 1).toFixed(1) + ',' + (h - padB) + ' ' + X(0).toFixed(1) + ',' + (h - padB);
      var dots = s.vals.map(function(v, i){ return '<circle cx="' + X(i).toFixed(1) + '" cy="' + Y(v).toFixed(1) + '" r="2.1" fill="' + s.color + '"/>'; }).join('');
      return (s.area ? '<polygon points="' + area + '" fill="' + s.color + '" opacity=".08"/>' : '') +
        '<polyline points="' + pts + '" fill="none" stroke="' + s.color + '" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>' + dots;
    }).join('');
    var labels = (opts.labels || []).map(function(l, i){
      if (opts.labels.length > 8 && i % 2) return '';
      return '<text x="' + X(i).toFixed(1) + '" y="' + (h - 4) + '" font-size="8.5" fill="var(--muted)" text-anchor="middle">' + esc(l) + '</text>';
    }).join('');
    return '<svg class="chart" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="' + esc(opts.label || 'График') + '">' + grid.join('') + lines + labels + '</svg>';
  }

  function hbars(rows){
    return '<div class="bars">' + rows.map(function(r){
      return '<div class="bar-row"><span>' + esc(r.label) + '</span><span class="track"><span class="fill ' + (r.cls || '') + '" style="width:' + Math.min(100, Math.round(r.value / r.max * 100)) + '%"></span></span><b>' + r.value + '</b></div>';
    }).join('') + '</div>';
  }

  /* ── HTML страниц ───────────────────────────────────────────────── */
  function pageHtml(){
    if (state.page === 'inbox') return inboxHtml();
    if (state.page === 'dashboard') return dashboardHtml();
    if (state.page === 'metrics') return metricsHtml();
    if (state.page === 'work') return workHtml();
    if (state.page === 'priorities') return prioritiesHtml();
    if (state.page === 'roadmap') return roadmapHtml();
    if (state.page === 'epochs') return epochsHtml();
    if (state.page === 'settings') return settingsHtml();
    return '';
  }

  function inboxHtml(){
    var open = INBOX.filter(function(x){ return inboxStatus(x) === 'new'; });
    var list = INBOX.filter(function(x){
      var s = inboxStatus(x);
      if (state.inboxFilter === 'open' && s !== 'new') return false;
      if (state.inboxFilter !== 'all' && state.inboxFilter !== 'open' && x.type !== state.inboxFilter) return false;
      if (state.query && (x.title + ' ' + x.text).toLowerCase().indexOf(state.query) === -1) return false;
      return true;
    });
    var tab = function(id, label){
      return '<button class="tab" type="button" data-tab="' + id + '" aria-pressed="' + (state.inboxFilter === id) + '">' + label + '</button>';
    };
    var countType = function(t){ return INBOX.filter(function(x){ return x.type === t && inboxStatus(x) === 'new'; }).length; };
    var cards = list.length ? '<div class="ib-grid">' + list.map(function(x){
      var s = inboxStatus(x);
      var actions = '<button class="btn" type="button" data-ib-open="' + x.id + '">Открыть</button>' + (s === 'new' ?
        '<button class="btn primary" type="button" data-ib="work" data-id="' + x.id + '">Взять в работу</button>' +
        '<button class="btn" type="button" data-ib="queue" data-id="' + x.id + '">В очередь</button>' +
        '<button class="btn" type="button" data-ib="later" data-id="' + x.id + '">Потом</button>' +
        '<button class="btn" type="button" data-ib="reject" data-id="' + x.id + '">Отклонить</button>' :
        '<span style="font-size:12px;color:var(--muted)">' + esc(IB_STATUS[s] || s) + ' · можно вернуть кнопкой «Очередь»</span>' +
        (s === 'reject' ? '<button class="btn" type="button" data-ib="queue" data-id="' + x.id + '">В очередь</button>' : ''));
      return '<article class="ib-card" data-ib-card="' + x.id + '" data-ib-open="' + x.id + '">' +
        '<div class="ib-top"><span class="badge-p ' + (x.sev === 'critical' ? 'urgent' : x.sev === 'high' ? 'high' : x.sev === 'low' ? 'low' : 'medium') + '">' + esc(IB_TYPES[x.type]) + '</span>' +
        '<span class="badge-p low">' + esc(prodName(x.product)) + '</span>' +
        '<span class="ib-status">' + esc(IB_STATUS[s] || s) + ' · ' + esc(x.at) + '</span></div>' +
        '<h3>' + esc(x.title) + '</h3><p>' + esc(x.text) + '</p>' +
        '<div style="font-size:11.5px;color:var(--muted)">от: ' + esc(x.from) + ' · ' + esc(SEV_LABEL[x.sev] || x.sev) + ' · ' + esc(URG_LABEL[x.urg] || x.urg) + '</div>' +
        '<div class="ib-actions">' + actions + '</div></article>';
    }).join('') + '</div>' : '<div class="pcard"><div class="empty">Под этот фильтр ничего не попало.</div></div>';

    return '<div class="page-hero"><div><h2>Входящие задачи и идеи</h2>' +
      '<p>Всё, что пришло в консоль: алерты мониторинга, идеи, баги и задачи. Отсюда пункт уходит в работу, в общую очередь или отклоняется — исход виден в фильтрах.</p></div>' +
      '<div class="sp"><button class="btn primary" type="button" data-compose>Поставить задачу</button></div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Ждут разбора</div><div class="v">' + open.length + '<small>из ' + INBOX.length + '</small></div><div class="d"><span class="up">новые за 24 ч: ' + INBOX.filter(function(x){ return /ч|сейчас|41/.test(x.at) && inboxStatus(x) === 'new'; }).length + '</span></div></div>' +
        '<div class="kpi"><div class="k">Идеи</div><div class="v">' + countType('idea') + '<small>новых</small></div><div class="d">ждём решения владельца</div></div>' +
        '<div class="kpi"><div class="k">Ошибки</div><div class="v">' + countType('bug') + '<small>новых</small></div><div class="d">из них с алертом: ' + countType('alert') + '</div></div>' +
        '<div class="kpi"><div class="k">Задачи</div><div class="v">' + countType('task') + '<small>новых</small></div><div class="d">плановые проверки</div></div>' +
      '</div>' +
      '<div class="tabs">' +
        tab('all', 'Все · ' + INBOX.length) + tab('open', 'Ждут разбора · ' + open.length) +
        tab('idea', '💡 Идеи · ' + countType('idea')) + tab('bug', '🐞 Ошибки · ' + countType('bug')) +
        tab('task', '📝 Задачи · ' + countType('task')) + tab('alert', '🚨 Алерты · ' + countType('alert')) +
      '</div>' + cards +
      '<div class="dgrid"><div class="pcard"><h3>Откуда приходят входящие</h3><p class="sub">Источники и правило: ничего не теряется, у каждого пункта есть исход.</p>' +
        '<table class="tbl"><thead><tr><th>Источник</th><th>Что приносит</th><th class="num">За сутки</th></tr></thead><tbody>' +
        '<tr><td>Мониторинг</td><td>алерты контейнеров, сертификатов, рестартов</td><td class="num">2</td></tr>' +
        '<tr><td>Агенты и контроль</td><td>идеи и follow-up после сессий</td><td class="num">4</td></tr>' +
        '<tr><td>Владелец</td><td>задачи кнопкой «Поставить задачу»</td><td class="num">1</td></tr>' +
        '<tr><td>Шаблоны проверок</td><td>плановые пункты «проверить руками»</td><td class="num">1</td></tr></tbody></table></div>' +
        '<div class="pcard"><h3>Как разбирать входящие</h3><p class="sub">Порядок для ролей и агентов.</p>' +
        '<div class="set-row2"><span>Срочно + критично<small>сразу в работу, владельцу — уведомление</small></span><span class="badge-p urgent">в работу</span></div>' +
        '<div class="set-row2"><span>Идея без срока<small>накапливается в очереди идей, раз в неделю смотрим</small></span><span class="badge-p medium">в очередь</span></div>' +
        '<div class="set-row2"><span>Плановое<small>уходит в «Потом» с датой возврата</small></span><span class="badge-p low">потом</span></div>' +
        '<div class="set-row2"><span>Дубль или неактуально<small>отклоняется с причиной, не удаляется</small></span><span class="badge-p low">отклонить</span></div></div></div>';
  }

  function dashboardHtml(){
    var open = openAll();
    var byKind = {}; OPEN_KINDS.forEach(function(k){ byKind[k] = open.filter(function(it){ return it.kind === k; }).length; });
    var maxKind = Math.max.apply(null, KINDS.map(function(k){ return byKind[k.id] || 0; })) || 1;
    var flow = svgLines([
      { vals:[4,3,5,4,6,5,3,7,4,6,5,4,6,5], color:'var(--accent)', area:true },
      { vals:[3,2,4,1,5,3,4,6,5,4,7,3,4,5], color:'var(--done)' }
    ], { labels:['14.12','15.12','16.12','17.12','18.12','19.12','20.12','21.12','22.12','23.12','24.12','25.12','26.12','27.12'], label:'Поток задач за 14 дней' });
    return '<div class="page-hero"><div><h2>Дашборд очереди</h2>' +
      '<p>Сводка по всей очереди: сколько открыто, что ждёт ответа владельца, как идёт поток и что требует внимания прямо сейчас.</p></div>' +
      '<div class="sp"><button class="btn" type="button" data-nav-jump="metrics">Метрики и графики</button><button class="btn" type="button" data-nav-jump="roadmap">Роудмап</button></div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Открыто в очереди</div><div class="v">' + open.length + '<small>пунктов</small></div><div class="d"><span class="down">+3 к вчера</span></div></div>' +
        '<div class="kpi"><div class="k">Ждут ответа владельца</div><div class="v">' + open.filter(function(it){ return it.kind === 'decision' || it.kind === 'inbox'; }).length + '<small>решения</small></div><div class="d">среднее ожидание 2 ч 40 м</div></div>' +
        '<div class="kpi"><div class="k">В работе у агентов</div><div class="v">7<small>сессий</small></div><div class="d"><span class="up">4 закрылись за час</span></div></div>' +
        '<div class="kpi"><div class="k">Закрыто за неделю</div><div class="v">18<small>пунктов</small></div><div class="d"><span class="up">+12% к прошлой</span></div></div>' +
        '<div class="kpi"><div class="k">Среднее время ответа</div><div class="v">3,2<small>ч</small></div><div class="d"><span class="up">−25 мин</span></div></div>' +
        '<div class="kpi"><div class="k">Аптайм сервисов</div><div class="v">99,4<small>%</small></div><div class="d">2 инцидента за месяц</div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Поток задач, 14 дней</h3><p class="sub">Поступило и закрыто. Пунктир — средняя за период.</p>' + flow +
          '<div class="legend"><span><i></i>поступило</span><span><i class="g"></i>закрыто</span></div></div>' +
        '<div class="pcard"><h3>Очередь по типам</h3><p class="sub">Сколько открытых пунктов в каждом разделе.</p>' +
          hbars(KINDS.map(function(k){ return { label: k.label, value: byKind[k.id] || 0, max: maxKind, cls: k.id === 'decision' ? '' : k.id === 'merge' ? 'g' : k.id === 'server' ? 'o' : k.id === 'check' ? 'r' : '' }; })) +
          '<div class="legend"><span><i></i>решения</span><span><i class="g"></i>мёржи</span><span><i class="o"></i>сервер</span><span><i class="r"></i>проверки</span></div></div>' +
      '</div>' +
      '<div class="dgrid3">' +
        '<div class="pcard"><h3>По продуктам</h3><p class="sub">Открытые пункты и доля месяца.</p>' +
          hbars(PRODUCTS.map(function(p, i){
            var n = open.filter(function(it){ return it.product === p.id; }).length;
            return { label: p.name, value: n, max: Math.max(1, open.length), cls: ['', 'g', 'o'][i % 3] };
          })) + '</div>' +
        '<div class="pcard"><h3>Требует внимания</h3><p class="sub">Просрочки и блокеры.</p>' +
          '<div class="set-row2"><span>Решение по очереди MCP-хаба<small>ждёт 2 ч · важность высокая</small></span><span class="badge-p high">решение</span></div>' +
          '<div class="set-row2"><span>Алерт deploy-contabo<small>2 рестарта за 10 минут</small></span><span class="badge-p urgent">срочно</span></div>' +
          '<div class="set-row2"><span>Проверка липкой шапки на iPhone<small>ждёт счётчик 1 ч</small></span><span class="badge-p medium">проверить</span></div>' +
          '<div class="set-row2"><span>Мёрж hr_helper-v2#8426<small>CI зелёный, ревью без замечаний</small></span><span class="badge-p high">мёрж</span></div></div>' +
        '<div class="pcard"><h3>Последние события</h3><p class="sub">Что происходило в очереди.</p>' +
          '<table class="tbl"><tbody>' +
          '<tr><td>12:15</td><td>Деплой консоли завершён</td></tr>' +
          '<tr><td>11:48</td><td>Агент закрыл OPSP-31, запись в DONE</td></tr>' +
          '<tr><td>11:02</td><td>Прототип «Пульт» опубликован в раздаче</td></tr>' +
          '<tr><td>10:30</td><td>Владелец одобрил мёрж #8426</td></tr>' +
          '<tr><td>09:41</td><td>Алерт: deploy-contabo, 2 рестарта</td></tr></tbody></table></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Пульс по дням недели</h3><p class="sub">Когда владелец чаще всего отвечает — видно, куда ставить дайджест.</p>' +
          hbars([['Пн','20'],['Вт','26'],['Ср','22'],['Чт','30'],['Пт','34'],['Сб','9'],['Вс','6']].map(function(x, i){
            return { label: x[0], value: +x[1], max: 34, cls: i === 4 ? '' : i < 4 ? 'g' : 'o' };
          })) + '</div>' +
        '<div class="pcard"><h3>Состав очереди</h3><p class="sub">Открытые пункты по типам.</p>' +
          donutHtml(KINDS.map(function(k, i){ return { label: k.label, value: byKind[k.id] || 0, color: ['var(--accent)','var(--done)','var(--deploy)','var(--warn)','#8b5cf6'][i % 5] }; }).filter(function(p){ return p.value > 0; }), 'открытых') + '</div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Когда приходит работа</h3><p class="sub">Плотность событий по дням недели и двум часам.</p>' + heatmapHtml() + '</div>' +
        '<div class="pcard"><h3>Стоимость сессий за неделю</h3><p class="sub">Демо-оценка по ролям, часы агентов.</p>' + stackHtml(roleWorkRows(), ROLE_LEGEND) + '</div>' +
      '</div>';
  }

  var OPEN_KINDS = KINDS.map(function(k){ return k.id; });

  function metricsHtml(){
    var per = state.metricsPeriod;
    var days = per === '7' ? ['21.12','22.12','23.12','24.12','25.12','26.12','27.12'] :
               per === '30' ? ['28.11','01.12','04.12','07.12','10.12','13.12','16.12','19.12','22.12','25.12','27.12'] :
               ['14.12','15.12','16.12','17.12','18.12','19.12','20.12','21.12','22.12','23.12','24.12','25.12','26.12','27.12'];
    var flow = per === '7' ? [4,3,5,6,4,7,5] : per === '30' ? [3,4,3,5,6,4,5,4,6,5,4] : [4,3,5,4,6,5,3,7,4,6,5,4,6,5];
    var closed = per === '7' ? [3,2,4,5,3,6,4] : per === '30' ? [3,3,2,4,5,3,4,4,5,5,4] : [3,2,4,1,5,3,4,6,5,4,7,3,4,5];
    var resp = per === '7' ? [2.4,2.8,2.1,3.0,2.6,1.9,2.2] : per === '30' ? [3.4,3.1,2.9,3.0,2.6,2.8,2.4,2.5,2.2,2.4,2.2] : [3.8,3.4,3.1,3.6,3.0,2.8,2.6,3.1,2.4,2.7,2.2,2.5,2.3,2.2];
    var sessions = per === '7' ? [6,7,5,8,6,9,7] : per === '30' ? [5,6,7,5,6,5,7,6,7,6,7] : [5,6,7,6,8,7,6,9,8,7,10,8,7,8];
    var deploys = per === '7' ? [2,1,3,2,4,2,3] : per === '30' ? [1,2,1,2,3,1,2,2,2,1,2] : [1,2,1,2,3,1,2,3,2,2,4,2,2,3];
    var periodTabs = [['7','7 дней'],['14','14 дней'],['30','30 дней']].map(function(x){
      return '<button class="tab" type="button" data-period="' + x[0] + '" aria-pressed="' + (per === x[0]) + '">' + x[1] + '</button>';
    }).join('');
    return '<div class="page-hero"><div><h2>Метрики и графики</h2>' +
      '<p>Динамика очереди и конвейера: поток задач, время ответа владельца, работа агентов и деплои. Переключите период — графики перестроятся.</p></div>' +
      '<div class="sp"><div class="tabs">' + periodTabs + '</div></div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Поступило за период</div><div class="v">' + flow.reduce(function(a, b){ return a + b; }, 0) + '<small>пунктов</small></div><div class="d"><span class="up">в среднем ' + (flow.reduce(function(a, b){ return a + b; }, 0) / flow.length).toFixed(1) + ' в день</span></div></div>' +
        '<div class="kpi"><div class="k">Закрыто за период</div><div class="v">' + closed.reduce(function(a, b){ return a + b; }, 0) + '<small>пунктов</small></div><div class="d"><span class="up">' + Math.round(closed.reduce(function(a, b){ return a + b; }, 0) / flow.reduce(function(a, b){ return a + b; }, 0) * 100) + '% от поступивших</span></div></div>' +
        '<div class="kpi"><div class="k">Среднее время ответа</div><div class="v">' + (resp.reduce(function(a, b){ return a + b; }, 0) / resp.length).toFixed(1) + '<small>ч</small></div><div class="d"><span class="up">цель ≤ 4 ч</span></div></div>' +
        '<div class="kpi"><div class="k">Часов работы агентов</div><div class="v">' + sessions.reduce(function(a, b){ return a + b; }, 0) + '<small>ч</small></div><div class="d">' + sessions.reduce(function(a, b){ return a + b; }, 0) + ' сессий</div></div>' +
        '<div class="kpi"><div class="k">Деплоев</div><div class="v">' + deploys.reduce(function(a, b){ return a + b; }, 0) + '<small>за период</small></div><div class="d"><span class="up">0 откатов</span></div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Поток: поступило и закрыто</h3><p class="sub">По всей очереди, ' + esc(per) + ' дней.</p>' + svgLines([
          { vals: flow, color:'var(--accent)', area:true }, { vals: closed, color:'var(--done)' }
        ], { labels: ['','','','','','',''], label:'Поток задач' }) + '<div class="legend"><span><i></i>поступило</span><span><i class="g"></i>закрыто</span></div></div>' +
        '<div class="pcard"><h3>Время ответа владельца</h3><p class="sub">Часы от постановки до ответа, по дням.</p>' + svgLines([
          { vals: resp, color:'var(--deploy)', area:true }
        ], { labels: ['','','','','','',''], label:'Время ответа владельца' }) + '<div class="legend"><span><i class="o"></i>часы</span><span>цель ≤ 4 ч</span></div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Часы работы агентов</h3><p class="sub">Сессии по дням: растёт — значит конвейер загружен.</p>' + svgLines([
          { vals: sessions, color:'var(--accent)', area:true }
        ], { labels: ['','','','','','',''], label:'Часы работы агентов' }) + '</div>' +
        '<div class="pcard"><h3>Деплои по дням</h3><p class="sub">Релизы консоли и бэкенда.</p>' + svgLines([
          { vals: deploys, color:'var(--warn)', area:true }
        ], { labels: ['','','','','','',''], label:'Деплои' }) + '</div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Метрики по продуктам</h3><p class="sub">Открытые пункты, закрытые за неделю и среднее время ответа.</p>' +
          '<table class="tbl"><thead><tr><th>Продукт</th><th class="num">Открыто</th><th class="num">Закрыто</th><th class="num">Ответ</th><th class="num">Просрочено</th></tr></thead><tbody>' +
          '<tr><td>' + esc(prodName('hr')) + '</td><td class="num">6</td><td class="num">9</td><td class="num">2,8 ч</td><td class="num">1</td></tr>' +
          '<tr><td>' + esc(prodName('tai')) + '</td><td class="num">4</td><td class="num">7</td><td class="num">3,6 ч</td><td class="num">0</td></tr>' +
          '<tr><td>' + esc(prodName('lav')) + '</td><td class="num">1</td><td class="num">2</td><td class="num">4,1 ч</td><td class="num">0</td></tr></tbody></table></div>' +
        '<div class="pcard"><h3>Скорость конвейера</h3><p class="sub">Среднее время этапов за ' + esc(per) + ' дней.</p>' +
          hbars([
            { label:'PR → CI зелёный', value:18, max:60, cls:'' },
            { label:'CI → ревью', value:26, max:60, cls:'g' },
            { label:'Ревью → мёрж', value:44, max:60, cls:'o' },
            { label:'Мёрж → деплой', value:32, max:60, cls:'r' }
          ]) + '<div class="legend"><span>минуты, среднее по 12 PR</span></div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Закрыто по продуктам</h3><p class="sub">Доля продуктов в закрытых пунктах за период.</p>' +
          donutHtml([{ label:'hr_helper-v2', value:9, color:'var(--accent)' }, { label:'tAIBE', value:7, color:'var(--done)' }, { label:'Lavaeon', value:2, color:'var(--deploy)' }], 'закрыто') + '</div>' +
        '<div class="pcard"><h3>Накопительный итог закрытых</h3><p class="sub">Сколько закрыто с начала периода.</p>' +
          svgLines([{ vals: cumulative(closed), color:'var(--done)', area:true }], { labels: ['','','','','','',''], label:'Накопительный итог закрытых' }) +
          '<div class="legend"><span><i class="g"></i>накопительно</span></div></div>' +
      '</div>' +
      '<div class="pcard"><h3>Часы агентов по ролям</h3><p class="sub">Где заняты роли за период, часы.</p>' + stackHtml(roleWorkRows(), ROLE_LEGEND) + '</div>';
  }

  function prioOf(it){
    var pc = LIVE.checks[it.id] || {};
    if (pc.priority && PRIO_LABEL[pc.priority]) return pc.priority;
    if (it.kind === 'decision') return 'urgent';
    if (it.kind === 'inbox' || it.kind === 'merge') return 'high';
    if (it.kind === 'server') return 'medium';
    return 'low';
  }

  function prioList(){
    var items = openAll().slice();
    var order = state.prioMode === 'manual' ? (state.prioOrder || []) : [];
    items.sort(function(a, b){
      var ia = order.indexOf(a.id), ib = order.indexOf(b.id);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      var pa = PRIO_ORDER.indexOf(prioOf(a)), pb = PRIO_ORDER.indexOf(prioOf(b));
      return pa - pb || (a.ord || 0) - (b.ord || 0);
    });
    return items;
  }

  function prioritiesHtml(){
    var list = prioList();
    var counts = {};
    PRIO_ORDER.forEach(function(p){ counts[p] = openAll().filter(function(it){ return prioOf(it) === p; }).length; });
    return '<div class="page-hero"><div><h2>Управление приоритетами</h2>' +
      '<p>Ручной порядок разбора и важность каждого открытого пункта. Срочность можно менять прямо в строке; стрелки двигают пункт в очереди.</p></div>' +
      '<div class="sp"><div class="seg2">' +
        '<button type="button" data-prio-mode="manual" aria-pressed="' + (state.prioMode !== 'auto') + '">Вручную</button>' +
        '<button type="button" data-prio-mode="auto" aria-pressed="' + (state.prioMode === 'auto') + '">По важности</button>' +
      '</div><button class="btn" type="button" data-prio-auto>Сбросить ручной порядок</button></div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Срочно</div><div class="v">' + counts.urgent + '<small>пунктов</small></div><div class="d">разбирать первыми</div></div>' +
        '<div class="kpi"><div class="k">Высокий</div><div class="v">' + counts.high + '<small>пунктов</small></div><div class="d">в пределах дня</div></div>' +
        '<div class="kpi"><div class="k">Средний</div><div class="v">' + counts.medium + '<small>пунктов</small></div><div class="d">в пределах недели</div></div>' +
        '<div class="kpi"><div class="k">Низкий</div><div class="v">' + counts.low + '<small>пунктов</small></div><div class="d">когда будет время</div></div>' +
      '</div>' +
      '<div class="pcard" style="padding:0"><div style="padding:14px 16px 6px"><h3>Очередь разбора</h3><p class="sub">Порядок влияет на то, какой пункт владелец видит первым.</p></div>' +
      (list.length ? list.map(function(it, i){
        return '<div class="prio-row" data-prio-row="' + it.id + '"><span class="ord">' + (i + 1) + '</span>' +
          '<span class="ttl">' + esc(it.title) + '</span>' +
          '<select data-prio="' + it.id + '" aria-label="Важность">' +
            PRIO_ORDER.map(function(p){ return '<option value="' + p + '"' + (prioOf(it) === p ? ' selected' : '') + '>' + PRIO_LABEL[p] + '</option>'; }).join('') +
          '</select>' +
          '<span class="mv"><button type="button" data-mv="up" data-id="' + it.id + '" title="Выше" aria-label="Выше">↑</button><button type="button" data-mv="down" data-id="' + it.id + '" title="Ниже" aria-label="Ниже">↓</button></span></div>';
      }).join('') : '<div class="empty" style="padding:16px">Открытых пунктов нет.</div>') + '</div>' +
      '<div class="dgrid"><div class="pcard"><h3>Правила важности</h3><p class="sub">Как пункту назначается приоритет по умолчанию.</p>' +
        '<div class="set-row2"><span>Решение или входящее с критичным алертом<small>срочно — уведомление владельцу сразу</small></span><span class="badge-p urgent">срочно</span></div>' +
        '<div class="set-row2"><span>Мёрж и входящее с идеей<small>высокий — разбираем в тот же день</small></span><span class="badge-p high">высокий</span></div>' +
        '<div class="set-row2"><span>Серверные работы и плановые проверки<small>средний — в пределах недели</small></span><span class="badge-p medium">средний</span></div>' +
        '<div class="set-row2"><span>Ручные проверки без срока<small>низкий — когда будет время</small></span><span class="badge-p low">низкий</span></div></div>' +
        '<div class="pcard"><h3>Как менять порядок</h3><p class="sub">Подсказка для владельца.</p>' +
        '<div class="set-row2"><span>Важность в строке<small>выберите значение в списке справа</small></span><span class="badge-p medium">select</span></div>' +
        '<div class="set-row2"><span>Стрелки ↑ ↓<small>переставляют пункт, порядок сохраняется</small></span><span class="badge-p medium">вручную</span></div>' +
        '<div class="set-row2"><span>«Сбросить ручной порядок»<small>вернуть сортировку по важности</small></span><span class="badge-p low">сброс</span></div></div></div>';
  }

  function roadmapHtml(){
    var bars = ROADMAP.map(function(r){
      var left = (r.start / 8 * 100).toFixed(2), width = (r.len / 8 * 100).toFixed(2), prog = Math.round(r.prog * 100);
      return '<div class="g2-row"><div class="name">' + esc(r.name) + '<small>' + esc(r.sub) + '</small></div>' +
        '<div class="g2-track"><div class="g2-bar ' + (r.color || '') + '" style="left:' + left + '%;width:' + width + '%"><span class="prog" style="width:' + prog + '%"></span><span>' + esc(r.tag) + '</span></div>' +
        '<div class="g2-today" style="left:62%"></div></div></div>';
    }).join('');
    return '<div class="page-hero"><div><h2>Роудмап, планы и Гант</h2>' +
      '<p>Куда движется продукт: направления, сроки и прогресс. Внизу — план на ближайшие недели и контрольные точки.</p></div>' +
      '<div class="sp"><button class="btn" type="button" data-nav-jump="priorities">Приоритеты</button><button class="btn" type="button" data-nav-jump="dashboard">Дашборд</button></div></div>' +
      '<div class="gantt-wrap"><div class="g2">' +
        '<div class="g2-head"><span>Направление</span><div class="g2-weeks">' + WEEK_LABELS.map(function(w){ return '<span>' + w + '</span>'; }).join('') + '</div></div>' +
        bars +
      '</div></div>' +
      '<div class="legend" style="margin-top:-4px"><span><i></i>в работе</span><span><i class="g"></i>идет по плану</span><span><i class="o"></i>ждёт решения</span><span><i class="r"></i>риск</span><span>вертикальная линия — сегодня</span></div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>План на ближайшие недели</h3><p class="sub">Что делаем и что уже закрыто.</p>' +
          '<table class="tbl"><thead><tr><th>Неделя</th><th>Главная цель</th><th class="num">Прогресс</th></tr></thead><tbody>' +
          '<tr><td>23.11</td><td>Прототип «Пульт»: все разделы очереди в одном окне</td><td class="num">100%</td></tr>' +
          '<tr><td>30.11</td><td>Входящие и приоритеты в консоли</td><td class="num">80%</td></tr>' +
          '<tr><td>07.12</td><td>Метрики и графики на реальных данных</td><td class="num">60%</td></tr>' +
          '<tr><td>14.12</td><td>Роудмап и Гант с фазами проектов</td><td class="num">45%</td></tr>' +
          '<tr><td>21.12</td><td>Настройки «Пульта» и экспорт настроек</td><td class="num">30%</td></tr>' +
          '<tr><td>28.12</td><td>Закрытие года: ноль открытых долгов</td><td class="num">10%</td></tr></tbody></table></div>' +
        '<div class="pcard"><h3>Контрольные точки</h3><p class="sub">Дедлайны и их статус.</p>' +
          '<table class="tbl"><thead><tr><th>Дата</th><th>Событие</th><th>Статус</th></tr></thead><tbody>' +
          MILESTONES.map(function(m){ return '<tr><td class="num">' + esc(m.date) + '</td><td>' + esc(m.name) + '</td><td><span class="badge-p ' + (m.status === 'в работе' ? 'medium' : 'low') + '">' + esc(m.status) + '</span></td></tr>'; }).join('') +
          '</tbody></table></div>' +
      '</div>' +
      '<div class="dgrid3">' +
        '<div class="pcard"><h3>Итоги декабря</h3><p class="sub">Что закрыли в этом месяце.</p><p style="font-size:12.5px;line-height:1.55;margin:0">Очередь задач перенесена в «Пульт», прототипы отдаются из раздачи консоли, CI зелёный, закрыто 18 пунктов.</p></div>' +
        '<div class="pcard"><h3>Цели января</h3><p class="sub">Куда смотрим в следующем месяце.</p><p style="font-size:12.5px;line-height:1.55;margin:0">Приоритеты и входящие на реальных данных, VPN-профили для команды, первые вакансии в ATS.</p></div>' +
        '<div class="pcard"><h3>Риски</h3><p class="sub">Что может сдвинуть сроки.</p><p style="font-size:12.5px;line-height:1.55;margin:0">Зависимость от ручного обновления прод-образа, ключи провайдеров ИИ на проде и доступ к WireGuard.</p></div>' +
      '</div>';
  }

  function settingsHtml(){
    var seg = function(set, val, opts){
      return '<div class="seg2">' + opts.map(function(o){
        return '<button type="button" data-set="' + set + '" data-val="' + o[0] + '" aria-pressed="' + (state[set] === o[0]) + '">' + o[1] + '</button>';
      }).join('') + '</div>';
    };
    return '<div class="page-hero"><div><h2>Настройки</h2>' +
      '<p>Всё, что влияет на вид и поведение «Пульта». Настройки сохраняются между сессиями — их можно выгрузить и перенести.</p></div>' +
      '<div class="sp"><button class="btn" type="button" data-export>Выгрузить настройки</button><button class="btn" type="button" data-reset>Сбросить</button></div></div>' +
      '<div class="setting-grid">' +
        '<div class="pcard"><h3>Внешний вид</h3><p class="sub">Тема и плотность списков.</p>' +
          '<div class="set-row2"><span>Тема<small>«авто» следует теме системы</small></span>' + seg('theme', state.theme, [['auto','Авто'],['light','Светлая'],['dark','Тёмная']]) + '</div>' +
          '<div class="set-row2"><span>Плотность<small>компактная ужимает отступы в строках</small></span>' + seg('density', state.density, [['comfortable','Обычная'],['compact','Компактная']]) + '</div>' +
        '</div>' +
        '<div class="pcard"><h3>Очередь задач</h3><p class="sub">Раскладка страницы очереди.</p>' +
          '<div class="set-row2"><span>Вид<small>«список + деталь» или одна лента</small></span>' + seg('view', state.view, [['split','Список + деталь'],['feed','Одна лента']]) + '</div>' +
          '<div class="set-row2"><span>Колонки<small>где стоит список</small></span>' + seg('layout', state.layout, [['list-left','Список слева'],['list-right','Деталь слева'],['single','Один столбец']]) + '</div>' +
          '<div class="set-row2"><span>Отчёты<small>колонка «Ход работ»</small></span>' + seg('reports', state.reports, [['off','Скрыть'],['left','Слева'],['right','Справа']]) + '</div>' +
          '<div class="set-row2"><span>Порядок<small>по разделам или одной очередью</small></span>' + seg('order', state.order, [['sections','По разделам'],['queue','Одной очередью']]) + '</div>' +
          '<div class="set-row2"><span>Ожидающие пункты<small>показывать отложенные до даты</small></span><label><input type="checkbox" data-toggle="showWaiting"' + (state.showWaiting ? ' checked' : '') + '> показывать</label></div>' +
        '</div>' +
        '<div class="pcard"><h3>По умолчанию</h3><p class="sub">Для новых пунктов и уведомлений.</p>' +
          '<div class="set-row2"><span>Продукт<small>кнопка «Поставить задачу»</small></span><select data-set="defaultProduct">' + PRODUCTS.map(function(p){ return '<option value="' + p.id + '"' + (state.defaultProduct === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') + '</select></div>' +
          '<div class="set-row2"><span>Звук уведомлений<small>короткий сигнал на новое событие</small></span><label><input type="checkbox" data-toggle="sound"' + (state.sound ? ' checked' : '') + '> включён</label></div>' +
          '<div class="set-row2"><span>Видимые продукты<small>фильтр в шапке</small></span><span style="font-size:12px;color:var(--muted)">' + esc(state.products.map(prodName).join(', ')) + '</span></div>' +
        '</div>' +
        '<div class="pcard"><h3>Отчёты и данные</h3><p class="sub">Демонстрационные данные прототипа.</p>' +
          '<div class="set-row2"><span>Объём очереди<small>открытых пунктов</small></span><span>' + openAll().length + '</span></div>' +
          '<div class="set-row2"><span>Входящие<small>всего / ждут разбора</small></span><span>' + INBOX.length + ' / ' + INBOX.filter(function(x){ return inboxStatus(x) === 'new'; }).length + '</span></div>' +
          '<div class="set-row2"><span>Прототип<small>данные живут в localStorage браузера</small></span><span class="badge-p medium">v1.9</span></div>' +
        '</div>' +
      '</div>';
  }

  /* ── действия на страницах ──────────────────────────────────────── */
  function bindPage(){
    var pageEl = document.getElementById('page');
    pageEl.querySelectorAll('[data-nav-jump]').forEach(function(b){
      b.addEventListener('click', function(){ state.page = b.dataset.navJump; save(); renderAll(); try { window.scrollTo(0, 0); } catch(e){} });
    });
    pageEl.querySelectorAll('[data-compose]').forEach(function(b){
      b.addEventListener('click', function(){ openDlg('compose'); });
    });
    pageEl.querySelectorAll('[data-tab]').forEach(function(b){
      b.addEventListener('click', function(){ state.inboxFilter = b.dataset.tab; save(); renderAll(); });
    });
    pageEl.querySelectorAll('[data-range-preset]').forEach(function(b){
      b.addEventListener('click', function(){
        var v = b.dataset.rangePreset;
        if (v === 'custom') return;
        state.metricsRange = { preset: v, from: '', to: '' };
        state.metricsPeriod = v;
        save(); renderAll();
      });
    });
    pageEl.querySelectorAll('[data-range-apply]').forEach(function(b){
      b.addEventListener('click', function(){
        var bar = b.closest('.range-bar');
        if (!bar) return;
        var fromEl = bar.querySelector('[data-range-from]'), toEl = bar.querySelector('[data-range-to]');
        var from = fromEl ? fromEl.value : '', to = toEl ? toEl.value : '';
        if (!from || !to) { toast('Укажите обе даты периода', { kind: 'warn' }); return; }
        if (from > to) { toast('Дата «с» должна быть не позже «по»', { kind: 'warn' }); return; }
        var d1 = parseYmd(from), d2 = parseYmd(to);
        if (!d1 || !d2) { toast('Неверная дата', { kind: 'warn' }); return; }
        if ((d2 - d1) / DAY > 366) { toast('Слишком длинный период — не больше года', { kind: 'warn' }); return; }
        state.metricsRange = { preset: 'custom', from: from, to: to };
        state.metricsPeriod = 'custom';
        save(); renderAll();
      });
    });
    pageEl.querySelectorAll('[data-prio]').forEach(function(sel){
      sel.addEventListener('change', function(){
        var pit = ITEMS.filter(function (x) { return x.id === sel.dataset.prio; })[0];
        if (!pit) return;
        saveChecks(pit, { priority: sel.value, at: new Date().toISOString() }, 'Важность: ' + PRIO_LABEL[sel.value]);
      });
    });
    pageEl.querySelectorAll('[data-mv]').forEach(function(b){
      b.addEventListener('click', function(){
        var list = prioList().map(function(x){ return x.id; });
        var i = list.indexOf(b.dataset.id); if (i === -1) return;
        var j = b.dataset.mv === 'up' ? i - 1 : i + 1;
        if (j < 0 || j >= list.length) return;
        var tmp = list[i]; list[i] = list[j]; list[j] = tmp;
        state.prioOrder = list; state.prioMode = 'manual'; save(); renderAll();
      });
    });
    pageEl.querySelectorAll('[data-prio-mode]').forEach(function(b){
      b.addEventListener('click', function(){ state.prioMode = b.dataset.prioMode; save(); renderAll(); });
    });
    pageEl.querySelectorAll('[data-prio-auto]').forEach(function(b){
      b.addEventListener('click', function(){ state.prioOrder = []; state.prioMode = 'auto'; save(); renderAll(); toast('Порядок сброшен — сортировка по важности', { kind:'info' }); });
    });
    pageEl.querySelectorAll('[data-set]').forEach(function(b){
      if (b.tagName === 'SELECT'){
        b.addEventListener('change', function(){ state[b.dataset.set] = b.value; save(); renderAll(); });
        return;
      }
      b.addEventListener('click', function(){
        state[b.dataset.set] = b.dataset.val; save();
        if (b.dataset.set === 'theme') applyTheme();
        renderAll();
      });
    });
    pageEl.querySelectorAll('[data-toggle]').forEach(function(cb){
      cb.addEventListener('change', function(){ state[cb.dataset.toggle] = cb.checked; save(); renderAll(); });
    });
    pageEl.querySelectorAll('[data-export]').forEach(function(b){
      b.addEventListener('click', function(){
        var data = JSON.stringify(state, null, 2);
        if (navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(data).catch(function(){}); }
        toast('Настройки скопированы в буфер', { kind:'success', desc:'JSON со всеми параметрами «Пульта»' });
      });
    });
    pageEl.querySelectorAll('[data-reset]').forEach(function(b){
      b.addEventListener('click', function(){
        var keep = { theme: state.theme, page: state.page };
        state = Object.assign({}, DEF, keep);
        state.done = {}; state.inboxStatus = {}; state.prio = {}; state.prioOrder = [];
        state.products = DEF.products.slice(); state.roles = DEF.roles.slice();
        save(); renderAll();
        toast('Настройки сброшены', { kind:'info' });
      });
    });
    pageEl.querySelectorAll('[data-split-status]').forEach(function (sel) {
      sel.addEventListener('change', function () { state.splitStatus = sel.value; save(); renderAll(); });
    });
    pageEl.querySelectorAll('[data-split-cards]').forEach(function (sel) {
      sel.addEventListener('change', function () { state.splitCards = sel.value; save(); renderAll(); });
    });
    var sessBox = pageEl.querySelector('#pult-sess');
    if (sessBox) {
      sessBox.addEventListener('toggle', function () { pultSessSaveOpen(sessBox.open); if (sessBox.open) loadSessions(); });
      if (sessBox.open) loadSessions();
    }
    mountCharts(pageEl);
  }

  function IBTYPE(it){ return it.type === 'bug' ? '🐞 ошибка' : it.type === 'idea' ? '💡 идея' : it.type === 'alert' ? '🚨 алерт' : '📝 задача'; }

  window.addEventListener('hashchange', function(){
    var h = (location.hash || '').replace('#','');
    if (PAGE_KEYS.indexOf(h) !== -1 && h !== state.page){ state.page = h; save(); renderAll(); }
  });
  /* ── эпохи, фазы, версии и дополнительные графики ── */
  var EPOCHS = [];
  var EPOCH_MONTHS = ['Сен','Окт','Ноя','Дек','Янв','Фев','Мар','Апр'];
  var PHASE_RELEASES = [];
  var VERSIONS = [];
  var ROLE_COLORS = { owner:'var(--warn)', control:'var(--accent)', frontend:'var(--done)', backend:'var(--deploy)', devops:'#8b5cf6' };

  function svgColumns(vals, labels, opts){
    opts = opts || {};
    var w = 360, h = 120, padL = 22, padR = 8, padT = 10, padB = 20;
    var all = vals.slice(); if (opts.forecast) all = all.concat(opts.forecast);
    var max = Math.max.apply(null, all) || 1;
    var totalN = vals.length + (opts.forecast ? opts.forecast.length : 0);
    var slot = (w - padL - padR) / Math.max(1, totalN), bw = Math.max(4, slot * 0.58);
    function Y(v){ return h - padB - v * (h - padT - padB) / max; }
    var grid = [];
    for (var g = 0; g <= 3; g++){
      var gy = (padT + g * (h - padT - padB) / 3).toFixed(1);
      grid.push('<line x1="' + padL + '" y1="' + gy + '" x2="' + (w - padR) + '" y2="' + gy + '" stroke="var(--line)" stroke-width="1"/>' +
        '<text x="' + (padL - 4) + '" y="' + (+gy + 3) + '" font-size="8.5" fill="var(--muted)" text-anchor="end">' + Math.round(max * (3 - g) / 3) + '</text>');
    }
    var bars = [];
    vals.forEach(function(v, i){
      var x = padL + i * slot + (slot - bw) / 2, y = Y(v), hh = (h - padB) - y;
      var col = (opts.colors && opts.colors[i]) || opts.color || 'var(--accent)';
      bars.push('<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, hh).toFixed(1) + '" rx="2" fill="' + col + '"/>');
    });
    if (opts.forecast) opts.forecast.forEach(function(v, i){
      var idx = vals.length + i, x = padL + idx * slot + (slot - bw) / 2, y = Y(v), hh = (h - padB) - y;
      bars.push('<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, hh).toFixed(1) + '" rx="2" fill="none" stroke="' + (opts.forecastColor || 'var(--muted)') + '" stroke-width="1.3" stroke-dasharray="3 2"/>');
    });
    var labs = (labels || []).map(function(l, i){
      if ((labels || []).length > 8 && i % 2) return '';
      return '<text x="' + (padL + i * slot + slot / 2).toFixed(1) + '" y="' + (h - 5) + '" font-size="8.5" fill="var(--muted)" text-anchor="middle">' + esc(l) + '</text>';
    }).join('');
    return '<svg class="chart" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="' + esc(opts.label || 'График') + '">' + grid.join('') + bars.join('') + labs + '</svg>';
  }

  function donutHtml(parts, caption){
    var total = parts.reduce(function(a, b){ return a + b.value; }, 0) || 1;
    var r = 48, c = 2 * Math.PI * r, off = 0;
    var segs = parts.map(function(p){
      var len = p.value / total * c;
      var el = '<circle cx="64" cy="64" r="' + r + '" fill="none" stroke="' + p.color + '" stroke-width="14" stroke-dasharray="' + len.toFixed(1) + ' ' + (c - len).toFixed(1) + '" stroke-dashoffset="' + (-off).toFixed(1) + '" transform="rotate(-90 64 64)"/>';
      off += len;
      return el;
    }).join('');
    var svg = '<svg viewBox="0 0 128 128" width="128" height="128" role="img" aria-label="' + esc(caption || 'Диаграмма') + '">' + segs +
      '<text x="64" y="61" text-anchor="middle" font-size="21" font-weight="700" fill="var(--ink)">' + total + '</text>' +
      '<text x="64" y="76" text-anchor="middle" font-size="9" fill="var(--muted)">' + esc(caption || 'всего') + '</text></svg>';
    var leg = '<div class="donut-legend">' + parts.map(function(p){
      return '<div class="dl"><i style="background:' + p.color + '"></i><span>' + esc(p.label) + '</span><b>' + p.value + '</b></div>';
    }).join('') + '</div>';
    return '<div class="donut-wrap">' + svg + leg + '</div>';
  }

  function heatmapHtml(){
    var hours = ['00','02','04','06','08','10','12','14','16','18','20','22'];
    var days = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
    var seed = 17;
    function rnd(){ seed = (seed * 9301 + 49297) % 233280; return seed / 233280; }
    var out = '<div class="heat"><span></span>' + hours.map(function(h){ return '<span class="hh">' + h + '</span>'; }).join('');
    days.forEach(function(d, di){
      out += '<span class="hd">' + d + '</span>';
      hours.forEach(function(h, hi){
        var work = di < 5 && hi >= 4 && hi <= 10;
        var v = work ? (rnd() < 0.2 ? 1 : rnd() < 0.45 ? 2 : rnd() < 0.65 ? 3 : 4) : (rnd() < 0.55 ? 0 : rnd() < 0.6 ? 1 : 2);
        out += '<span class="heat-cell' + (v ? ' h' + v : '') + '" title="' + d + ' ' + h + ':00 — ' + v + ' событий"></span>';
      });
    });
    out += '</div><div class="heat-scale">меньше <i></i><i class="h1"></i><i class="h2"></i><i class="h3"></i><i class="h4"></i> больше</div>';
    return out;
  }

  function stackHtml(rows, legend){
    return '<div class="stack">' + rows.map(function(r){
      var segs = r.segs.map(function(s){
        return '<i style="width:' + (s.value / Math.max(1, r.total) * 100).toFixed(1) + '%;background:' + s.color + '" title="' + esc(s.label) + ': ' + s.value + '"></i>';
      }).join('');
      return '<div class="stack-row"><span>' + esc(r.label) + '</span><span class="stack-track">' + segs + '</span><b style="text-align:right;font-variant-numeric:tabular-nums">' + esc(r.right !== undefined ? r.right : r.total) + '</b></div>';
    }).join('') + '</div>' + (legend ? '<div class="stack-legend">' + legend.map(function(l){ return '<span><i style="background:' + l.color + '"></i>' + esc(l.label) + '</span>'; }).join('') + '</div>' : '');
  }

  function versionRows(){
    return VERSIONS.map(function(v){
      var open = Math.max(0, v.total - v.done);
      return {
        label: v.ver,
        total: v.total,
        right: v.done + '/' + v.total,
        segs: [
          { label:'сделано', value:v.done, color:'var(--done)' },
          { label:'открыто', value:open - v.late, color:'var(--accent)' },
          { label:'просрочено', value:v.late, color:'var(--warn)' }
        ].filter(function(s){ return s.value > 0; })
      };
    });
  }
  var VER_LEGEND = [ { label:'сделано', color:'var(--done)' }, { label:'открыто', color:'var(--accent)' }, { label:'просрочено', color:'var(--warn)' } ];

  var ROLE_LEGEND = [
    { label:'контроль', color:ROLE_COLORS.control }, { label:'фронтенд', color:ROLE_COLORS.frontend },
    { label:'бэкенд', color:ROLE_COLORS.backend }, { label:'DevOps', color:ROLE_COLORS.devops }, { label:'владелец', color:ROLE_COLORS.owner }
  ];
  function roleWorkRows(){
    function row(label, right, a, b, c, d, e){
      return { label: label, total: a + b + c + d + e, right: right, segs: [
        { label:'контроль', value:a, color:ROLE_COLORS.control }, { label:'фронтенд', value:b, color:ROLE_COLORS.frontend },
        { label:'бэкенд', value:c, color:ROLE_COLORS.backend }, { label:'DevOps', value:d, color:ROLE_COLORS.devops },
        { label:'владелец', value:e, color:ROLE_COLORS.owner }
      ].filter(function(x){ return x.value > 0; }) };
    }
    return [row('hr_helper-v2', '62 ч', 18, 14, 12, 10, 8), row('tAIBE', '38 ч', 10, 9, 8, 6, 5), row('Lavaeon', '11 ч', 3, 3, 2, 2, 1)];
  }
  function cumulative(vals){
    var sum = 0;
    return vals.map(function(v){ sum += v; return sum; });
  }

  function workHtml(){
    var weekLabels = ['31.10','07.11','14.11','21.11','28.11','05.12','12.12','19.12'];
    var closedWeeks = [12,15,18,14,20,17,22,19];
    var prWait = [2.4,2.0,1.8,1.6,1.5,1.7,1.4,1.3];
    var plan = [0,2,5,9,14,18,22,26];
    var fact = [0,1,4,7,11,14,17,20];
    var sections = [
      { label:'Очередь', value:10, max:10 },
      { label:'Входящие', value:9, max:10 },
      { label:'Дашборд', value:8, max:10 },
      { label:'Метрики', value:8, max:10 },
      { label:'Приоритеты', value:9, max:10 },
      { label:'Роудмап', value:8, max:10 },
      { label:'Настройки', value:7, max:10 }
    ];
    return '<div class="page-hero"><div><h2>Ход работ</h2>' +
      '<p>Разрез по вашей очереди и плану: сколько времени забирает очередь, как идёт план, сколько PR ждут мёржа и насколько готовы разделы.</p></div>' +
      '<div class="sp"><button class="btn" type="button" data-nav-jump="epochs">Эпохи и версии</button><button class="btn" type="button" data-nav-jump="metrics">Метрики</button></div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Ваша очередь по дням</div><div class="v">4,2<small>мин/день</small></div><div class="d"><span class="up">было 9,1</span></div></div>' +
        '<div class="kpi"><div class="k">Закрыто за неделю</div><div class="v">31<small>пункт</small></div><div class="d"><span class="up">7 вчера</span></div></div>' +
        '<div class="kpi"><div class="k">Готовность разделов</div><div class="v">94<small>%</small></div><div class="d">6 из 7 разделов</div></div>' +
        '<div class="kpi"><div class="k">PR ждут мёржа</div><div class="v">1,3<small>ч</small></div><div class="d">цель ≤ 1 ч</div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Ваша очередь по дням</h3><p class="sub">Минуты, которые очередь забирает у владельца.</p>' +
          svgLines([{ vals:[8.1,7.4,6.9,6.2,5.8,5.1,4.7,4.2], color:'var(--accent)', area:true }], { labels:weekLabels, label:'Ваша очередь по дням' }) +
          '<div class="legend"><span><i></i>минут в день</span></div></div>' +
        '<div class="pcard"><h3>Закрыто за неделю</h3><p class="sub">Пункты, закрытые за 8 недель.</p>' +
          svgColumns(closedWeeks, weekLabels, { color:'var(--done)', label:'Закрыто по неделям' }) +
          '<div class="legend"><span><i class="g"></i>закрыто</span></div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>План и факт</h3><p class="sub">Накопительно: сколько строк плана закрыто к дате.</p>' +
          svgLines([{ vals:plan, color:'var(--muted)' }, { vals:fact, color:'var(--done)', area:true }], { labels:weekLabels, label:'План и факт' }) +
          '<div class="legend"><span><i style="background:var(--muted)"></i>план</span><span><i class="g"></i>факт</span></div></div>' +
        '<div class="pcard"><h3>Сколько PR ждали мёржа</h3><p class="sub">Часы от зелёного CI до мёржа.</p>' +
          svgColumns(prWait, weekLabels, { color:'var(--deploy)', label:'PR ждали мёржа' }) +
          '<div class="legend"><span><i class="o"></i>часы</span><span>цель ≤ 1 ч</span></div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Готовность по разделам</h3><p class="sub">Насколько раздел «Пульта» готов к работе.</p>' +
          hbars(sections.map(function(x){ return { label:x.label, value:x.value, max:x.max, cls:x.value >= 9 ? 'g' : x.value >= 7 ? '' : 'o' }; })) + '</div>' +
        '<div class="pcard"><h3>План и факт по версиям</h3><p class="sub">Сделано, открыто и просрочено по номерам версий.</p>' +
          stackHtml(versionRows(), VER_LEGEND) + '</div>' +
      '</div>' +
      '<div class="pcard"><h3>Очередь задач и номер версии</h3><p class="sub">a — глобальная версия, b — фичи плана, c — вне плана, d — баги. Пересчёт в 00:00 и 12:00 без ИИ.</p>' +
        '<div class="stack"><div class="stack-row"><span>Lavaeon</span><span class="ver-badge g" style="justify-self:start">v1.8.3.4</span><b style="text-align:right">−0,4 нед</b></div>' +
        '<div class="stack-row"><span>tAIBE</span><span class="ver-badge">v0.2.1.6</span><b style="text-align:right">предложение</b></div>' +
        '<div class="stack-row"><span>hr_helper-v2</span><span class="ver-badge o">v2.14.0</span><b style="text-align:right">в плане</b></div></div></div>';
  }

  function epochsHtml(){
    var tone = { 'закрыта':'g', 'идёт':'', 'план':'o' };
    var cards = EPOCHS.map(function(e){
      var prog = Math.round(e.prog * 100);
      return '<div class="epoch-card">' +
        '<div class="eh"><h3>' + esc(e.name) + '</h3><span class="st badge-p ' + (e.status === 'закрыта' ? 'low' : e.status === 'идёт' ? 'medium' : 'low') + '">' + esc(e.status) + '</span></div>' +
        '<div class="meta"><span>' + esc(e.sub) + '</span><span class="ver-badge">' + esc(e.versions[0]) + (e.versions.length > 1 ? ' … ' + esc(e.versions[e.versions.length - 1]) : '') + '</span></div>' +
        '<div class="theme">' + esc(e.theme) + '</div>' +
        '<div class="progress ' + e.color + '"><span style="width:' + prog + '%"></span></div>' +
        '<div class="meta"><span>' + prog + '% эпохи</span><span>·</span><span>фаз: ' + e.phases.length + '</span><span>·</span><span>версий: ' + e.versions.length + '</span></div>' +
        '<div class="epoch-phases">' + e.phases.map(function(ph){
          return '<div class="ph"><span class="n">' + esc(ph.n) + '</span><span class="bar2"><i style="width:' + Math.round(ph.p * 100) + '%"></i></span><span>' + Math.round(ph.p * 100) + '%</span></div>';
        }).join('') + '</div></div>';
    }).join('');

    var rows = EPOCHS.map(function(e){
      var left = (e.start / 8 * 100).toFixed(2), width = (e.len / 8 * 100).toFixed(2), prog = Math.round(e.prog * 100);
      return '<div class="g2-row"><div class="name">' + esc(e.name) + '<small>' + esc(e.sub) + '</small></div>' +
        '<div class="g2-track"><div class="g2-bar ' + (e.color || '') + '" style="left:' + left + '%;width:' + width + '%"><span class="prog" style="width:' + prog + '%"></span><span>' + prog + '%</span></div>' +
        '<div class="g2-today" style="left:37%"></div></div></div>';
    }).join('');

    var pace = [12,15,18,14,20,17,22,19];
    var forecast = [21,22];
    var paceLabels = ['31.10','07.11','14.11','21.11','28.11','05.12','12.12','19.12','26.12','02.01'];

    return '<div class="page-hero"><div><h2>Эпохи, фазы и версии</h2>' +
      '<p>Большие эпохи продукта, фазы-выпуски и версии: что уже закрыто, что идёт и какой прогноз по темпу.</p></div>' +
      '<div class="sp"><button class="btn" type="button" data-nav-jump="work">Ход работ</button><button class="btn" type="button" data-nav-jump="roadmap">Роудмап</button></div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Текущая эпоха</div><div class="v" style="font-size:18px">Эпоха 1</div><div class="d">Пульт и входящие</div></div>' +
        '<div class="kpi"><div class="k">Текущая фаза</div><div class="v" style="font-size:18px">Фаза 1.3</div><div class="d">Эпохи, фазы и версии</div></div>' +
        '<div class="kpi"><div class="k">Текущая версия</div><div class="v" style="font-size:18px">v1.8.3.4</div><div class="d">выпущена 27.12</div></div>' +
        '<div class="kpi"><div class="k">Темп</div><div class="v">18,5<small>в неделю</small></div><div class="d"><span class="up">прогноз 21</span></div></div>' +
      '</div>' +
      '<div class="dgrid3">' + cards + '</div>' +
      '<div class="gantt-wrap"><div class="g2">' +
        '<div class="g2-head"><span>Эпоха</span><div class="g2-weeks">' + EPOCH_MONTHS.map(function(m){ return '<span>' + m + '</span>'; }).join('') + '</div></div>' +
        rows +
      '</div></div>' +
      '<div class="legend" style="margin-top:-4px"><span><i class="g"></i>закрыта</span><span><i></i>идёт</span><span><i class="o"></i>план</span><span><i class="r"></i>риск</span><span>линия — сегодня</span></div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Фазы-выпуски Lavaeon</h3><p class="sub">Фаза плана и её выпуск: сколько строк закрыто к дате.</p>' +
          PHASE_RELEASES.map(function(ph){
            var pct = Math.round(ph.done / ph.total * 100);
            return '<div class="set-row2"><span>' + esc(ph.name) + '<small>' + esc(ph.date) + ' · ' + esc(ph.ver) + ' · ' + esc(ph.state) + '</small></span>' +
              '<span style="display:flex;align-items:center;gap:8px;flex:1;max-width:280px"><span class="progress ' + (ph.state === 'идёт' ? '' : 'o') + '" style="flex:1"><span style="width:' + pct + '%"></span></span><b>' + ph.done + '/' + ph.total + '</b></span></div>';
          }).join('') + '</div>' +
        '<div class="pcard"><h3>Темп за 8 недель и прогноз</h3><p class="sub">Закрытые строки плана по неделям; пунктир — прогноз по тренду.</p>' +
          svgColumns(pace, paceLabels, { color:'var(--accent)', forecast:forecast, forecastColor:'var(--muted)', label:'Темп за 8 недель и прогноз' }) +
          '<div class="legend"><span><i></i>факт</span><span><i style="background:transparent;border:1px solid var(--muted)"></i>прогноз</span></div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>План и факт по версиям</h3><p class="sub">Сделано / открыто / просрочено по каждой версии.</p>' + stackHtml(versionRows(), VER_LEGEND) + '</div>' +
        '<div class="pcard"><h3>Новое в текущей версии v1.8.3.4</h3><p class="sub">27.12.2026 · Эпоха 1 · Фаза 1.3</p>' +
          '<ul class="chg-list">' + VERSIONS[0].changes.map(function(c){ return '<li>' + esc(c) + '</li>'; }).join('') + '</ul>' +
          '<div class="legend" style="margin-top:10px"><span>спринт закрыт · 9 из 9 строк</span></div></div>' +
      '</div>' +
      '<div class="pcard"><h3>История версий</h3><p class="sub">Версия → эпоха и фаза → что вошло.</p>' +
        '<table class="tbl"><thead><tr><th>Версия</th><th>Дата</th><th>Эпоха</th><th>Фаза</th><th>Статус</th><th class="num">Готово</th><th>Ключевое</th></tr></thead><tbody>' +
        VERSIONS.map(function(v){
          var cls = v.status === 'выпущена' ? 'g' : v.status === 'в работе' ? 'o' : 'low';
          return '<tr><td><b>' + esc(v.ver) + '</b></td><td class="num">' + esc(v.date) + '</td><td>' + esc(v.epoch) + '</td><td>' + esc(v.phase) + '</td>' +
            '<td><span class="ver-badge ' + (v.status === 'выпущена' ? 'g' : v.status === 'в работе' ? 'o' : '') + '">' + esc(v.status) + '</span></td>' +
            '<td class="num">' + v.done + '/' + v.total + '</td><td>' + esc(v.changes.join('; ')) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
  }

  applyTheme(); renderPickers(); renderNotifs(); renderAll();
  /* ── живой слой «Пульта»: данные очереди вместо примеров прототипа ── */
  var LIVE = { items: [], checks: {}, work: [], products: [], files: {}, prs: null, team: null, cloud: null, loaded: false, loading: false, again: false, err: false, hashDone: false, sessions: null, sessAt: 0, sessTag: '', sessErr: false, sessSeq: 0, defaultProduct: 'hr-helper', wsProduct: {}, docs: { items: {}, checks: {}, work: {} }, cursor: '' };
  var DAY = 86400000;

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtDayShort(ts) { var d = new Date(ts); return pad2(d.getDate()) + '.' + pad2(d.getMonth() + 1); }
  function ymd(ts) { var d = new Date(ts); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function startOfDay(ts) { var d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function parseYmd(s) { if (!s) return 0; var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s)); return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : 0; }
  function fmtAge(ts) {
    if (!ts) return '';
    var m = Math.floor((Date.now() - ts) / 60000);
    if (m < 1) return 'сейчас';
    if (m < 60) return m + ' мин';
    var h = Math.floor(m / 60);
    if (h < 24) return h + ' ч';
    return Math.floor(h / 24) + ' дн';
  }
  function fmtWhen(iso) { var t = Date.parse(iso); if (!t) return ''; try { return new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } }

  function apiFetch(path, opts) {
    var o = opts || {};
    var init = { method: o.method || 'GET', credentials: 'same-origin', headers: {} };
    if (o.body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(o.body); }
    if ((o.method || 'GET') !== 'GET') init.headers['X-Ops-Csrf'] = '1';
    return fetch(path, init).then(function (r) {
      if (!r.ok) { var err = new Error('HTTP ' + r.status); err.status = r.status; throw err; }
      return r.json();
    });
  }

  function openState(kind, c) {
    c = c || {};
    var answered = kind === 'decision' || kind === 'permit' ? !!c.choice : kind === 'inbox' || kind === 'prompt' ? !!c.done || c.agentStatus === 'done' : !!c.done;
    if (!answered) return 'open';
    var blocked = typeof c.blockedAt === 'string' ? c.blockedAt : c.agentAt;
    var answeredAt = typeof c.ownerAt === 'string' ? c.ownerAt : c.at;
    var again = c.agentStatus === 'blocked' && typeof blocked === 'string' && typeof answeredAt === 'string' && Date.parse(blocked) > Date.parse(answeredAt);
    var changed = typeof c.cmdChangedAt === 'string' && typeof answeredAt === 'string' && Date.parse(c.cmdChangedAt) >= Date.parse(answeredAt);
    return again || changed ? 'again' : 'done';
  }

  function clarifyAnswered(c) {
    if (!c || c.clarify !== true) return false;
    var a = typeof c.agentNote === 'string' ? c.agentNote.trim() : '';
    if (!a) return false;
    var qAt = Date.parse(c.ownerAt || c.at || '');
    var aAt = Date.parse(c.agentAt || '');
    return isNaN(qAt) || (!isNaN(aAt) && aAt > qAt);
  }
  function clarifyStatusText(c) {
    if (!c || c.clarify !== true) return '';
    if (clarifyAnswered(c)) return 'Ответ сессии получен — нажмите «Ознакомился», чтобы свернуть уточнение.';
    var ansAt = Date.parse(c.ownerAt || c.at || ''), agAt = Date.parse(c.agentAt || '');
    var working = (c.agentStatus === 'taken' || c.agentStatus === 'doing') && (isNaN(ansAt) || (!isNaN(agAt) && agAt > ansAt));
    return working ? 'Уточнение у агента — в работе' : 'Уточнение доставлено агенту — ждёт ответа';
  }
  function clarifyThreadHtml(c) {
    var log = Array.isArray(c.clarifyLog) ? c.clarifyLog : [];
    var html = '';
    if (log.length) {
      html += '<details class="clarify-log"><summary>Прошлые уточнения · ' + log.length + '</summary><div class="clarify-log-body">';
      log.forEach(function (x) {
        html += '<div class="clarify-log-entry">' +
          '<div class="clarify-qa"><div class="clarify-who">Вы</div><div class="clarify-text">' + esc(String(x && x.q || '').slice(0, 1500)) + '</div></div>' +
          (x && x.a ? '<div class="clarify-qa"><div class="clarify-who">Ответ сессии</div><div class="clarify-text">' + esc(String(x.a).slice(0, 1500)) + '</div></div>' : '') +
          '</div>';
      });
      html += '</div></details>';
    }
    if (c.clarify === true) {
      var q = String(c.note || '').trim();
      var answered = clarifyAnswered(c);
      html += '<div class="clarify-current">' +
        (q ? '<div class="clarify-qa"><div class="clarify-who">Уточнение агенту</div><div class="clarify-text">' + esc(q) + '</div></div>' : '') +
        (answered
          ? '<div class="clarify-qa"><div class="clarify-who">Ответ сессии</div><div class="clarify-text">' + esc(String(c.agentNote || '')) + '</div></div>'
          : '<div class="clarify-wait">' + (q ? 'Ждёт ответа агента…' : 'Напишите уточнение в поле ниже — агент получит его, задача останется открытой.') + '</div>') +
        '</div>';
    }
    return html;
  }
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
  var FULL_SHA = /^[0-9a-f]{40}$/i;
  function mergeCmd(d) {
    if (!d || !d.pr) return '';
    var sha = d.sha == null ? '' : String(d.sha).trim();
    if (!FULL_SHA.test(sha)) return '';
    sha = sha.toLowerCase();
    var flag = d.mergeMethod === 'squash' ? '--squash' : d.mergeMethod === 'rebase' ? '--rebase' : '--merge';
    return 'gh pr merge ' + d.pr + ' ' + flag + ' --match-head-commit ' + sha + (d.repo ? ' -R ' + d.repo : '');
  }
  function linksOf(d) {
    var out = [];
    (Array.isArray(d.prototypes) ? d.prototypes : []).forEach(function (p) {
      if (p && typeof p.href === 'string' && /^https:\/\//.test(p.href) && p.href.length <= 2000) out.push({ text: String(p.text || p.title || 'Прототип').slice(0, 120), href: p.href });
    });
    (Array.isArray(d.links) ? d.links : []).forEach(function (l) {
      if (l && typeof l.href === 'string' && /^https?:\/\//.test(l.href) && l.href.length <= 2000) out.push({ text: String(l.text || l.href).slice(0, 120), href: l.href });
    });
    return out;
  }
  function optionsOf(d) {
    if (!Array.isArray(d.options)) return null;
    var out = d.options.slice(0, 20).map(function (o, i) {
      if (!o || typeof o !== 'object') return null;
      var label = typeof o.label === 'string' ? o.label : String(o.id || ('Вариант ' + (i + 1)));
      return { id: String(o.id == null ? i : o.id).slice(0, 60), label: label.slice(0, 300), hint: typeof o.hint === 'string' ? o.hint.slice(0, 300) : '' };
    }).filter(Boolean);
    return out.length ? out : null;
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
      return { q: q.title.slice(0, 500), hint: typeof q.hint === 'string' ? q.hint.slice(0, 500) : '', opts: opts.map(function (o) { return o.label; }), hints: opts.map(function (o) { return o.hint; }), ids: opts.map(function (o) { return o.id; }), qid: q.id };
    }).filter(Boolean);
    return qs.length ? qs : null;
  }
  function grillingConflictsOf(d) {
    var g = d && d.grilling;
    if (!g || !Array.isArray(g.conflicts)) return [];
    return g.conflicts.slice(0, 20).map(function (c) {
      if (!c || typeof c !== 'object' || !c.a || !c.b || typeof c.a.q !== 'string' || typeof c.b.q !== 'string') return null;
      return { aq: c.a.q.slice(0, 40), bq: c.b.q.slice(0, 40), message: typeof c.message === 'string' ? c.message.slice(0, 500) : '' };
    }).filter(Boolean);
  }

  function mapItem(doc, checks) {
    var d = doc.data || {};
    var kind = String(d.kind || '');
    var meta = KIND_META[KINDS.filter(function (k) { return k.id === kind; })[0] ? kind : 'inbox'] || { single: kind || 'Пункт', icon: '•', confirm: 'Готово' };
    var ts = doc.createdAt || parseYmd(d.added);
    var scheduled = !!(d.scheduledAt && Date.parse(d.scheduledAt) > Date.now());
    var src = String(d.source || d.from || '').slice(0, 60);
    var item = {
      id: doc.id, ord: 0, kind: kind || 'inbox', kindLabel: meta.single, icon: meta.icon,
      added: typeof d.added === 'string' ? d.added : '', createdAt: ts || 0,
      age: fmtAge(ts), product: doc.product || '', from: src || '—',
      title: String(d.title || doc.id), text: String(d.body || ''),
      meta: [], scheduled: scheduled, confirm: meta.confirm, comment: true
    };
    if (src) item.meta.push('от: ' + src);
    if (doc.product) item.meta.push(prodName(doc.product));
    if (scheduled) item.meta.push('⏳ ждёт до ' + fmtWhen(d.scheduledAt));
    else if (ts) item.meta.push('ждёт ' + fmtAge(ts));
    var dspec = dateSpecOf(d);
    if (dspec) item.dateSpec = dspec;
    var opts = optionsOf(d);
    if (opts) item.options = opts;
    var g = grillingOf(d);
    if (g) item.grilling = g;
    var gc = grillingConflictsOf(d);
    if (gc.length) item.grillingConflicts = gc;
    var ownCmd = typeof d.cmd === 'string' && d.cmd.trim();
    var cmd = ownCmd ? d.cmd : mergeCmd(d);
    if (cmd) item.command = cmd;
    else if (!ownCmd && kind === 'merge' && d.pr) item.commandNote = 'В пункте нет полного SHA (40 знаков) — команда мёржа не собрана.';
    var links = linksOf(d);
    if (links.length) item.prototypes = links;
    if (typeof d.expect === 'string' && d.expect.trim()) item.field = 'Ответ: ' + d.expect.trim().slice(0, 200);
    if (typeof d.after === 'string' && d.after.trim()) item.after = d.after.slice(0, 8000);
    if (typeof d.cmd2 === 'string' && d.cmd2.trim()) item.command2 = d.cmd2.slice(0, 8000);
    if (typeof d.after2 === 'string' && d.after2.trim()) item.after2 = d.after2.slice(0, 8000);
    if (Array.isArray(d.dependsOn)) item.dependsOn = d.dependsOn.filter(function (x) { return typeof x === 'string' && /^[A-Za-z0-9_.~:@+-]{1,80}$/.test(x); }).slice(0, 8);
    item.version = doc.version || 0;
    item.updatedAt = doc.updatedAt || 0;
    return item;
  }

  var KIND_META = {
    decision: { single: 'Решение', icon: '?', confirm: 'Готово' },
    permit: { single: 'Разрешение', icon: '§', confirm: 'Разрешить' },
    merge: { single: 'Мёрж', icon: '⇥', confirm: 'Влить' },
    server: { single: 'На сервере', icon: '☰', confirm: 'Выполнил' },
    check: { single: 'Проверить руками', icon: '✓', confirm: 'Проверил' },
    inbox: { single: 'Входящее', icon: '!', confirm: 'Готово' },
    prompt: { single: 'Промпт', icon: '»', confirm: 'Готово' }
  };

  function workRows() {
    return LIVE.work.filter(function (w) { return w && w.data && w.data.title && !w.data.kind; });
  }
  function workTracks() {
    var map = {};
    LIVE.work.forEach(function (w) {
      if (!w || !w.data || w.data.kind !== 'track') return;
      var m = /^track-([a-z][a-z0-9-]{0,29})$/.exec(w.id);
      map[m ? m[1] : w.id] = w.data.name || w.id;
    });
    return map;
  }
  function answersInfo() {
    var byId = {};
    LIVE.items.forEach(function (x) { byId[x.id] = x; });
    var out = [];
    Object.keys(LIVE.checks).forEach(function (id) {
      var c = LIVE.checks[id] || {};
      var doc = byId[id];
      if (!doc) return;
      var d = doc.data || {};
      var kind = d.kind || '';
      var merged = Object.assign({}, d, c);
      var st = openState(kind, merged);
      if (st === 'open') return;
      var at = Date.parse(c.ownerAt || c.at || '');
      if (!at) return;
      var created = doc.createdAt || parseYmd(d.added);
      out.push({ id: id, kind: kind, at: at, created: created, resp: at > created && created ? (at - created) / 3600000 : null, product: doc.product || '' });
    });
    return out;
  }
  function daysBack(n) {
    var out = [], t0 = startOfDay(Date.now());
    for (var i = n - 1; i >= 0; i--) out.push(t0 - i * DAY);
    return out;
  }
  function byDayCounts(days, stamps) {
    var arr = days.map(function () { return 0; });
    var first = days[0], last = days[days.length - 1] + DAY;
    stamps.forEach(function (ts) {
      if (!ts || ts < first || ts >= last) return;
      var idx = Math.floor((startOfDay(ts) - first) / DAY);
      if (idx >= 0 && idx < arr.length) arr[idx]++;
    });
    return arr;
  }
  function avg(arr) { var v = arr.filter(function (x) { return typeof x === 'number' && isFinite(x); }); if (!v.length) return 0; return v.reduce(function (a, b) { return a + b; }, 0) / v.length; }

  function itemAgeH(ts) { return ts ? (Date.now() - ts) / 3600000 : 0; }

  /* ── графики и данные «Хода работ»: периоды, серии, кроссхейр, подсказки ── */
  var pNum = {};
  function pNiceMax(v) {
    if (!(v > 0)) return 4;
    if (v <= 4) return 4;
    var pw = Math.pow(10, Math.floor(Math.log10(v))), m = v / pw;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * pw;
  }
  function pFmt(v, dec) {
    if (v == null || !isFinite(v)) return '—';
    var d = dec == null ? 0 : dec;
    var key = String(d);
    var fmt = pNum[key] || (pNum[key] = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: d }));
    return fmt.format(Number(v));
  }
  function pMedian(xs) {
    if (!xs.length) return 0;
    var arr = xs.slice().sort(function (a, b) { return a - b; }), h = arr.length >> 1;
    return arr.length % 2 ? arr[h] : (arr[h - 1] + arr[h]) / 2;
  }
  function pDayOf(v) {
    if (typeof v === 'number') return startOfDay(v);
    if (v && typeof v === 'object' && v.getTime) return startOfDay(v.getTime());
    if (typeof v === 'string') { var t = parseYmd(v); if (t) return startOfDay(t); }
    return 0;
  }
  function pDailyCounts(dates, startTs, n) {
    var out = [], i;
    for (i = 0; i < n; i++) out.push(0);
    var first = pDayOf(startTs);
    dates.forEach(function (x) {
      var d = pDayOf(x);
      if (!d) return;
      var j = Math.round((d - first) / DAY);
      if (j < 0) j = 0;
      if (j < n) out[j]++;
    });
    return out;
  }
  function pDatedCount(dates) {
    return dates.filter(function (x) { return !!pDayOf(x); }).length;
  }
  function pMedianForecast(counts, win, ahead) {
    var out = counts.map(function (_, i) { return pMedian(counts.slice(Math.max(0, i - win + 1), i + 1)); });
    var last = out.length ? out[out.length - 1] : 0;
    for (var k = 0; k < ahead; k++) out.push(last);
    return out;
  }
  function pMeanForecast(counts, win, ahead) {
    var out = counts.map(function (_, i) {
      var w = counts.slice(Math.max(0, i - win + 1), i + 1), sum = 0;
      w.forEach(function (v) { sum += v; });
      return w.length ? sum / w.length : 0;
    });
    var last = out.length ? out[out.length - 1] : 0;
    for (var k = 0; k < ahead; k++) out.push(last);
    return out;
  }
  function pReplan(done, total, rate, maxDays) {
    var vals = [done], left = Math.max(0, total - done);
    if (!left) return { days: 0, vals: vals };
    var days = rate > 0 ? Math.ceil(left / rate - 1e-9) : null;
    if (days != null && days > maxDays) days = null;
    if (!(rate > 0)) return { days: null, vals: vals };
    for (var k = 1; k <= (days == null ? maxDays : days); k++) vals.push(Math.min(total, done + rate * k));
    return { days: days, vals: vals };
  }
  function pEarliestDay(dates, t) {
    var s = t;
    dates.forEach(function (x) { var d = pDayOf(x); if (d && d < s) s = d; });
    return s;
  }
  function pPrPoints(prs, now) {
    var pts = (prs || []).map(function (pr) {
      var c = new Date(pr.opened), mm = pr.merged ? new Date(pr.merged) : now;
      return { n: pr.n, c: c, h: Math.max(0, (mm - c) / 3600000), open: !pr.merged, t: String(pr.title || ''), ours: !!pr.ours };
    }).filter(function (x) { return !isNaN(x.c); });
    var recent = pts.filter(function (x) { return !x.open && now - x.c < 7 * DAY; }).map(function (x) { return x.h; });
    return { pts: pts, merged7: recent.length, median: pMedian(recent) };
  }
  function pPrCap(pts) {
    var cap = 36, hmax = 4, over = 0;
    pts.forEach(function (x) { if (x.h > cap) over++; else if (x.h > hmax) hmax = x.h; });
    return { ymax: over ? cap : Math.min(cap, pNiceMax(hmax)), cap: cap, over: over };
  }
  function pCountLE(vals, ts) {
    var n = 0;
    vals.forEach(function (v) { if (v && v <= ts) n++; });
    return n;
  }

  function plural(n, one, few, many) {
    var m10 = n % 10, m100 = n % 100;
    return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
  }

  /* период графиков: пресеты и произвольный диапазон дат */
  function periodRange() {
    var m = state.metricsRange || {};
    var preset = m.preset || state.metricsPeriod || '14';
    if (preset === 'custom') {
      var from = parseYmd(m.from), to = parseYmd(m.to);
      if (from && to && from <= to) {
        var days = [], span = 0;
        for (var d = from; d <= to && span < 367; d += DAY, span++) days.push(d);
        if (days.length) return { preset: 'custom', from: ymd(from), to: ymd(to), days: days, n: days.length };
      }
      preset = '14';
    }
    var n = preset === '7' ? 7 : preset === '30' ? 30 : preset === '90' ? 90 : 14;
    var daysBackArr = daysBack(n);
    return { preset: preset === '7' ? '7' : preset === '30' ? '30' : preset === '90' ? '90' : '14', from: ymd(daysBackArr[0]), to: ymd(daysBackArr[n - 1]), days: daysBackArr, n: n };
  }
  function periodBarHtml() {
    var r = periodRange();
    var btns = [['7', '7 дней'], ['14', '14 дней'], ['30', '30 дней'], ['90', '90 дней']];
    return '<div class="range-bar" role="group" aria-label="Период графиков">' +
      '<div class="range-presets">' + btns.map(function (b) {
        return '<button type="button" data-range-preset="' + b[0] + '" aria-pressed="' + (r.preset === b[0]) + '">' + b[1] + '</button>';
      }).join('') + '</div>' +
      '<label class="range-date">с <input type="date" data-range-from value="' + esc(r.from) + '"></label>' +
      '<label class="range-date">по <input type="date" data-range-to value="' + esc(r.to) + '"></label>' +
      '<button type="button" class="range-apply" data-range-apply>Показать</button>' +
      '<span class="range-note">' + (r.preset === 'custom' ? 'свой период · ' : '') + r.n + ' дн.</span></div>';
  }
  function chartLegend(items) {
    return '<div class="chart-legend">' + items.filter(Boolean).map(function (x) {
      return '<span><i class="' + (x.dash ? 'dash' : '') + '" style="' + (x.dash ? 'color:' + x.c : 'background:' + x.c) + '"></i>' + esc(x.t) + '</span>';
    }).join('') + '</div>';
  }

  /* реестр графиков: карточка кладёт спецификацию, после вставки HTML график монтируется */
  var CHART_SPECS = {}, chartSeq = 0;
  function resetCharts() { CHART_SPECS = {}; chartSeq = 0; }
  function chartHost(spec) {
    var id = 'chart' + (++chartSeq);
    CHART_SPECS[id] = spec;
    return '<div class="chart-host" data-chart="' + id + '"></div>';
  }
  var pTipEl = null;
  function pTip() {
    if (!pTipEl) { pTipEl = document.createElement('div'); pTipEl.className = 'chart-tip'; document.body.appendChild(pTipEl); }
    return pTipEl;
  }
  function pShowTip(html, x, y) {
    var el = pTip();
    el.innerHTML = html;
    el.style.display = 'block';
    var r = el.getBoundingClientRect(), left = x + 14, top = y + 14;
    if (left + r.width > window.innerWidth - 8) left = x - r.width - 14;
    if (top + r.height > window.innerHeight - 8) top = y - r.height - 14;
    el.style.left = Math.max(8, left) + 'px';
    el.style.top = Math.max(8, top) + 'px';
  }
  function pHideTip() { if (pTipEl) pTipEl.style.display = 'none'; }
  document.addEventListener('scroll', pHideTip, { passive: true, capture: true });

  function pTipRows(series, j, dec) {
    return series.map(function (s) {
      var v = s.vals ? s.vals[j] : null;
      return '<span class="ct-row"><i style="background:' + s.color + '"></i>' + esc(s.name) + '<b>' + (v == null ? '—' : pFmt(v, s.dec != null ? s.dec : dec)) + '</b></span>';
    }).join('');
  }

  function renderLine(host, cfg) {
    var days = cfg.days || [], n = days.length;
    if (!n) { host.innerHTML = '<p class="empty">Нет данных для графика.</p>'; return; }
    var W = Math.max(300, Math.floor(host.clientWidth || host.getBoundingClientRect().width || 720));
    var H = cfg.height || 230, R = cfg.right;
    var m = { l: 42, r: R ? 48 : 118, t: (R && cfg.title) ? 26 : 16, b: 30 };
    var iw = W - m.l - m.r, ih = H - m.t - m.b;
    var vmax = 1, rmax = 1;
    (cfg.series || []).forEach(function (s) {
      (s.vals || []).forEach(function (v) { if (v != null && isFinite(v) && v > vmax) vmax = v; });
    });
    if (R) (R.series || []).forEach(function (s) {
      (s.vals || []).forEach(function (v) { if (v != null && isFinite(v) && v > rmax) rmax = v; });
    });
    var ymax = pNiceMax(vmax), rymax = pNiceMax(rmax);
    function X(i) { return m.l + (n > 1 ? i * iw / (n - 1) : iw / 2); }
    function Y(v) { return m.t + ih - v * ih / ymax; }
    function YR(v) { return m.t + ih - v * ih / rymax; }
    var o = '<svg class="chart" tabindex="0" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(cfg.label || 'График') + '">';
    for (var k = 0; k <= 4; k++) {
      var y = Y(ymax * k / 4);
      o += '<line class="gl" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '"/>' +
        '<text class="ax" x="' + (m.l - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + pFmt(ymax * k / 4, cfg.dec || 0) + '</text>' +
        (R ? '<text class="ax" x="' + (W - m.r + 6) + '" y="' + (y + 4) + '">' + pFmt(rymax * k / 4, cfg.rightDec != null ? cfg.rightDec : 1) + '</text>' : '');
    }
    if (R) {
      o += '<text class="ax" x="' + (m.l - 6) + '" y="' + (m.t - 10) + '" text-anchor="end">' + esc(cfg.title || '') + '</text>' +
        '<text class="ax" x="' + (W - 2) + '" y="' + (m.t - 10) + '" text-anchor="end">' + esc(R.title || '') + '</text>';
    }
    var step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 64))));
    for (var i = 0; i < n; i += step) {
      o += '<text class="ax" x="' + X(i) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(fmtDayShort(+days[i])) + '</text>';
    }
    if (cfg.todayIdx >= 0 && cfg.todayIdx < n) {
      o += '<line x1="' + X(cfg.todayIdx) + '" x2="' + X(cfg.todayIdx) + '" y1="' + m.t + '" y2="' + (m.t + ih) + '" stroke="var(--late)" stroke-width="1.5" stroke-dasharray="3 3"/>' +
        '<text class="ax" x="' + (X(cfg.todayIdx) + 4) + '" y="' + (m.t + 10) + '">сегодня</text>';
    }
    var ends = [];
    function drawSeries(s, Yf, isRight) {
      var d = '', seg = null, last = -1;
      (s.vals || []).forEach(function (v, j) {
        if (v == null || !isFinite(v)) { seg = null; return; }
        var px = X(j).toFixed(1), py = Yf(v).toFixed(1);
        if (!seg) { d += 'M' + px + ' ' + py; seg = { x0: X(j), x1: X(j) }; } else { d += 'L' + px + ' ' + py; seg.x1 = X(j); }
        last = j;
      });
      if (s.area) {
        var a = '', open = false, startX = 0, lastX = 0;
        (s.vals || []).forEach(function (v, j) {
          if (v == null || !isFinite(v)) {
            if (open) { a += 'L' + lastX.toFixed(1) + ' ' + (m.t + ih) + 'L' + startX.toFixed(1) + ' ' + (m.t + ih) + 'Z'; open = false; }
            return;
          }
          if (!open) { a += 'M' + X(j).toFixed(1) + ' ' + Yf(v).toFixed(1); open = true; startX = X(j); }
          else a += 'L' + X(j).toFixed(1) + ' ' + Yf(v).toFixed(1);
          lastX = X(j);
        });
        if (open) a += 'L' + lastX.toFixed(1) + ' ' + (m.t + ih) + 'L' + startX.toFixed(1) + ' ' + (m.t + ih) + 'Z';
        o += '<path d="' + a + '" fill="' + s.color + '" opacity=".09"/>';
      }
      o += '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"' + (s.dash ? ' stroke-dasharray="6 4"' : '') + '/>';
      if (n <= 45) {
        (s.vals || []).forEach(function (v, j) {
          if (v != null && isFinite(v)) o += '<circle cx="' + X(j).toFixed(1) + '" cy="' + Yf(v).toFixed(1) + '" r="2.2" fill="' + s.color + '"/>';
        });
      }
      if (last >= 0) {
        o += '<circle cx="' + X(last).toFixed(1) + '" cy="' + Yf(s.vals[last]).toFixed(1) + '" r="4" fill="' + s.color + '" stroke="var(--surface)" stroke-width="2"/>';
        if (s.end !== '') ends.push({ x: X(last), y: Yf(s.vals[last]) + 4, t: s.end || s.name + ': ' + pFmt(s.vals[last], s.dec != null ? s.dec : (isRight ? 1 : 0)) });
      }
    }
    (cfg.series || []).forEach(function (s) { drawSeries(s, Y, false); });
    if (R) (R.series || []).forEach(function (s) { drawSeries(s, YR, true); });
    ends.sort(function (a, b) { return a.y - b.y; });
    for (var e = 1; e < ends.length; e++) if (ends[e].y - ends[e - 1].y < 15) ends[e].y = ends[e - 1].y + 15;
    for (var u = ends.length - 1; u >= 0; u--) {
      var lim = u === ends.length - 1 ? m.t + ih + 2 : ends[u + 1].y - 15;
      if (ends[u].y > lim) ends[u].y = lim;
    }
    ends.forEach(function (x) {
      var left = x.x + 8 + x.t.length * 6.6 > W;
      o += '<text class="lbl" x="' + (left ? x.x - 8 : x.x + 8) + '" y="' + x.y + '"' + (left ? ' text-anchor="end"' : '') + '>' + esc(x.t) + '</text>';
    });
    var allSeries = (cfg.series || []).concat(R ? R.series : []);
    allSeries.forEach(function (s, si) {
      if (!s.vals || !s.vals.length) return;
    });
    allSeries.forEach(function (s, si) {
      o += '<circle class="hdot" data-dot="' + si + '" r="4.5" fill="' + s.color + '" stroke="var(--surface)" stroke-width="2" visibility="hidden"/>';
    });
    o += '<line class="xh" x1="0" x2="0" y1="' + m.t + '" y2="' + (m.t + ih) + '" visibility="hidden"/>' +
      '<rect class="hit" x="' + m.l + '" y="' + m.t + '" width="' + iw + '" height="' + ih + '"/></svg>';
    host.innerHTML = o;
    var svg = host.querySelector('svg'), xh = svg.querySelector('.xh'), hit = svg.querySelector('.hit');
    var dots = svg.querySelectorAll('.hdot'), active = -1;
    function clear() {
      active = -1;
      xh.setAttribute('visibility', 'hidden');
      for (var q = 0; q < dots.length; q++) dots[q].setAttribute('visibility', 'hidden');
      pHideTip();
    }
    function show(j, cx, cy) {
      active = j;
      xh.setAttribute('x1', X(j)); xh.setAttribute('x2', X(j)); xh.setAttribute('visibility', 'visible');
      var si = 0;
      (cfg.series || []).forEach(function (s) {
        var v = s.vals ? s.vals[j] : null, dot = dots[si++];
        if (v != null && isFinite(v)) { dot.setAttribute('cx', X(j)); dot.setAttribute('cy', Y(v)); dot.setAttribute('visibility', 'visible'); }
        else dot.setAttribute('visibility', 'hidden');
      });
      if (R) (R.series || []).forEach(function (s) {
        var v = s.vals ? s.vals[j] : null, dot = dots[si++];
        if (v != null && isFinite(v)) { dot.setAttribute('cx', X(j)); dot.setAttribute('cy', YR(v)); dot.setAttribute('visibility', 'visible'); }
        else dot.setAttribute('visibility', 'hidden');
      });
      var html = '<div class="ct-date">' + esc(fmtDayShort(+days[j])) + '</div>' +
        pTipRows(cfg.series || [], j, cfg.dec || 0) +
        (R ? pTipRows(R.series || [], j, cfg.rightDec != null ? cfg.rightDec : 1) : '');
      if (cfg.extra) {
        var ex = cfg.extra(j);
        if (ex) html += '<div class="ct-extra">' + esc(ex).replace(/\n/g, '<br>') + '</div>';
      }
      pShowTip(html, cx, cy);
    }
    hit.addEventListener('pointermove', function (ev) {
      var r = svg.getBoundingClientRect(), scale = r.width / W || 1;
      var px = (ev.clientX - r.left) / scale;
      var j = n > 1 ? Math.round((px - m.l) * (n - 1) / iw) : 0;
      j = Math.max(0, Math.min(n - 1, j));
      show(j, ev.clientX, ev.clientY);
    });
    hit.addEventListener('pointerleave', clear);
    svg.addEventListener('keydown', function (ev) {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      var j = active < 0 ? (cfg.todayIdx >= 0 ? cfg.todayIdx : n - 1) : active;
      j = Math.max(0, Math.min(n - 1, j + (ev.key === 'ArrowRight' ? 1 : -1)));
      var r = svg.getBoundingClientRect(), scale = r.width / W || 1;
      show(j, r.left + X(j) * scale, r.top + (m.t + 24) * scale);
    });
    svg.addEventListener('blur', clear);
  }

  function renderBars(host, cfg) {
    var labels = cfg.labels || [], n = labels.length, series = cfg.series || [];
    if (!n) { host.innerHTML = '<p class="empty">Нет данных для графика.</p>'; return; }
    var W = Math.max(300, Math.floor(host.clientWidth || host.getBoundingClientRect().width || 720));
    var H = cfg.height || 210, m = { l: 38, r: 12, t: 14, b: 34 };
    var iw = W - m.l - m.r, ih = H - m.t - m.b;
    var vmax = 1;
    series.forEach(function (s) { (s.vals || []).forEach(function (v) { if (v != null && isFinite(v) && v > vmax) vmax = v; }); });
    var ymax = pNiceMax(vmax);
    var slot = iw / n, bw = Math.max(5, Math.min(34, slot * (series.length > 1 ? 0.42 : 0.62)));
    function Y(v) { return m.t + ih - v * ih / ymax; }
    function X(i) { return m.l + i * slot + slot / 2; }
    var o = '<svg class="chart" tabindex="0" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(cfg.label || 'График') + '">';
    for (var k = 0; k <= 4; k++) {
      var y = Y(ymax * k / 4);
      o += '<line class="gl" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '"/>' +
        '<text class="ax" x="' + (m.l - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + pFmt(ymax * k / 4, cfg.dec || 0) + '</text>';
    }
    var step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 58))));
    labels.forEach(function (lb, i) {
      if (i % step === 0 || n <= 12) o += '<text class="ax" x="' + X(i).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(lb) + '</text>';
    });
    o += '<rect class="xband" x="0" y="' + m.t + '" width="' + slot + '" height="' + ih + '" visibility="hidden"/>';
    series.forEach(function (s, si) {
      (s.vals || []).forEach(function (v, i) {
        if (v == null || !isFinite(v) || v <= 0) return;
        var group = series.length > 1 ? (slot * 0.72 / series.length) : bw;
        var x = series.length > 1
          ? m.l + i * slot + (slot - group * series.length) / 2 + si * group
          : m.l + i * slot + (slot - bw) / 2;
        var by = Y(v), bh = Math.max(1, m.t + ih - by);
        var style = s.forecast
          ? 'fill="' + s.color + '" fill-opacity=".32" stroke="' + s.color + '" stroke-dasharray="3 2"'
          : 'fill="' + s.color + '"';
        o += '<rect data-bi="' + i + '" x="' + x.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + (series.length > 1 ? group * 0.82 : bw).toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="2" ' + style + '/>';
      });
    });
    o += '<line class="xh" x1="0" x2="0" y1="' + m.t + '" y2="' + (m.t + ih) + '" visibility="hidden"/>' +
      '<rect class="hit" x="' + m.l + '" y="' + m.t + '" width="' + iw + '" height="' + ih + '"/></svg>';
    host.innerHTML = o;
    var svg = host.querySelector('svg'), xh = svg.querySelector('.xh'), hit = svg.querySelector('.hit'), band = svg.querySelector('.xband');
    var bars = svg.querySelectorAll('[data-bi]'), active = -1;
    function clear() {
      active = -1;
      xh.setAttribute('visibility', 'hidden'); band.setAttribute('visibility', 'hidden');
      for (var q = 0; q < bars.length; q++) bars[q].removeAttribute('opacity');
      pHideTip();
    }
    function show(j, cx, cy) {
      active = j;
      var bx = X(j);
      xh.setAttribute('x1', bx); xh.setAttribute('x2', bx); xh.setAttribute('visibility', 'visible');
      band.setAttribute('x', Math.max(m.l, bx - slot / 2).toFixed(1)); band.setAttribute('visibility', 'visible');
      for (var q = 0; q < bars.length; q++) {
        if (+bars[q].getAttribute('data-bi') === j) bars[q].removeAttribute('opacity'); else bars[q].setAttribute('opacity', '.4');
      }
      var html = '<div class="ct-date">' + esc(labels[j]) + '</div>' + pTipRows(series, j, cfg.dec || 0);
      if (cfg.extra) {
        var ex = cfg.extra(j);
        if (ex) html += '<div class="ct-extra">' + esc(ex).replace(/\n/g, '<br>') + '</div>';
      }
      pShowTip(html, cx, cy);
    }
    hit.addEventListener('pointermove', function (ev) {
      var r = svg.getBoundingClientRect(), scale = r.width / W || 1;
      var px = (ev.clientX - r.left) / scale;
      var j = Math.max(0, Math.min(n - 1, Math.floor((px - m.l) / slot)));
      show(j, ev.clientX, ev.clientY);
    });
    hit.addEventListener('pointerleave', clear);
    svg.addEventListener('keydown', function (ev) {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      var j = active < 0 ? 0 : active;
      j = Math.max(0, Math.min(n - 1, j + (ev.key === 'ArrowRight' ? 1 : -1)));
      var r = svg.getBoundingClientRect(), scale = r.width / W || 1;
      show(j, r.left + X(j) * scale, r.top + (m.t + 24) * scale);
    });
    svg.addEventListener('blur', clear);
  }

  function renderScatter(host, cfg) {
    var pts = cfg.points || [];
    var W = Math.max(300, Math.floor(host.clientWidth || host.getBoundingClientRect().width || 720));
    var H = cfg.height || 230, m = { l: 42, r: 16, t: cfg.over ? 36 : 18, b: 30 };
    var iw = W - m.l - m.r, ih = H - m.t - m.b;
    var ymax = cfg.yMax || 36;
    if (!pts.length) { host.innerHTML = '<p class="empty">' + esc(cfg.empty || 'Нет данных.') + '</p>'; return; }
    var x0 = cfg.x0 || Math.min.apply(null, pts.map(function (p) { return +p.c; }));
    var x1 = cfg.x1 || Math.max.apply(null, pts.map(function (p) { return +p.c; }));
    if (cfg.x0 && cfg.x1) { x0 = cfg.x0; x1 = cfg.x1; }
    if (x1 <= x0) x1 = x0 + DAY;
    function X(t) { return m.l + (t - x0) * iw / (x1 - x0); }
    function Y(h) { return m.t + ih - Math.min(h, ymax) * ih / ymax; }
    var o = '<svg class="chart" tabindex="0" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(cfg.label || 'График') + '">';
    for (var k = 0; k <= 4; k++) {
      var y = Y(ymax * k / 4);
      o += '<line class="gl" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '"/>' +
        '<text class="ax" x="' + (m.l - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + pFmt(ymax * k / 4, 0) + '</text>';
    }
    o += '<text class="ax" x="2" y="' + (cfg.over ? 10 : m.t - 4) + '">часы</text>';
    if (cfg.over) o += '<line x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + m.t + '" y2="' + m.t + '" stroke="var(--late)" stroke-width="1.5"/>';
    var nd = Math.round((x1 - x0) / DAY), stepD = Math.max(1, Math.ceil(nd / Math.max(2, Math.floor(iw / 66))));
    for (var i = 0; i <= nd; i += stepD) {
      var ts = x0 + i * DAY;
      o += '<text class="ax" x="' + X(ts).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(fmtDayShort(ts)) + '</text>';
    }
    if (ymax >= 24) o += '<line class="ref" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + Y(24) + '" y2="' + Y(24) + '"/><text class="ax" x="' + (W - m.r) + '" y="' + (Y(24) - 4) + '" text-anchor="end">сутки</text>';
    pts.forEach(function (p, idx) {
      p._x = X(+p.c); p._y = Y(p.h);
      var col = p.ours ? 'var(--c2)' : 'var(--c1)';
      var fill = p.open ? 'var(--surface)' : (p.ours ? 'var(--accent)' : 'var(--done)');
      var stroke = p.open ? (p.ours ? 'var(--accent)' : 'var(--done)') : 'var(--surface)';
      if (p.h <= ymax) {
        o += '<circle data-pi="' + idx + '" cx="' + p._x.toFixed(1) + '" cy="' + p._y.toFixed(1) + '" r="5" fill="' + fill + '" stroke="' + stroke + '" stroke-width="2"/>';
      } else {
        o += '<path data-pi="' + idx + '" d="M' + p._x.toFixed(1) + ' ' + (p._y - 6).toFixed(1) + 'l6 10h-12z" fill="' + fill + '" stroke="' + stroke + '" stroke-width="2" stroke-linejoin="round"/>';
      }
    });
    o += '<rect class="hit" x="' + m.l + '" y="' + m.t + '" width="' + iw + '" height="' + ih + '"/></svg>';
    host.innerHTML = o;
    var svg = host.querySelector('svg'), hit = svg.querySelector('.hit');
    var marks = svg.querySelectorAll('[data-pi]');
    hit.addEventListener('pointermove', function (ev) {
      var r = svg.getBoundingClientRect(), scale = r.width / W || 1;
      var px = (ev.clientX - r.left) / scale, py = (ev.clientY - r.top) / scale;
      var best = -1, bd = 18 * 18;
      pts.forEach(function (p, idx) {
        var dx = p._x - px, dy = p._y - py, dist = dx * dx + dy * dy;
        if (dist < bd) { bd = dist; best = idx; }
      });
      if (best < 0) { pHideTip(); return; }
      var p = pts[best];
      for (var q = 0; q < marks.length; q++) marks[q].setAttribute('opacity', (+marks[q].getAttribute('data-pi') === best) ? '1' : '.45');
      var html = '<div class="ct-date">#' + esc(p.n) + ' — ' + esc(p.t) + '</div>' +
        '<span class="ct-row">открыт<b>' + esc(fmtDayShort(+p.c)) + '</b></span>' +
        '<span class="ct-row">' + (p.open ? 'ещё открыт, ждёт' : 'ждал мёржа') + '<b>' + pFmt(p.h, 1) + ' ч</b></span>' +
        '<div class="ct-extra">' + (p.ours ? 'из этой очереди' : 'другая сессия') + '</div>';
      pShowTip(html, ev.clientX, ev.clientY);
    });
    hit.addEventListener('pointerleave', function () {
      pHideTip();
      for (var q = 0; q < marks.length; q++) marks[q].removeAttribute('opacity');
    });
  }

  function mountCharts(root) {
    (root || document).querySelectorAll('[data-chart]').forEach(function (el) {
      var spec = CHART_SPECS[el.dataset.chart];
      if (!spec) return;
      spec.host = el;
      if (spec.kind === 'bars') renderBars(el, spec);
      else if (spec.kind === 'scatter') renderScatter(el, spec);
      else renderLine(el, spec);
    });
  }
  var chartResizeTimer = 0;
  window.addEventListener('resize', function () {
    clearTimeout(chartResizeTimer);
    chartResizeTimer = setTimeout(function () {
      if (['dashboard', 'metrics', 'work', 'epochs'].indexOf(state.page) === -1) return;
      if (document.hidden) return;
      renderAll();
    }, 180);
  });

  /* ── сборка графиков «Хода работ» на живых данных ── */
  function ownerChartData(range) {
    var past = range.n, t0 = range.days[0];
    var createdStamps = LIVE.items.map(function (doc) { return doc.createdAt || parseYmd((doc.data || {}).added); }).filter(Boolean);
    var answered = answersInfo();
    var createdDays = createdStamps.map(function (x) { return pDayOf(x); }).filter(Boolean);
    var doneDays = answered.map(function (a) { return pDayOf(a.at); }).filter(Boolean);
    var added = [], done = [];
    for (var i = 0; i < past; i++) {
      var dayEnd = range.days[i] + DAY - 1;
      added.push(pCountLE(createdDays, dayEnd));
      done.push(pCountLE(doneDays, dayEnd));
    }
    var perDay = pDailyCounts(createdStamps, t0, past);
    var dated = pDatedCount(createdStamps);
    var med = dated >= 7 ? pMedianForecast(perDay, 14, 30) : null;
    var days = range.days.slice();
    if (med) for (var k = 1; k <= 30; k++) days.push(range.days[past - 1] + k * DAY);
    var addedExt = added.concat(med ? days.slice(past).map(function () { return null; }) : []);
    var doneExt = done.concat(med ? days.slice(past).map(function () { return null; }) : []);
    var perDayExt = perDay.concat(med ? days.slice(past).map(function () { return null; }) : []);
    var medVals = med ? perDay.slice().concat(perDay.map(function () { return null; })) : null;
    if (med) {
      medVals = [];
      for (var m = 0; m < perDay.length; m++) medVals.push(null);
      medVals = medVals.concat(med.slice(perDay.length));
    }
    var todayIdx = -1;
    for (var j = 0; j < days.length; j++) if (startOfDay(days[j]) === startOfDay(Date.now())) todayIdx = j;
    return {
      past: past, days: days, added: addedExt, done: doneExt, perDay: perDayExt, medVals: medVals,
      todayIdx: todayIdx, total: added[past - 1] || 0, closed: done[past - 1] || 0, dated: dated,
      summary: { total: added[past - 1] || 0, done: done[past - 1] || 0 },
    };
  }
  function ownerChartHtml(range) {
    var d = ownerChartData(range);
    var spec = {
      kind: 'line', label: 'Очередь задач по дням: поставлено и закрыто нарастающим итогом; справа — пунктов за день и медиана с прогнозом на месяц',
      days: d.days, todayIdx: d.todayIdx, title: 'всего', height: 240,
      series: [
        { name: 'Поставлено', color: 'var(--accent)', vals: d.added },
        { name: 'Закрыто', color: 'var(--done)', vals: d.done, area: true }
      ],
      right: {
        title: 'в день',
        series: [
          { name: 'За день', color: 'var(--deploy)', vals: d.perDay }
        ].concat(d.medVals ? [{ name: 'Медиана', color: 'var(--deploy)', vals: d.medVals, dash: true }] : [])
      },
      extra: function (j) {
        if (j >= d.past) return 'прогноз: медиана последних 14 дн.';
        var w = d.added[j] - d.done[j];
        return w ? 'ждут вас: ' + w : 'очередь пуста';
      }
    };
    return chartHost(spec);
  }
  function ownerChartLegend(range) {
    var d = ownerChartData(range);
    return chartLegend([
      { t: 'Поставлено вам', c: 'var(--accent)' },
      { t: 'Закрыто вами', c: 'var(--done)' },
      { t: 'Поставлено за день (правая ось)', c: 'var(--deploy)' },
      d.medVals ? { t: 'Медиана за 14 дн. и прогноз на 30 дн. (правая ось)', c: 'var(--deploy)', dash: true }
        : { t: 'Медиана и прогноз: мало данных — дата есть у ' + d.dated + ', нужно хотя бы 7' }
    ]);
  }

  function planChartData() {
    var today = startOfDay(Date.now());
    var rows = workRows();
    var wp = rows.map(function (w) { return w.data || {}; }).filter(function (d) { return d.planEnd || d.planStart; });
    if (!wp.length) return null;
    var start = today, planFin = today;
    wp.forEach(function (d) {
      [parseYmd(d.planStart), parseYmd(d.planEnd), parseYmd(d.start), parseYmd(d.end)].forEach(function (x) { if (x && x < start) start = x; });
      var pe = parseYmd(d.planEnd);
      if (pe && pe > planFin) planFin = pe;
    });
    var past = Math.max(1, Math.round((today - start) / DAY) + 1);
    var endDates = wp.map(function (d) { return parseYmd(d.end); }).filter(Boolean);
    var dated = pDatedCount(wp.map(function (d) { return d.end; }));
    var enough = dated >= 7;
    var perDay = pDailyCounts(wp.map(function (d) { return d.end; }), start, past);
    var total = wp.length;
    var done = wp.filter(function (d) { return d.status === 'done' && parseYmd(d.end) && parseYmd(d.end) <= today; }).length;
    var left = total - done;
    var rate = enough ? pMeanForecast(perDay, 14, 0)[past - 1] : 0;
    var rp = enough ? pReplan(done, total, rate, 180) : null;
    var finish = rp && rp.days != null ? today + rp.days * DAY : null;
    var end = planFin > today ? planFin : today;
    if (enough && today + 30 * DAY > end) end = today + 30 * DAY;
    if (finish && finish > end) end = finish;
    var days = [];
    for (var d = start; d <= end && days.length < 400; d += DAY) days.push(d);
    var n = days.length;
    var plan = days.map(function (dd) { return wp.filter(function (w) { var pe = parseYmd(w.planEnd); return pe && pe <= dd; }).length; });
    var planDay = days.map(function (dd) { return wp.filter(function (w) { var pe = parseYmd(w.planEnd); return pe && pe === dd; }).length; });
    var fact = days.map(function (dd) { return dd > today ? null : wp.filter(function (w) { var e = parseYmd(w.end); return w.status === 'done' && e && e <= dd; }).length; });
    var re = days.map(function (_, j) { var k = j - past + 1; return rp && k >= 0 && k < rp.vals.length ? rp.vals[k] : null; });
    var pd = perDay.concat(days.slice(past).map(function () { return null; }));
    var avg = enough ? pMeanForecast(perDay, 14, Math.min(30, Math.max(0, n - past))) : null;
    if (avg) while (avg.length < n) avg.push(null);
    var series = [
      { name: 'План', color: 'var(--muted)', vals: plan, dash: true },
      { name: 'Факт', color: 'var(--done)', vals: fact, area: true }
    ];
    if (rp && rp.vals.length > 1) series.push({ name: 'Пересчитанный план', color: 'var(--done)', vals: re, dash: true, end: finish ? 'всё к ' + fmtDayShort(finish) : 'дольше 180 дн.' });
    var rightSeries = [{ name: 'Готово за день', color: 'var(--deploy)', vals: pd, end: '' }];
    if (avg) rightSeries.push({ name: 'Темп', color: 'var(--deploy)', vals: avg, dash: true });
    var gap = plan[past - 1] - fact[past - 1];
    var note = (gap > 0 ? 'Сегодня отстаём от плана на ' + gap + ' ' + plural(gap, 'задачу', 'задачи', 'задач') + '. ' : '') +
      (!enough ? 'Прогноз и пересчитанный план не строятся: мало данных — дата готовности есть у ' + dated + ', нужно хотя бы 7.'
        : !left ? 'Все ' + total + ' задач с планом готовы.'
        : !(rate > 0) ? 'За последние 14 дн. задачи не закрывались — срок по темпу не считается; осталось ' + left + ' из ' + total + '.'
        : 'Пересчитанный план: осталось ' + left + ' из ' + total + ', темп — ' + pFmt(rate, 1) + ' в день → ' +
          (finish ? 'всё к ' + fmtDayShort(finish) + ' (через ' + rp.days + ' дн.)' : 'дольше 180 дн.') +
          (planFin ? '; по плану — к ' + fmtDayShort(planFin) : '') + '.');
    return {
      spec: {
        kind: 'line', label: 'Задачи агентов: план и факт нарастающим итогом, пересчитанный план; справа — готово за день и средний темп',
        days: days, todayIdx: Math.min(n - 1, past - 1), title: 'всего',
        series: series, right: { title: 'в день', series: rightSeries },
        extra: function (j) {
          var p = planDay[j] ? 'по плану за день: ' + planDay[j] : '';
          if (fact[j] == null) return p;
          var g = plan[j] - fact[j];
          return [p, g > 0 ? 'отстаём на ' + g + ' задач' : 'в графике'].filter(Boolean).join('\n');
        }
      },
      note: note, enough: enough,
      legend: chartLegend([
        { t: 'По плану', c: 'var(--muted)', dash: true },
        { t: 'Готово на деле', c: 'var(--done)' }
      ].concat(series.length > 2 ? [{ t: 'Пересчитанный план — по темпу', c: 'var(--done)', dash: true }] : [])
        .concat([{ t: 'Готово за день (правая ось)', c: 'var(--deploy)' }])
        .concat(avg ? [{ t: 'Темп: среднее за 14 дн. и прогноз (правая ось)', c: 'var(--deploy)', dash: true }] : []))
    };
  }

  function closureWeeksData(rows, t, k) {
    var n = k || 8, now = new Date(startOfDay(t));
    var dow = (now.getDay() + 6) % 7;
    var ws0 = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow);
    var start = new Date(ws0.getFullYear(), ws0.getMonth(), ws0.getDate() - 7 * (n - 1));
    var counts = [];
    for (var i = 0; i < n; i++) counts.push(0);
    rows.forEach(function (w) {
      var d = w.data || w;
      if (!d || d.status !== 'done') return;
      var e = parseYmd(d.end);
      if (!e) return;
      var idx = Math.floor((startOfDay(e) - start.getTime()) / DAY / 7);
      if (idx >= 0 && idx < n) counts[idx]++;
    });
    var total = 0; counts.forEach(function (v) { total += v; });
    var mean = total / n, ahead = [];
    for (var a = 0; a < 4; a++) ahead.push(mean);
    return { from: start.getTime(), counts: counts, ahead: ahead, total: total, mean: mean, median: pMedian(counts) };
  }



  /* ── памятки: живые данные work/memo-* (паритет с классикой) ─────── */
  var OQM_ID = /^(?:[a-z][a-z0-9-]{1,30}-)?memo-[A-Za-z0-9_.~:@+-]{1,75}$/;
  // Невидимые и меняющие направление символы — метками ⟦U+…⟧, как у ссылок пунктов: владелец копирует и запускает
  // команду, а на экране такие символы не видны (агент мог подменить команду).
  var OQM_INVISIBLE = /(?![\uFE00-\uFE0F\u{E0100}-\u{E01EF}])\p{Default_Ignorable_Code_Point}|[\p{Cf}\p{Co}]|(?![\t\n\r])\p{Cc}/gu;
  function oqmReveal(s) {
    return String(s == null ? '' : s).replace(OQM_INVISIBLE, function (c) {
      var hex = c.codePointAt(0).toString(16).toUpperCase();
      while (hex.length < 4) hex = '0' + hex;
      return '⟦U+' + hex + '⟧';
    });
  }
  function oqmHidden(s) { OQM_INVISIBLE.lastIndex = 0; var r = OQM_INVISIBLE.test(String(s || '')); OQM_INVISIBLE.lastIndex = 0; return r; }
  function oqmPad(n) { return (n < 10 ? '0' : '') + n; }
  /** «Записал taibe-07, изменено 17.11 16:05» — кто и когда: памятку может переписать любой агент. */
  function oqmByline(m) {
    var parts = [];
    if (m.source) parts.push('Записал ' + oqmReveal(m.source));
    if (m.updatedAt > 0) {
      var d = new Date(m.updatedAt);
      parts.push((m.version > 1 ? 'изменено ' : 'записано ') + oqmPad(d.getDate()) + '.' + oqmPad(d.getMonth() + 1) + ' ' + oqmPad(d.getHours()) + ':' + oqmPad(d.getMinutes()));
    }
    return parts.join(', ');
  }
  function oqmStr(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }
  /** Памятки из снимка work: только kind memo с заголовком; порядок — order, затем дата, затем заголовок. */
  function oqmList(docs) {
    var out = [];
    (Array.isArray(docs) ? docs : []).forEach(function (d) {
      var x = d && d.data;
      if (!x || x.kind !== 'memo' || !OQM_ID.test(String(d.id)) || !oqmStr(x.title, 200).trim()) return;
      var cmds = (Array.isArray(x.cmds) ? x.cmds : []).filter(function (c) { return c && typeof c.cmd === 'string' && c.cmd.trim(); })
        .slice(0, 10).map(function (c) { return { label: oqmStr(c.label, 200), cmd: c.cmd.slice(0, 4000), hidden: oqmHidden(c.cmd) }; });
      out.push({
        id: d.id, title: oqmStr(x.title, 200), body: oqmStr(x.body, 4000), cmds: cmds, archived: x.archived === true,
        source: oqmStr(x.source, 80), version: typeof d.version === 'number' ? d.version : 0,
        updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : 0,
        order: typeof x.order === 'number' && isFinite(x.order) ? x.order : 1e9, added: oqmStr(x.added, 10),
      });
    });
    return out.sort(function (a, b) {
      return a.order - b.order || (a.added < b.added ? 1 : a.added > b.added ? -1 : 0) || (a.title < b.title ? -1 : 1);
    });
  }
  /** Абзацы текста: пустая строка делит абзацы, переносы внутри абзаца сохраняются (CSS pre-line). */
  function oqmParas(body) {
    return String(body || '').replace(/\r\n?/g, '\n').split(/\n\s*\n/).map(function (p) { return p.trim(); }).filter(Boolean);
  }
  var memoBusy = Object.create(null), memoErr = '', memoShown = '';
  function memoCopy(text, b) {
    function done(ok) {
      b.textContent = ok ? '✓ Скопировано' : 'Не скопировалось — выделите текст выше';
      setTimeout(function () { b.textContent = 'Скопировать'; }, 2500);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
      return;
    }
    var t = document.createElement('textarea');
    t.value = text;
    t.setAttribute('readonly', '');
    t.style.position = 'fixed';
    t.style.opacity = '0';
    document.body.appendChild(t);
    t.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    t.remove();
    done(ok);
  }
  function memoSave(m, on) {
    memoBusy[m.id] = 1;
    memoErr = '';
    renderMemos();
    fetch('/api/oq/v1/db/work/' + encodeURIComponent(m.id), {
      method: 'PATCH', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Ops-Csrf': '1' },
      body: JSON.stringify({ data: { archived: on } }),
    }).then(function (res) {
      if (!res.ok) return res.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.error || ('ошибка сервера ' + res.status)); });
      var doc = (LIVE.work || []).filter(function (w) { return w && w.id === m.id; })[0];
      if (doc && doc.data) doc.data.archived = on;
      renderMemos();
      loadLive();
    }).catch(function (e) {
      memoErr = 'Не сохранено: ' + (e && e.message && !/fetch|network|Load failed/i.test(e.message) ? e.message : 'нет связи с сервером') + '.';
    }).then(function () { delete memoBusy[m.id]; renderMemos(); });
  }
  function memoCardHtml(m) {
    var h = '<article class="memo">';
    h += '<h3>' + esc(oqmReveal(m.title)) + '</h3>';
    var by = oqmByline(m);
    if (by) h += '<p class="memo-by">' + esc(by) + '</p>';
    oqmParas(m.body).forEach(function (p) { h += '<p>' + esc(oqmReveal(p)) + '</p>'; });
    m.cmds.forEach(function (c, i) {
      h += '<div class="memo-cmd">';
      if (c.label) h += '<div class="memo-cmd-label">' + esc(oqmReveal(c.label)) + '</div>';
      h += '<pre><code>' + esc(oqmReveal(c.cmd)) + '</code></pre>';
      if (c.hidden) {
        // Скрытые символы в команде — не копировать: запущенная команда была бы не той, что видна.
        h += '<p class="memo-warn">В команде скрытые символы (метки ⟦U+…⟧) — не копируйте и не запускайте её; напишите агенту.</p>';
      } else {
        h += '<div class="memo-row"><button class="memo-btn" type="button" data-memo-copy="' + esc(m.id) + '" data-memo-cmd="' + i + '">Скопировать</button></div>';
      }
      h += '</div>';
    });
    h += '<div class="memo-row"><button class="memo-btn quiet" type="button" data-memo-arch="' + esc(m.id) + '" data-memo-on="' + (m.archived ? '0' : '1') + '"' + (memoBusy[m.id] ? ' disabled' : '') + '>' + (m.archived ? 'Вернуть' : 'Скрыть') + '</button></div>';
    h += '</article>';
    return h;
  }
  function renderMemos() {
    if (dlKind !== 'memos') return;
    var host = dlg.querySelector('#memo-host');
    if (!host) return;
    var all = oqmList(LIVE.work || []);
    // Снимок work меняется и без памяток (строки плана): окно не пересобирается — не закрываются «Скрытые», не
    // сбрасывается выделение команды.
    var key = JSON.stringify([all, memoErr, Object.keys(memoBusy), !!LIVE.err]);
    if (key === memoShown) return;
    memoShown = key;
    var shown = all.filter(function (m) { return !m.archived; }), hidden = all.filter(function (m) { return m.archived; });
    var html = '';
    if (memoErr) html += '<p class="memo-err">' + esc(memoErr) + '</p>';
    if (LIVE.err && !LIVE.loaded) html += '<p class="memo-err">Нет связи с базой — памятки не загружены.</p>';
    if (!shown.length) {
      html += '<p class="memo-empty">Памяток пока нет. Чтобы добавить, нажмите «Поставить задачу» и напишите: вынеси в памятки …</p>';
    } else {
      html += '<div class="memo-list">' + shown.map(memoCardHtml).join('') + '</div>';
    }
    if (hidden.length) {
      html += '<details class="memo-hidden"><summary>Скрытые (' + hidden.length + ')</summary><div class="memo-list">' + hidden.map(memoCardHtml).join('') + '</div></details>';
    }
    host.innerHTML = html;
  }

  /* ── загрузка данных ─────────────────────────────────────────────── */
  // Полный список очереди — 7,5 МБ items + 3,2 МБ checks + 0,7 МБ work, и прежний опрос качал его целиком каждые
  // 12–60 с: страница тормозила на разборе и перерисовке. Берём один полный /changes, дальше — дельта по курсору
  // (OPS-50): обычно пара килобайт, а не мегабайты. Курсор протух (410) — одно полное чтение заново.
  function docsFromMap(map) {
    return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) {
      return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
  }
  function applyQueueDelta(d) {
    if (d && d.full) {
      LIVE.docs = { items: {}, checks: {}, work: {} };
      var cols = d.collections || {};
      Object.keys(cols).forEach(function (c) {
        LIVE.docs[c] = LIVE.docs[c] || {};
        ((cols[c] && cols[c].docs) || []).forEach(function (doc) { LIVE.docs[c][doc.id] = doc; });
      });
    } else if (d && d.changes) {
      Object.keys(d.changes).forEach(function (c) {
        var m = LIVE.docs[c] || (LIVE.docs[c] = {});
        ((d.changes[c] && d.changes[c].docs) || []).forEach(function (doc) { m[doc.id] = doc; });
        ((d.changes[c] && d.changes[c].removed) || []).forEach(function (id) { delete m[id]; });
      });
    }
    if (d && d.cursor) LIVE.cursor = d.cursor;
  }
  function fetchQueueDelta() {
    var base = '/api/oq/v1/changes?col=items,checks,work';
    var url = base + (LIVE.cursor ? '&since=' + encodeURIComponent(LIVE.cursor) : '');
    return apiFetch(url).then(applyQueueDelta, function (err) {
      if (err && err.status === 410 && LIVE.cursor) {
        LIVE.cursor = '';
        LIVE.docs = { items: {}, checks: {}, work: {} };
        return apiFetch(base).then(applyQueueDelta);
      }
      throw err;
    });
  }

  function loadLive() {
    if (LIVE.loading) { LIVE.again = true; return; }
    LIVE.loading = true;
    Promise.all([
      fetchQueueDelta(),
      apiFetch('/api/oq/v1/products'),
      apiFetch('/api/oq/v1/files/summary').catch(function () { return { items: {} }; }),
      apiFetch('/api/oq/v1/prs').catch(function () { return { prs: [], error: 'нет связи' }; }),
      apiFetch('/api/oq/v1/team').catch(function () { return null; }),
      apiFetch('/api/oq/v1/team/cloud').catch(function () { return null; })
    ]).then(function (res) {
      LIVE.files = (res[2] && res[2].items) || {};
      LIVE.prs = res[3] || { prs: [] };
      LIVE.team = res[4] && typeof res[4] === 'object' ? res[4] : null;
      LIVE.cloud = res[5] && typeof res[5] === 'object' ? res[5] : null;
      LIVE.items = docsFromMap(LIVE.docs.items || {});
      LIVE.checks = {};
      docsFromMap(LIVE.docs.checks || {}).forEach(function (c) { LIVE.checks[c.id] = c.data || {}; });
      LIVE.work = docsFromMap(LIVE.docs.work || {});
      var prods = (res[1] && Array.isArray(res[1].products) ? res[1].products : []);
      LIVE.defaultProduct = res[1] && typeof res[1].default === 'string' ? res[1].default : 'hr-helper';
      PRODUCTS = prods.map(function (p) { return { id: p.slug, name: p.name || p.slug, boards: Array.isArray(p.boards) ? p.boards : [] }; });
      LIVE.wsProduct = {};
      PRODUCTS.forEach(function (p) { (p.boards || []).forEach(function (ws) { LIVE.wsProduct[ws] = p.id; }); });
      var ids = PRODUCTS.map(function (p) { return p.id; });
      if (!Array.isArray(state.products) || !state.products.length) state.products = ids.slice();
      state.products = state.products.filter(function (id) { return ids.indexOf(id) !== -1; });
      if (!state.products.length && ids.length) state.products = ids.slice();

      var openItems = [];
      LIVE.items.forEach(function (doc) {
        var d = doc.data || {};
        if (d.archived === true) return;
        var merged = Object.assign({}, d, LIVE.checks[doc.id] || {});
        var st = openState(String(d.kind || ''), merged);
        var it = mapItem(doc, LIVE.checks[doc.id] || {});
        it.state = st;
        var fl = LIVE.files[doc.id];
        if (fl && fl.files && fl.files.length) it.files = fl.files;
        it.ord = openItems.length + 1;
        openItems.push(it);
      });
      ITEMS = openItems;
      ITEMS.forEach(function (it) {
        var cc = LIVE.checks[it.id] || {};
        if (it.state === 'again') it.meta.unshift('ждёт вас снова');
        if (cc.agentStatus) it.meta.push((ST_LABEL[cc.agentStatus] || cc.agentStatus) + (cc.agentNote ? ': ' + String(cc.agentNote).slice(0, 80) : ''));
        if (it.dependsOn && it.dependsOn.length) {
          var blocked = it.dependsOn.filter(function (dep) { var d = ITEMS.filter(function (x) { return x.id === dep; })[0]; return !d || d.state === 'open'; });
          if (blocked.length) {
            it.blocked = blocked.map(function (dep) { var d = ITEMS.filter(function (x) { return x.id === dep; })[0]; return d ? d.title : dep; });
            blocked.forEach(function (dep) { it.meta.push('ждёт: ' + dep); });
          }
        }
        if (it.version) {
          var rec = itemSeen[it.id];
          if (!rec) { itemSeen[it.id] = { v: it.version, at: it.updatedAt || 0 }; saveSeen(); }
          else if (rec.v !== it.version || rec.at !== (it.updatedAt || 0)) it.updated = true;
        }
      });
      INBOX = openItems.filter(function (it) { return it.kind === 'inbox'; }).map(function (it) {
        var d = (LIVE.items.filter(function (x) { return x.id === it.id; })[0] || {}).data || {};
        var c = LIVE.checks[it.id] || {};
        var ib = d.inbox || {};
        var ts = (LIVE.items.filter(function (x) { return x.id === it.id; })[0] || {}).createdAt || parseYmd(d.added);
        var ist = openState('inbox', Object.assign({}, d, c));
        var when = d.scheduledAt && Date.parse(d.scheduledAt) > Date.now();
        return {
          id: it.id, type: ib.type || 'task', title: it.title, text: it.text,
          product: it.product, from: it.from, at: fmtAge(ts), sev: ib.severity || 'medium',
          urg: ib.urgency || 'queue', status: ist === 'done' ? 'done' : when ? 'later' : 'new'
        };
      });
      NOTIFS = answersInfo().sort(function (a, b) { return b.at - a.at; }).slice(0, 4).map(function (a, i) {
        return { id: 'n' + i, kind: 'success', title: 'Ответ сохранён', desc: (LIVE.items.filter(function (x) { return x.id === a.id; })[0] || {}).data ? ((LIVE.items.filter(function (x) { return x.id === a.id; })[0]).data.title || a.id) : a.id, at: fmtAge(a.at), read: false };
      });
      renderMemos();
      LIVE.loaded = true;
      LIVE.err = false;
      showLiveError(false);
      if (!LIVE.hashDone) { LIVE.hashDone = true; applyHash(); }
      renderNotifs();
      renderPickers();
      renderAll();
    }).catch(function () {
      LIVE.err = true;
      showLiveError(true);
      renderAll();
    }).then(function () {
      LIVE.loading = false;
      if (LIVE.again) { LIVE.again = false; loadLive(); }
    });
  }

  function showLiveError(on) {
    var el = document.getElementById('live-err');
    if (!el) {
      el = document.createElement('div');
      el.id = 'live-err';
      el.style.cssText = 'position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:60;background:#fde8e8;color:#8c2b2b;padding:10px 16px;border-radius:12px;font:13px system-ui;display:none;align-items:center;gap:12px;box-shadow:0 10px 30px rgba(0,0,0,.15)';
      el.innerHTML = 'Нет связи с базой — данных нет. <button type="button" style="border:0;background:transparent;color:inherit;text-decoration:underline;cursor:pointer">Обновить</button>';
      el.querySelector('button').addEventListener('click', function () { loadLive(); });
      document.body.appendChild(el);
    }
    el.style.display = on ? 'flex' : 'none';
  }

  function applyHash() {
    var m = /[#&]item=([^&]+)/.exec(location.hash || '');
    if (!m) return;
    var id = decodeURIComponent(m[1]);
    var it = ITEMS.filter(function (x) { return x.id === id; })[0];
    if (!it) return;
    if (state.products.indexOf(it.product) === -1) { state.products.push(it.product); save(); }
    state.page = 'queue';
    currentId = id;
  }

  /* ── общие куски живых страниц ─────────────────────────────────── */
  function liveProducts() { return PRODUCTS.slice(); }
  function openQueue() { return openAll(); }

  function activeAgentsCount() {
    var n = 0;
    ITEMS.forEach(function (it) { var c = LIVE.checks[it.id] || {}; if (['taken', 'doing', 'blocked'].indexOf(c.agentStatus) >= 0) n++; });
    return n;
  }
  function overdueItems() {
    var now = Date.now(), out = [];
    ITEMS.forEach(function (it) {
      var d = (LIVE.items.filter(function (x) { return x.id === it.id; })[0] || {}).data || {};
      if ((d.scheduledAt && Date.parse(d.scheduledAt) < now) || (it.scheduled && false)) out.push(it);
      else if (it.age && /дн/.test(it.age) && parseInt(it.age, 10) >= 2) out.push(it);
    });
    return out;
  }

  function liveDashboardHtml() {
    var open = openQueue();
    var byKind = {};
    KINDS.forEach(function (k) { byKind[k.id] = open.filter(function (it) { return it.kind === k.id; }).length; });
    var maxKind = Math.max.apply(null, KINDS.map(function (k) { return byKind[k.id] || 0; }).concat([1]));
    var range = periodRange();
    var days = range.days;
    var createdStamps = LIVE.items.map(function (doc) { return doc.createdAt || parseYmd((doc.data || {}).added); });
    var created = byDayCounts(days, createdStamps);
    var answered = answersInfo();
    var closed = byDayCounts(days, answered.map(function (a) { return a.at; }));
    var flowSpec = {
      kind: 'line', label: 'Поток задач: поступило и закрыто',
      days: days, height: 230, todayIdx: days.indexOf(startOfDay(Date.now())),
      series: [
        { name: 'Поступило', color: 'var(--accent)', vals: created, area: true },
        { name: 'Закрыто', color: 'var(--done)', vals: closed }
      ],
      extra: function (j) { return 'поступило: ' + created[j] + ' · закрыто: ' + closed[j]; }
    };
    var answeredWeek = answered.filter(function (a) { return a.at >= Date.now() - 7 * DAY; });
    var avgResp = avg(answered.filter(function (a) { return a.at >= Date.now() - 30 * DAY; }).map(function (a) { return a.resp; }));
    var waitOwner = open.filter(function (it) { return it.kind === 'decision' || it.kind === 'permit' || it.kind === 'inbox'; }).length;
    var overdue = overdueItems().length;
    var attention = open.slice().sort(function (a, b) { return (PRIO_ORDER.indexOf(prioOf(a))) - (PRIO_ORDER.indexOf(prioOf(b))); }).slice(0, 4);
    return '<div class="page-hero"><div><h2>Дашборд очереди</h2>' +
      '<p>Сводка по всей очереди: сколько открыто, что ждёт ответа владельца, как идёт поток и что требует внимания прямо сейчас.</p></div>' +
      '<div class="sp"><button class="btn" type="button" data-nav-jump="metrics">Метрики и графики</button><button class="btn" type="button" data-nav-jump="roadmap">Роадмап</button></div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Открыто в очереди</div><div class="v">' + open.length + '<small>пунктов</small></div><div class="d">' + (open.filter(function (it) { return it.scheduled; }).length) + ' ждут срока</div></div>' +
        '<div class="kpi"><div class="k">Ждут ответа владельца</div><div class="v">' + waitOwner + '<small>пунктов</small></div><div class="d">решения, разрешения, входящие</div></div>' +
        '<div class="kpi"><div class="k">В работе у агентов</div><div class="v">' + activeAgentsCount() + '<small>пунктов</small></div><div class="d">по статусам агентов</div></div>' +
        '<div class="kpi"><div class="k">Закрыто за неделю</div><div class="v">' + answeredWeek.length + '<small>пунктов</small></div><div class="d">' + (answered.filter(function (a) { return a.at >= Date.now() - 14 * DAY && a.at < Date.now() - 7 * DAY; }).length) + ' на прошлой</div></div>' +
        '<div class="kpi"><div class="k">Среднее время ответа</div><div class="v">' + (avgResp ? avgResp.toFixed(1) : '—') + '<small>ч</small></div><div class="d">за 30 дней</div></div>' +
        '<div class="kpi"><div class="k">Требуют внимания</div><div class="v">' + overdue + '<small>пунктов</small></div><div class="d">дольше 2 дней или просрочены</div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Поток задач, ' + range.n + ' дн.</h3><p class="sub">Поступило и закрыто по всем пунктам очереди. Наведите на график — все серии в выбранной точке.</p>' + periodBarHtml() + chartHost(flowSpec) +
          chartLegend([{ t: 'поступило', c: 'var(--accent)' }, { t: 'закрыто', c: 'var(--done)' }]) + '</div>' +
        '<div class="pcard"><h3>Очередь по типам</h3><p class="sub">Сколько открытых пунктов в каждом разделе.</p>' +
          hbars(KINDS.map(function (k) { return { label: k.label, value: byKind[k.id] || 0, max: maxKind, cls: k.id === 'decision' ? '' : k.id === 'merge' ? 'g' : k.id === 'server' ? 'o' : k.id === 'check' ? 'r' : '' }; })) +
          '<div class="legend"><span><i></i>решения</span><span><i class="g"></i>мёржи</span><span><i class="o"></i>сервер</span><span><i class="r"></i>проверки</span></div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>По продуктам</h3><p class="sub">Открытые пункты по продуктам.</p>' +
          hbars(PRODUCTS.map(function (p, i) { return { label: p.name, value: open.filter(function (it) { return it.product === p.id; }).length, max: Math.max(1, open.length), cls: ['', 'g', 'o'][i % 3] }; })) + '</div>' +
        '<div class="pcard"><h3>Требует внимания</h3><p class="sub">Приоритетные пункты очереди.</p>' +
          (attention.length ? attention.map(function (it) {
            return '<div class="set-row2"><span>' + esc(it.title) + '<small>от: ' + esc(it.from) + ' · ' + esc(it.age || 'сейчас') + '</small></span><span class="badge-p ' + (prioOf(it) === 'urgent' ? 'urgent' : prioOf(it) === 'high' ? 'high' : prioOf(it) === 'medium' ? 'medium' : 'low') + '">' + esc(kindShort(it.kind)) + '</span></div>';
          }).join('') : '<div class="empty">Открытых пунктов нет.</div>') + '</div>' +
      '</div>';
  }
  function kindShort(id) { for (var i = 0; i < KINDS.length; i++) if (KINDS[i].id === id) return KINDS[i].label; return id; }

  function liveMetricsHtml() {
    var range = periodRange();
    var days = range.days, n = range.n;
    var createdStamps = LIVE.items.map(function (doc) { return doc.createdAt || parseYmd((doc.data || {}).added); });
    var created = byDayCounts(days, createdStamps);
    var answered = answersInfo();
    var closed = byDayCounts(days, answered.map(function (a) { return a.at; }));
    var respByDay = days.map(function (d0) {
      var from = d0, to = d0 + DAY;
      var list = answered.filter(function (a) { return a.at >= from && a.at < to && a.resp != null; }).map(function (a) { return a.resp; });
      return avg(list);
    });
    var open = openQueue();
    var overdue = overdueItems().length;
    var totalCreated = created.reduce(function (a, b) { return a + b; }, 0);
    var totalClosed = closed.reduce(function (a, b) { return a + b; }, 0);
    var periodFrom = days[0], periodTo = days[n - 1] + DAY;
    var periodAnswers = answered.filter(function (a) { return a.at >= periodFrom && a.at < periodTo; });
    var avgResp = avg(periodAnswers.map(function (a) { return a.resp; }));
    var products = PRODUCTS.map(function (p) {
      var openCount = open.filter(function (it) { return it.product === p.id; }).length;
      var closedCount = periodAnswers.filter(function (a) { return a.product === p.id; }).length;
      var avgR = avg(periodAnswers.filter(function (a) { return a.product === p.id; }).map(function (a) { return a.resp; }));
      var over = open.filter(function (it) { return it.product === p.id; }).filter(function (it) { return /дн/.test(it.age || '') && parseInt(it.age, 10) >= 2; }).length;
      return { p: p, open: openCount, closed: closedCount, resp: avgR, overdue: over };
    });
    var flowSpec = {
      kind: 'line', label: 'Поток задач: поступило и закрыто',
      days: days, height: 236, todayIdx: days.indexOf(startOfDay(Date.now())),
      series: [
        { name: 'Поступило', color: 'var(--accent)', vals: created, area: true },
        { name: 'Закрыто', color: 'var(--done)', vals: closed, area: true }
      ],
      extra: function (j) { return 'всего за день: ' + (created[j] + closed[j]) + ' · разница: ' + (created[j] - closed[j]); }
    };
    var respSpec = {
      kind: 'line', label: 'Время ответа владельца, часы', days: days, height: 236,
      dec: 1,
      series: [{ name: 'Часы ответа', color: 'var(--deploy)', vals: respByDay, area: true }],
      extra: function (j) {
        if (!respByDay[j]) return '';
        return respByDay[j] <= 4 ? 'в пределах цели ≤ 4 ч' : 'выше цели ≤ 4 ч на ' + pFmt(respByDay[j] - 4, 1) + ' ч';
      }
    };
    var cumulSpec = {
      kind: 'line', label: 'Накопительный итог закрытых',
      days: days, height: 220,
      series: [{ name: 'Накопительно закрыто', color: 'var(--done)', vals: cumulative(closed), area: true }],
      extra: function (j) { return 'закрыто за день: ' + closed[j]; }
    };
    var ownerBlock = ownerChartHtml(range);
    var ownerLegend = ownerChartLegend(range);
    var plan = planChartData();
    var planBlock = plan
      ? '<p class="sub">' + esc(plan.note) + '</p>' + chartHost(plan.spec) + plan.legend
      : '<div class="empty">Нет задач с планом.</div>';
    return '<div class="page-hero"><div><h2>Метрики и графики</h2>' +
      '<p>Динамика очереди и конвейера на живых данных. Период — пресетом или своим диапазоном дат; наведите на график, чтобы увидеть все серии в выбранной точке.</p></div>' +
      '<div class="sp">' + periodBarHtml() + '</div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Поступило за период</div><div class="v">' + totalCreated + '<small>пунктов</small></div><div class="d"><span class="up">в среднем ' + (totalCreated / Math.max(1, n)).toFixed(1) + ' в день</span></div></div>' +
        '<div class="kpi"><div class="k">Закрыто за период</div><div class="v">' + totalClosed + '<small>пунктов</small></div><div class="d">' + (totalCreated ? Math.round(totalClosed / totalCreated * 100) + '% от поступивших' : '—') + '</div></div>' +
        '<div class="kpi"><div class="k">Среднее время ответа</div><div class="v">' + (avgResp ? avgResp.toFixed(1) : '—') + '<small>ч</small></div><div class="d">цель ≤ 4 ч</div></div>' +
        '<div class="kpi"><div class="k">Открыто сейчас</div><div class="v">' + open.length + '<small>пунктов</small></div><div class="d">из них ' + overdue + ' требуют внимания</div></div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Поток: поступило и закрыто</h3><p class="sub">По всей очереди, ' + esc(range.preset === 'custom' ? range.from + ' – ' + range.to : range.n + ' дней') + '.</p>' + chartHost(flowSpec) +
          chartLegend([{ t: 'поступило', c: 'var(--accent)' }, { t: 'закрыто', c: 'var(--done)' }]) + '</div>' +
        '<div class="pcard"><h3>Время ответа владельца</h3><p class="sub">Часы от постановки до ответа, по дням; цель — не больше 4 ч.</p>' + chartHost(respSpec) +
          chartLegend([{ t: 'часы ответа', c: 'var(--deploy)' }, { t: 'цель ≤ 4 ч' }]) + '</div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Ваша очередь по дням</h3><p class="sub">Нарастающим итогом: поставлено вам и закрыто вами; справа — сколько пришло за день, медиана за 14 дней и прогноз на 30 дней.</p>' + ownerBlock + ownerLegend + '</div>' +
        '<div class="pcard"><h3>Задачи агентов: план и факт</h3><p class="sub">Нарастающим итогом по строкам плана; пунктир от сегодня — пересчитанный план по темпу за 14 дней.</p>' + planBlock + '</div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Метрики по продуктам</h3><p class="sub">Открытые пункты, закрытые за период и среднее время ответа.</p>' +
          '<table class="tbl"><thead><tr><th>Продукт</th><th class="num">Открыто</th><th class="num">Закрыто</th><th class="num">Ответ</th><th class="num">Просрочено</th></tr></thead><tbody>' +
          products.map(function (x) { return '<tr><td>' + esc(x.p.name) + '</td><td class="num">' + x.open + '</td><td class="num">' + x.closed + '</td><td class="num">' + (x.resp ? x.resp.toFixed(1) + ' ч' : '—') + '</td><td class="num">' + x.overdue + '</td></tr>'; }).join('') +
          '</tbody></table></div>' +
        '<div class="pcard"><h3>Типы открытых пунктов</h3><p class="sub">Сколько сейчас ждут в каждом разделе.</p>' +
          hbars(KINDS.map(function (k) { return { label: k.label, value: open.filter(function (it) { return it.kind === k.id; }).length, max: Math.max(1, open.length), cls: k.id === 'merge' ? 'g' : k.id === 'server' ? 'o' : k.id === 'check' ? 'r' : '' }; })) + '</div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Закрыто по продуктам</h3><p class="sub">Доля продуктов в закрытых пунктах за период.</p>' +
          donutHtml(PRODUCTS.map(function (p, i) { return { label: p.name, value: products[i] ? products[i].closed : 0, color: ['var(--accent)', 'var(--done)', 'var(--deploy)'][i % 3] }; }), 'закрыто') + '</div>' +
        '<div class="pcard"><h3>Накопительный итог закрытых</h3><p class="sub">Сколько закрыто с начала периода.</p>' +
          chartHost(cumulSpec) + chartLegend([{ t: 'накопительно', c: 'var(--done)' }]) + '</div>' +
      '</div>';
  }

  function weeksBack(k) {
    var out = [], now = new Date(startOfDay(Date.now()));
    var dow = (now.getDay() + 6) % 7;
    var mon = now.getTime() - dow * DAY;
    for (var i = k - 1; i >= 0; i--) out.push(mon - i * 7 * DAY);
    return out;
  }
  function liveVersions() {
    var groups = {};
    workRows().forEach(function (w) {
      var d = w.data || {};
      var ver = d.ver || 'outside';
      var g = groups[ver] || (groups[ver] = { ver: ver, done: 0, total: 0, late: 0, due: 0, titles: [], end: 0 });
      g.total++;
      if (parseYmd(d.planEnd) && parseYmd(d.planEnd) <= Date.now()) g.due++;
      if (d.status === 'done') { g.done++; if (g.titles.length < 4) g.titles.push(d.title); if (d.end) g.end = Math.max(g.end, parseYmd(d.end)); }
      else if (parseYmd(d.planEnd) && parseYmd(d.planEnd) < Date.now()) g.late++;
    });
    return groups;
  }
  function versionOrder(v) {
    var order = ['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'outside'];
    return Object.keys(v).sort(function (a, b) { var ia = order.indexOf(a), ib = order.indexOf(b); if (ia === -1) ia = 50; if (ib === -1) ib = 50; return ia - ib || a.localeCompare(b); });
  }
  function verplan() {
    var doc = LIVE.work.filter(function (w) { return w.id === 'plans-versions'; })[0];
    return (doc && doc.data) || null;
  }
  function liveStackVersions() {
    var v = liveVersions();
    return versionOrder(v).map(function (k) {
      var g = v[k];
      return { label: g.ver === 'outside' ? 'вне версий' : g.ver, total: g.total, right: g.done + '/' + g.total, segs: [
        { label: 'сделано', value: g.done, color: 'var(--done)' },
        { label: 'открыто', value: Math.max(0, g.total - g.done - g.late), color: 'var(--accent)' },
        { label: 'просрочено', value: g.late, color: 'var(--warn)' }
      ].filter(function (s) { return s.value > 0; }) };
    });
  }

  /* ── «Ход работ»: строки, карточки t-boards, разрезы, сессии — паритет с классикой ── */
  var PULT_TB_URL = 'https://d4dev.admin.hrhelper.space';
  var PULT_CARD_KEY = /^([A-Z][A-Z0-9]{0,15})-\d{1,7}$/;
  var PULT_CARD_WS = /^[a-z0-9][a-z0-9-]{0,59}$/;
  var PULT_CARD_DONE = /^(закрыто|выполненные|завершённые|done|closed)$/i;
  var PULT_CARD_REVIEW = /^(на ревью|in-review)$/i;
  function pPlural(n, one, few, many) {
    var a = n % 10, b = n % 100;
    return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
  }
  function pultCleanCards(list) {
    if (!Array.isArray(list)) return [];
    var seen = {};
    return list.slice(0, 150).map(function (c) {
      if (!c || typeof c !== 'object') return null;
      var board = typeof c.key === 'string' && PULT_CARD_KEY.test(c.key) && typeof c.ws === 'string' && PULT_CARD_WS.test(c.ws);
      var old = !board && typeof c.id === 'string' && /^[0-9a-f]{32}$/.test(c.id);
      var uid = board ? c.ws + '/' + c.key : old ? c.id : '';
      if (!uid || seen[uid]) return null;
      seen[uid] = 1;
      var st = typeof c.st === 'string' ? c.st : '';
      return {
        key: board ? c.key : '', ws: board ? c.ws : '', archived: old,
        t: typeof c.t === 'string' ? c.t : '', k: c.k === 'bug' ? 'bug' : 'task',
        s: typeof c.s === 'string' ? c.s : '', st: st,
        c: typeof c.c === 'string' ? c.c : '', mark: typeof c.mark === 'string' ? c.mark : '',
        closed: c.closed === true || PULT_CARD_DONE.test(st),
        review: c.review === true || PULT_CARD_REVIEW.test(st)
      };
    }).filter(Boolean);
  }
  function pultRow(w) {
    var d = w.data || {};
    return {
      id: w.id, product: w.product || '', title: String(d.title || w.id), track: d.track || '',
      status: d.status || 'planned', who: d.who || '', ver: d.ver || '',
      planStart: d.planStart || '', planEnd: d.planEnd || '', basePlanEnd: d.basePlanEnd || '',
      start: d.start || '', end: d.end || '', note: d.note || '', eta: d.eta || '',
      milestone: d.milestone === true, cards: pultCleanCards(d.cards)
    };
  }
  function pultRows() { return workRows().map(pultRow); }
  function pDiffD(a, b) { return Math.round((a - b) / DAY); }
  function pPlanEndOf(w) { return parseYmd(w.basePlanEnd || w.planEnd) || null; }
  function pLagOf(w, today) {
    var pe = pPlanEndOf(w); if (!pe) return null;
    var e = parseYmd(w.end);
    if (e) return pDiffD(e, pe);
    if (w.status === 'done') return today > pe ? null : 0;
    return today > pe ? pDiffD(today, pe) : 0;
  }
  function pEtaLate(w) {
    var pe = parseYmd(w.planEnd), eta = parseYmd(w.eta);
    return w.status !== 'done' && pe && eta && eta > pe ? pDiffD(eta, pe) : 0;
  }
  function pStateOf(w) { return w.status === 'done' ? 'done' : (w.status === 'doing' || w.status === 'taken') ? 'doing' : w.status === 'blocked' ? 'blocked' : 'planned'; }
  function pFmtD(ts) { return ts ? fmtDayShort(ts) : '—'; }
  function pRangeText(a, b) {
    var x = parseYmd(a), y = parseYmd(b);
    if (!x && !y) return '—';
    if (!y || (x && x === y)) return pFmtD(x || y);
    if (!x) return 'до ' + pFmtD(y);
    return pFmtD(x) + ' – ' + pFmtD(y);
  }
  function pultTrackName(id) { var t = workTracks(); return t[id] || id || '—'; }
  function pultBoards() {
    var out = {};
    LIVE.work.forEach(function (w) {
      var d = w && w.data;
      if (!d || d.kind !== 'boards' || typeof d.ws !== 'string') return;
      if (!out[d.ws] || String(d.at || '') > String(out[d.ws].at || '')) out[d.ws] = d;
    });
    return out;
  }
  function pultHasSectors(boards) {
    return Object.keys(boards).some(function (ws) { return Array.isArray(boards[ws].sectors) && boards[ws].sectors.length > 0; });
  }
  function pultSectors(boards) {
    var at = {};
    Object.keys(boards).forEach(function (ws) {
      (boards[ws].sectors || []).forEach(function (s, i) {
        if (!s || typeof s.id !== 'string') return;
        (Array.isArray(s.keys) ? s.keys : []).forEach(function (k) {
          var id = ws + '/' + k;
          if (!at[id]) at[id] = { id: ws + '#' + s.id, name: String(s.name || s.id), order: i };
        });
      });
    });
    return at;
  }
  function pultProjectName(boards, ws, slug) {
    var b = boards[ws], list = b && Array.isArray(b.projects) ? b.projects : [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].slug === slug && list[i].name) return slug + ' · ' + list[i].name;
    return slug;
  }
  function pultRowProduct(w) {
    var def = LIVE.defaultProduct || 'hr-helper', boards = LIVE.wsProduct || {};
    var prefix = '';
    PRODUCTS.forEach(function (p) {
      if (p.id === def || typeof w.id !== 'string') return;
      if (w.id.indexOf('w-' + p.id + '-') === 0 || w.id.indexOf(p.id + '-w-') === 0) prefix = p.id;
    });
    if (prefix) return prefix;
    var p = '';
    (w.cards || []).forEach(function (c) {
      var q = c.ws ? boards[c.ws] : '';
      if (!q) return;
      if (p && q !== p) { p = '~'; return; }
      if (p !== '~') p = q;
    });
    return p && p !== '~' ? p : (w.product || def);
  }
  function pultCardStats() {
    var d = null;
    LIVE.work.forEach(function (w) {
      var x = w && w.data;
      if (!x || x.kind !== 'stats') return;
      if (!d || w.id === 'cards-stats') d = x;
    });
    if (!d) return null;
    function n(v) { v = Number(v); return isFinite(v) && v >= 0 ? Math.min(Math.round(v), 1e6) : 0; }
    function pick(o, keys) { var r = {}; keys.forEach(function (k) { r[k] = n(o && o[k]); }); return r; }
    var hist = Array.isArray(d.history) ? d.history.filter(function (h) { return h && typeof h.d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(h.d); })
      .slice(-400).map(function (h) { return { d: h.d, bugs: n(h.bugs), tasks: n(h.tasks), inPlan: n(h.inPlan) }; }) : [];
    return {
      at: typeof d.at === 'string' ? d.at.slice(0, 30) : '',
      bugs: pick(d.bugs, ['critical', 'high', 'medium', 'low', 'none']),
      tasks: pick(d.tasks, ['P0', 'P1', 'P2', 'P3', 'none']),
      inPlan: n(d.inPlan), notInPlan: n(d.notInPlan), halfBaked: n(d.halfBaked), history: hist
    };
  }
  /* Карточки t-boards по продуктам, внутри продукта — по разрезу project/sector/track (как cardsBy классики). */
  function pultCardsBy(rows, how, boards, today) {
    var seen = {}, list = [], sectorOf = how === 'sector' ? pultSectors(boards) : null, ymdToday = ymd(today);
    function tally() { return { c: { closed: 0, review: 0, open: 0 }, total: 0, due: 0 }; }
    function bump(t, x) { t.total++; t.c[x.closed ? 'closed' : x.review ? 'review' : 'open']++; if (x.due) t.due++; }
    function byTotal(a, b) { return (a.id === '~') - (b.id === '~') || b.total - a.total || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0); }
    rows.forEach(function (w) {
      var home = pultRowProduct(w), pe = w.basePlanEnd || w.planEnd;
      var due = typeof pe === 'string' && !!pe && pe.slice(0, 10) <= ymdToday;
      (w.cards || []).forEach(function (c) {
        if (c.archived || !c.ws || !c.key) return;
        var uid = c.ws + '/' + c.key, x = seen[uid];
        if (x) { x.due = x.due || due; return; }
        var g = null;
        if (how === 'project') {
          var m = PULT_CARD_KEY.exec(c.key), slug = m ? m[1] : c.key;
          g = { id: c.ws + '/' + slug, name: pultProjectName(boards, c.ws, slug) };
        } else if (how === 'sector') {
          var s = sectorOf[c.ws + '/' + c.key];
          g = s ? { id: s.id, name: s.name } : { id: '~', name: 'Вне секторов' };
        } else if (how === 'track') {
          g = { id: w.track || '~', name: pultTrackName(w.track) };
        }
        var p = c.ws && LIVE.wsProduct && LIVE.wsProduct[c.ws] ? LIVE.wsProduct[c.ws] : home;
        x = seen[uid] = { p: p, g: g, due: due, closed: !!c.closed, review: !!c.review };
        list.push(x);
      });
    });
    var prods = {}, out = [];
    list.forEach(function (x) {
      var p = prods[x.p];
      if (!p) { p = prods[x.p] = Object.assign(tally(), { id: x.p, name: prodName(x.p), groups: [], at: {} }); out.push(p); }
      bump(p, x);
      if (!x.g) return;
      var g = p.at[x.g.id];
      if (!g) { g = p.at[x.g.id] = Object.assign(tally(), { id: x.g.id, name: x.g.name }); p.groups.push(g); }
      bump(g, x);
    });
    out.forEach(function (p) { delete p.at; p.groups.sort(byTotal); });
    return out.sort(byTotal);
  }
  function pultWorkData() {
    var rows = pultRows(), now = Date.now(), today = startOfDay(now);
    var states = { done: 0, doing: 0, blocked: 0, planned: 0 };
    rows.forEach(function (w) { states[pStateOf(w)]++; });
    var lag = { late: 0, days: 0, closedLate: 0, onTime: 0 };
    rows.forEach(function (w) {
      var l = pLagOf(w, today);
      if (l === 0) { lag.onTime++; return; }
      if (l == null) return;
      if (pStateOf(w) === 'done' || parseYmd(w.end)) { if (l > 0) lag.closedLate++; }
      else if (l > 0) { lag.late++; lag.days += l; }
    });
    var ms = rows.filter(function (w) { return w.milestone; });
    var pr = null;
    if (LIVE.prs && !LIVE.prs.none && !LIVE.prs.error) pr = pPrPoints(Array.isArray(LIVE.prs.prs) ? LIVE.prs.prs : [], now);
    var cp = { dated: 0, undated: 0, owner: 0 };
    rows.forEach(function (w) {
      (w.cards || []).forEach(function (c) {
        if (c.closed || c.archived) return;
        if (w.who === 'owner') cp.owner++;
        else if (w.planEnd) cp.dated++;
        else cp.undated++;
      });
    });
    var owner = ownerChartData(periodRange()).summary;
    return {
      rows: rows, now: now, today: today, cards: pultCardStats(), boards: pultBoards(),
      owner: owner, states: states, lag: lag, ms: ms,
      msDone: ms.filter(function (w) { return w.status === 'done'; }).length,
      pr: pr, cp: cp
    };
  }
  function pultKpiTiles(d) {
    var tiles = [];
    tiles.push({ k: 'Ваша очередь', v: d.owner.done + '<small>из ' + d.owner.total + '</small>', d: 'закрыто · ждут вас ' + Math.max(0, d.owner.total - d.owner.done) });
    tiles.push({ k: 'Задачи агентов', v: d.states.done + '<small>из ' + d.rows.length + '</small>', d: 'сделано · в работе ' + d.states.doing + ' · ждут ' + d.states.blocked + ' · в плане ' + d.states.planned });
    tiles.push({ k: 'Просрочено сейчас', v: d.lag.late + '<small>строк</small>', d: 'в сумме +' + d.lag.days + ' дн. · ещё ' + d.lag.closedLate + ' закрыто с опозданием' });
    tiles.push({ k: 'Медиана ожидания мёржа', v: (d.pr && d.pr.median ? pFmt(d.pr.median, 1) : '—') + '<small>ч</small>', d: d.pr ? 'PR за 7 дней: ' + d.pr.merged7 : 'нет данных GitHub' });
    tiles.push({ k: 'Вехи', v: d.msDone + '<small>из ' + d.ms.length + '</small>', d: 'вех достигнуто' });
    if (d.cards) {
      var b = d.cards.bugs, t = d.cards.tasks;
      tiles.push({ k: 'Ошибок открыто на досках', v: String(b.critical + b.high + b.medium + b.low + b.none), d: 'critical ' + b.critical + ' · high ' + b.high + ' · medium ' + b.medium + ' · low ' + b.low });
      tiles.push({ k: 'Задач открыто на досках', v: String(t.P0 + t.P1 + t.P2 + t.P3 + t.none), d: 'P0 ' + t.P0 + ' · P1 ' + t.P1 + ' · P2 ' + t.P2 + ' · P3 ' + t.P3 });
    }
    if (d.cp.dated + d.cp.undated + d.cp.owner) {
      tiles.push({ k: 'Открытых карточек со сроком', v: d.cp.dated + '<small>из ' + (d.cp.dated + d.cp.undated + d.cp.owner) + '</small>', d: 'без срока ' + d.cp.undated + ' · ждут вашего решения ' + d.cp.owner + (d.cards ? ' · вне плана ' + d.cards.notInPlan : '') });
    }
    return tiles;
  }
  function pultKpiHtml(tiles) {
    return '<div class="kpis">' + tiles.map(function (t) {
      return '<div class="kpi"><div class="k">' + esc(t.k) + '</div><div class="v">' + t.v + '</div><div class="d">' + esc(t.d) + '</div></div>';
    }).join('') + '</div>';
  }
  function pultSplitSelect(attr, val, hasSectors) {
    var opts = [['project', 'по проектам t-boards'], ['sector', 'по секторам t-boards' + (hasSectors ? '' : ' — карты ещё нет')], ['track', 'по блокам (направлениям)'], ['product', 'только продукты']];
    return '<label class="pick">Разрез <select class="pult-pick" ' + attr + '>' + opts.map(function (o) {
      return '<option value="' + o[0] + '"' + (val === o[0] ? ' selected' : '') + (o[0] === 'sector' && !hasSectors ? ' disabled' : '') + '>' + esc(o[1]) + '</option>';
    }).join('') + '</select></label>';
  }
  function pultStatusHtml(d, how) {
    var r = pultCardsBy(d.rows, how, d.boards, d.today);
    var total = 0, closed = 0, due = 0;
    r.forEach(function (p) { total += p.total; closed += p.c.closed; due += p.due; });
    var legend = '<div class="chart-legend"><span><i style="background:var(--done)"></i>закрыто</span><span><i style="background:var(--deploy)"></i>на ревью — ждёт вашего «да»</span><span><i style="background:var(--line)"></i>открыто</span><span><i class="tick"></i>по плану закрыто к сегодня</span></div>';
    if (!total) return { html: legend + '<div class="empty">К задачам агентов карточки t-boards ещё не прикреплены.</div>', total: total, closed: closed, due: due };
    function rowHtml(x, sub) {
      var c = x.c, late = c.closed < x.due;
      function pct(v) { return (v * 100 / Math.max(1, x.total)).toFixed(1) + '%'; }
      var tip = x.name + ' · закрыто ' + c.closed + ' из ' + x.total + (c.review ? ' · на ревью ' + c.review : '') + ' · открыто ' + c.open + ' · по плану к сегодня ' + x.due + (late ? ' — отстаём на ' + (x.due - c.closed) : '');
      return '<div class="hb ' + (sub ? 'hb-sub' : 'hb-prod') + '" title="' + esc(tip) + '">' +
        '<span class="hb-name">' + esc(x.name) + '</span>' +
        '<div class="hb-bar rd">' + (c.closed ? '<span style="width:' + pct(c.closed) + ';background:var(--done)"></span>' : '') +
        (c.review ? '<span style="width:' + pct(c.review) + ';background:var(--deploy)"></span>' : '') +
        (x.due ? '<i class="rd-plan" style="left:' + pct(x.due) + '"></i>' : '') + '</div>' +
        '<span class="hb-val' + (late ? ' is-late' : '') + '">' + c.closed + ' из ' + x.total + ' · план ' + x.due + '</span></div>';
    }
    var html = legend + '<div class="hbars">' + r.map(function (p) {
      return rowHtml(p, false) + (how === 'product' ? '' : (p.groups || []).map(function (g) { return rowHtml(g, true); }).join(''));
    }).join('') + '</div>';
    var bare = d.rows.filter(function (w) { return !(w.cards || []).some(function (c) { return c.ws && !c.archived; }); }).length;
    if (bare) html += '<p class="empty">Без карточек t-boards: ' + bare + ' ' + pPlural(bare, 'задача', 'задачи', 'задач') + ' — в готовность не входят.</p>';
    return { html: html, total: total, closed: closed, due: due };
  }
  function pultCardsChartHtml(d, how) {
    var r = pultCardsBy(d.rows, how, d.boards, d.today);
    var KS = [['closed', 'закрыто', 'var(--done)'], ['review', 'на ревью — ждёт вашего «да»', 'var(--deploy)'], ['open', 'открыто', 'var(--line)']];
    var legend = '<div class="chart-legend">' + KS.map(function (k) { return '<span><i style="background:' + k[2] + '"></i>' + esc(k[1]) + '</span>'; }).join('') + '</div>';
    if (!r.length) return legend + '<div class="empty">К строкам плана карточки ещё не прикреплены.</div>';
    var max = 1;
    r.forEach(function (p) { if (p.total > max) max = p.total; });
    function rowHtml(x, sub) {
      var segs = KS.filter(function (k) { return x.c[k[0]] > 0; }).map(function (k) {
        return '<span style="flex:' + x.c[k[0]] + ' 1 0;background:' + k[2] + '" title="' + esc(x.name + ': ' + k[1] + ' — ' + x.c[k[0]] + ' из ' + x.total) + '"></span>';
      }).join('');
      var tip = x.name + ' · закрыто ' + x.c.closed + ' из ' + x.total + (x.c.review ? ' · на ревью ' + x.c.review : '') + ' · открыто ' + x.c.open;
      return '<div class="hb ' + (sub ? 'hb-sub' : 'hb-prod') + '" title="' + esc(tip) + '">' +
        '<span class="hb-name">' + esc(x.name) + '</span>' +
        '<div class="hb-bar"><div class="hb-stack" style="width:' + Math.max(4, x.total * 100 / max).toFixed(1) + '%">' + segs + '</div></div>' +
        '<span class="hb-val">' + x.c.closed + ' из ' + x.total + '</span></div>';
    }
    return legend + '<div class="hbars">' + r.map(function (p) {
      return rowHtml(p, false) + (how === 'product' ? '' : (p.groups || []).map(function (g) { return rowHtml(g, true); }).join(''));
    }).join('') + '</div>';
  }
  function pultCardsTrend(d) {
    var st = d.cards;
    if (!st || !Array.isArray(st.history) || st.history.length < 2) return '';
    var h = st.history.slice().sort(function (a, b) { return a.d < b.d ? -1 : 1; });
    var spec = {
      kind: 'line', label: 'Открытые карточки t-boards по дням сверок', days: h.map(function (x) { return parseYmd(x.d); }),
      todayIdx: -1, height: 200, series: [
        { name: 'Ошибки', color: 'var(--deploy)', vals: h.map(function (x) { return x.bugs; }) },
        { name: 'Задачи', color: 'var(--done)', vals: h.map(function (x) { return x.tasks; }) }
      ],
      extra: function (j) { return h[j].inPlan ? 'в плане: ' + h[j].inPlan : ''; }
    };
    return '<div class="cards-trend"><p class="sub">Незакрытые карточки t-boards (включая «на ревью») в дни сверок — из сводки, которую агенты обновляют при каждой сверке с досками.</p>' +
      chartHost(spec) + chartLegend([{ t: 'Ошибки открыты', c: 'var(--deploy)' }, { t: 'Задачи открыты', c: 'var(--done)' }]) + '</div>';
  }
  function pultPrBlock(d) {
    var prSrc = LIVE.prs;
    if (!prSrc) return { html: '<div class="empty">Загружаю PR из GitHub…</div>', median: '—', merged7: 0 };
    if (prSrc.none) return { html: '<div class="empty">PR другого продукта — источник только у HR.</div>', median: '—', merged7: 0 };
    if (prSrc.error) return { html: '<div class="empty">Нет данных GitHub: ' + esc(prSrc.error) + '</div>', median: '—', merged7: 0 };
    var pr = pPrPoints(Array.isArray(prSrc.prs) ? prSrc.prs : [], d.now);
    var median = pr.median ? pFmt(pr.median, 1) : '—';
    if (!pr.pts.length) return { html: '<div class="empty">За 7 дней PR не было.</div>', median: median, merged7: pr.merged7, pr: pr };
    var sc = pPrCap(pr.pts);
    var x0 = Math.min.apply(null, pr.pts.map(function (p) { return pDayOf(p.c.getTime()); }));
    var spec = {
      kind: 'scatter', label: 'Время от открытия PR до мёржа, часы; шкала до 36 ч, дольше — на верхней линии',
      points: pr.pts, yMax: sc.ymax, over: sc.over, height: 240, x0: x0, x1: d.today + DAY
    };
    var html = chartHost(spec) + chartLegend([
      { t: 'PR из этой очереди', c: 'var(--done)' },
      { t: 'PR других сессий', c: 'var(--accent)' },
      sc.over ? { t: '▲ дольше 36 ч — на верхней линии' } : null
    ]);
    return { html: html, median: median, merged7: pr.merged7, pr: pr };
  }
  function pultTqBlock() {
    var tqDoc = LIVE.work.filter(function (w) { return w.id === 'task-queue' && w.data && w.data.kind === 'taskqueue'; })[0];
    if (!tqDoc) return '<div class="empty">Очередь задач ещё не пересчитана — документ work/task-queue.</div>';
    var v = tqDoc.data.version, items = Array.isArray(tqDoc.data.items) ? tqDoc.data.items.slice(0, 8) : [];
    var head = v && v.number
      ? '<div class="set-row2"><span>Номер версии Lavaeon</span><span class="ver-badge g">' + esc(v.number) + '</span></div>'
      : '<div class="empty">Версионирование не задано.</div>';
    var list = items.length ? '<table class="tbl"><thead><tr><th class="num">#</th><th>Карточка</th><th class="num">Вес</th><th>Срок</th></tr></thead><tbody>' +
      items.map(function (c, i) { return '<tr><td class="num">' + (i + 1) + '</td><td>' + esc((c.key || '') + ' ' + (c.t || '')) + '</td><td class="num">' + esc(String(c.w == null ? '—' : c.w)) + '</td><td class="num">' + (c.due ? esc(fmtDayShort(parseYmd(c.due))) : '—') + '</td></tr>'; }).join('') +
      '</tbody></table>' : '<div class="empty">Открытых карточек в очереди нет.</div>';
    return head + list;
  }
  /* «Сессии» — снимок сессий Mac (GET /sessions), та же разметка, что в классике (sessions-pure.ts). */
  var PULT_SESS_URL = '/api/oq/v1/sessions', PULT_SESS_OPEN = 'pult-sess-open';
  var PULT_SESS_STATUS = { busy: 'работает', idle: 'простаивает', waiting: 'ждёт ввода', shell: 'оболочка' };
  var PULT_SESS_ACK = { ack: 'наследник принял', wait: 'ждёт приёма', gone: 'предшественник закрыт' };
  function pultSessOpen() { try { return localStorage.getItem(PULT_SESS_OPEN) === '1'; } catch (e) { return false; } }
  function pultSessSaveOpen(on) { try { if (on) localStorage.setItem(PULT_SESS_OPEN, '1'); else localStorage.removeItem(PULT_SESS_OPEN); } catch (e) { /* хранилище недоступно */ } }
  function pultSessNum(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function pultSessHM(sec, offMin) {
    sec = pultSessNum(sec);
    if (sec === null) return '';
    var m = Math.floor(sec / 60 + (offMin || 0)), h = ((Math.floor(m / 60) % 24) + 24) % 24, mm = ((m % 60) + 60) % 60;
    return (h < 10 ? '0' : '') + h + ':' + (mm < 10 ? '0' : '') + mm;
  }
  function pultSessBar(ctx) {
    ctx = pultSessNum(ctx);
    if (ctx === null || ctx < 0) return null;
    return { pct: Math.round(Math.min(ctx, 1) * 100), label: Math.round(ctx * 100) + ' %', warn: ctx >= 0.85 };
  }
  function pultSessFresh(view, nowMs) {
    var at = view && typeof view.at === 'string' ? Date.parse(view.at) : NaN;
    if (!isFinite(at)) return { state: 'none', at: null };
    return { state: nowMs - at > 600000 ? 'stale' : 'ok', at: Math.floor(at / 1000) };
  }
  function pultSessCount(view) {
    var n = 0;
    ((view && view.products) || []).forEach(function (p) {
      (p.roles || []).forEach(function (r) { (r.chain || []).forEach(function (s) { if (!s.end) n++; }); });
      n += (p.other || []).length;
    });
    return n;
  }
  function pultSessSessionHtml(s, offMin) {
    var bar = pultSessBar(s.ctx), who = s.name || s.line || 'сессия', meta = [];
    if (s.end) meta.push('закрыта ' + pultSessHM(s.end, offMin));
    else if (PULT_SESS_STATUS[s.status]) meta.push(PULT_SESS_STATUS[s.status] + (s.t1 ? ' с ' + pultSessHM(s.t1, offMin) : ''));
    if (s.t0 && !s.end) meta.push('с ' + pultSessHM(s.t0, offMin));
    if (s.sub > 0) meta.push(s.sub + ' ' + pPlural(s.sub, 'субагент', 'субагента', 'субагентов'));
    return '<div class="sess-s' + (s.end ? ' is-end' : '') + (s.status === 'busy' && !s.end ? ' is-busy' : '') + '">' +
      '<div class="sess-sh"><span class="sess-who" title="' + esc(s.line || '') + '">' + esc(who) + '</span>' +
      '<span class="sess-meta">' + esc(meta.join(' · ')) + '</span></div>' +
      (bar
        ? '<div class="sess-bar' + (bar.warn ? ' is-warn' : '') + '" role="img" aria-label="Контекст ' + bar.label + ' от точки сжатия"><span style="width:' + bar.pct + '%"></span><i></i></div>' +
          '<span class="sess-pct">' + bar.label + '</span>'
        : '<span class="sess-pct sess-none">контекст: нет данных</span>') +
      '</div>';
  }
  function pultSessHealth(p, nowMs) {
    var at = p && typeof p.at === 'string' ? Date.parse(p.at) : NaN;
    if (!isFinite(at) || nowMs - at > 7200000) return '<p class="sess-health is-none">сессии: нет данных</p>';
    var counts = {}, n = 0;
    (p.roles || []).forEach(function (r) {
      var live = (r.chain || []).filter(function (s) { return !s.end; }).length;
      if (live) { counts[r.role] = (counts[r.role] || 0) + live; n += live; }
    });
    var other = (p.other || []).length, keys = Object.keys(counts).sort(), parts = [];
    keys.forEach(function (k) { parts.push('<span class="' + (counts[k] > 2 ? 'is-over' : '') + '">' + esc(k) + ' → ' + counts[k] + '</span>'); });
    if (other) parts.push('<span class="is-unknown">без роли → ' + other + '</span>');
    return '<p class="sess-health">сессии: ' + (parts.length ? parts.join(' · ') : 'нет живых') + '</p>';
  }
  function pultSessHand(h, offMin) {
    var t = ['передача ' + pultSessHM(h.at, offMin)];
    if (h.why === 'ctx') t.push('порог контекста');
    if (PULT_SESS_ACK[h.ack]) t.push(PULT_SESS_ACK[h.ack]);
    return '<div class="sess-hand' + (h.ack === 'wait' ? ' is-wait' : '') + '">↓ ' + esc(t.join(' · ')) + '</div>';
  }
  function pultSessRoleHtml(r, offMin) {
    var chain = r.chain || [], hand = r.hand || [], out = '';
    chain.forEach(function (s, i) { if (i) out += hand[i - 1] ? pultSessHand(hand[i - 1], offMin) : ''; out += pultSessSessionHtml(s, offMin); });
    var card = r.card ? '<span class="sess-card"' + (r.cardAt ? ' title="задание ' + esc(pultSessHM(r.cardAt, offMin)) + '"' : '') + '>' + esc(r.card) + '</span>' : '';
    return '<li class="sess-role"><div class="sess-rh"><b>' + esc(r.role) + '</b>' + card + '</div>' + out + '</li>';
  }
  function pultSessionsHtml(view, nowMs, offMin) {
    if (pultSessFresh(view, nowMs).state === 'none') return '<p class="sec-note">Нет данных: Mac ещё не прислал снимок сессий.</p>';
    var html = '';
    (view.products || []).forEach(function (p) {
      var fresh = pultSessFresh(p, nowMs), roles = p.roles || [], other = p.other || [];
      var coord = roles.filter(function (r) { return r.role === 'coord'; })[0];
      var rest = roles.filter(function (r) { return r !== coord; }).map(function (r) { return pultSessRoleHtml(r, offMin); }).join('');
      html += '<div class="sess-prod' + (fresh.state === 'ok' ? '' : ' is-stale') + '"><h3>' + esc(p.slug) +
        ' <span class="sess-asof">снимок ' + pultSessHM(fresh.at, offMin) + '</span></h3>';
      if (fresh.state !== 'ok') html += '<p class="sess-stale">Нет данных с ' + (pultSessHM(fresh.at, offMin) || '—') + ' — Mac не на связи, ниже последний снимок.</p>';
      html += pultSessHealth(p, nowMs);
      if (coord) html += '<ul class="sess-tree">' + pultSessRoleHtml(coord, offMin).replace(/<\/li>$/, rest ? '<ul class="sess-tree">' + rest + '</ul></li>' : '</li>') + '</ul>';
      else if (rest) html += '<ul class="sess-tree">' + rest + '</ul>';
      if (other.length) html += '<h4>Сессии без роли</h4><div class="sess-other">' + other.map(function (s) { return pultSessSessionHtml(s, offMin); }).join('') + '</div>';
      if (!roles.length && !other.length) html += '<p class="sec-note">Сессий нет.</p>';
      html += '</div>';
    });
    return html;
  }
  function pultSessBodyHtml() {
    if (LIVE.sessions) return pultSessionsHtml(LIVE.sessions, Date.now(), -new Date().getTimezoneOffset());
    return '<p class="sec-note">' + (LIVE.sessErr ? 'Не удалось загрузить сессии — повтор через минуту.' : 'Загрузка…') + '</p>';
  }
  function paintSessions() {
    var body = document.getElementById('pult-sess-body'), cnt = document.getElementById('pult-sess-count');
    if (!body) return;
    body.innerHTML = pultSessBodyHtml();
    if (cnt) cnt.textContent = LIVE.sessions && LIVE.sessions.at ? String(pultSessCount(LIVE.sessions)) : '';
  }
  function loadSessions() {
    if (Date.now() - LIVE.sessAt < 20000) return;
    LIVE.sessAt = Date.now();
    var h = { Accept: 'application/json' };
    if (LIVE.sessTag) h['If-None-Match'] = LIVE.sessTag;
    var s = ++LIVE.sessSeq;
    fetch(PULT_SESS_URL, { credentials: 'same-origin', cache: 'no-store', headers: h }).then(function (r) {
      if (s !== LIVE.sessSeq) return null;
      if (r.status === 304) { LIVE.sessErr = false; return null; }
      LIVE.sessErr = !r.ok;
      if (!r.ok) return null;
      LIVE.sessTag = r.headers.get('ETag') || '';
      return r.json().then(function (v) { if (s === LIVE.sessSeq && v && typeof v === 'object') LIVE.sessions = v; });
    }).then(function () { paintSessions(); }, function () { if (s === LIVE.sessSeq) { LIVE.sessErr = true; paintSessions(); } });
  }

  function liveWorkHtml() {
    var d = pultWorkData();
    var rows = d.rows, now = d.now, today = d.today;
    var weeks = weeksBack(8);
    var weekLabels = weeks.map(fmtDayShort);
    var versions = liveVersions();
    var vOrder = versionOrder(versions);
    var range = periodRange();

    var ownerBlock = ownerChartHtml(range);
    var ownerLegend = ownerChartLegend(range);
    var plan = planChartData();
    var planBlock = plan
      ? '<p class="sub">' + esc(plan.note) + '</p>' + chartHost(plan.spec) + plan.legend
      : '<div class="empty">Нет задач с планом.</div>';

    var wk = closureWeeksData(rows, now, 8);
    var forecastLabels = [];
    for (var f = 1; f <= wk.ahead.length; f++) forecastLabels.push(fmtDayShort(weeks[weeks.length - 1] + f * 7 * DAY));
    var paceLabels = weekLabels.concat(forecastLabels);
    var paceSpec = {
      kind: 'bars', label: 'Закрытые строки плана по неделям за 8 недель и прогноз по среднему темпу',
      labels: paceLabels, height: 220,
      series: [
        { name: 'Закрыто строк', color: 'var(--done)', vals: wk.counts.concat(wk.ahead.map(function () { return null; })) },
        { name: 'Прогноз', color: 'var(--deploy)', forecast: true, vals: wk.counts.map(function () { return null; }).concat(wk.ahead) }
      ],
      extra: function (j) {
        if (j < wk.counts.length) return 'неделя с ' + paceLabels[j];
        return 'прогноз: средний темп за 8 недель — ' + pFmt(wk.mean, 1) + ' строк в неделю';
      }
    };

    var prBlock = pultPrBlock(d).html;

    var lateRows = rows.map(function (w) {
      var lag = pLagOf(w, today);
      return lag > 0 && pStateOf(w) !== 'done' && !parseYmd(w.end) ? { title: w.title, days: lag } : null;
    }).filter(Boolean).sort(function (a, b) { return b.days - a.days; });
    var maxLate = Math.max.apply(null, lateRows.map(function (x) { return x.days; }).concat([1]));
    var lagBlock = lateRows.length
      ? hbars(lateRows.slice(0, 10).map(function (x) { return { label: x.title, value: x.days, max: maxLate, cls: 'r' }; }))
      : '<div class="empty">Открытых задач позже плана нет.</div>';

    var tqBlock = pultTqBlock();

    var hasSectors = pultHasSectors(d.boards);
    var statusHow = state.splitStatus === 'sector' && !hasSectors ? 'track' : (state.splitStatus || 'project');
    var cardsHow = state.splitCards === 'sector' && !hasSectors ? 'track' : (state.splitCards || 'project');
    var status = pultStatusHtml(d, statusHow);

    var statusCard = '<div class="pcard"><h3>Готовность по разделам</h3>' +
      '<p class="sub">Карточки t-boards задач агентов — по продуктам, внутри продукта — по выбранному разрезу. Полоса — все карточки раздела: закрытые, на ревью и открытые; чёрточка — сколько из них по плану закрыто к сегодня (карточки задач со сроком не позже сегодня). Выделенное число «план» — раздел отстаёт.</p>' +
      pultSplitSelect('data-split-status', statusHow, hasSectors) + status.html + '</div>';
    var cardsCard = '<div class="pcard"><h3>Карточки t-boards в плане</h3>' +
      '<p class="sub">Сколько карточек «Задач» и «Ошибок» прикреплено к задачам агентов — по продуктам, внутри продукта — по выбранному разрезу, и сколько из них уже закрыто («закрыто», «выполненные», «завершённые»).</p>' +
      pultSplitSelect('data-split-cards', cardsHow, hasSectors) + pultCardsChartHtml(d, cardsHow) + pultCardsTrend(d) + '</div>';

    var sessionsCard = '<details class="pcard sess-pult" id="pult-sess"' + (pultSessOpen() ? ' open' : '') + '>' +
      '<summary><h3>Сессии</h3><span class="sec-count" id="pult-sess-count">' + (LIVE.sessions && LIVE.sessions.at ? pultSessCount(LIVE.sessions) : '') + '</span></summary>' +
      '<div class="sess-body" id="pult-sess-body">' + pultSessBodyHtml() + '</div></details>';

    var reportRows = rows.map(function (w) {
      var st = w.status || 'planned', lag = pLagOf(w, today), eta = pEtaLate(w);
      var fact = w.start || w.end ? (w.end ? pRangeText(w.start || w.end, w.end) : 'с ' + pFmtD(parseYmd(w.start))) : '—';
      var cards = (w.cards || []).filter(function (c) { return c.key; });
      var cardLinks = cards.slice(0, 4).map(function (c) {
        return '<a href="' + esc(PULT_TB_URL + '/' + c.ws + '/task/' + c.key) + '" target="_blank" rel="noopener">' + esc(c.key) + '</a>';
      }).join(' ') + (cards.length > 4 ? ' +' + (cards.length - 4) : '');
      return '<tr><td>' + esc(w.title) + (w.milestone ? ' ◆' : '') + (eta > 0 ? ' <span class="eta-late">не успевает на ' + eta + ' дн.</span>' : '') + '</td>' +
        '<td>' + esc(pultTrackName(w.track)) + '</td>' +
        '<td>' + (w.who === 'owner' ? 'вы' : 'агент') + '</td>' +
        '<td><span class="st">' + esc(ST_LABEL[st] || st) + '</span></td>' +
        '<td class="when">' + esc(pRangeText(w.planStart, w.planEnd)) + '</td>' +
        '<td class="when">' + esc(fact) + '</td>' +
        '<td class="num' + (lag > 0 ? ' is-late' : '') + '">' + (lag == null ? '—' : lag > 0 ? '+' + lag : lag < 0 ? '−' + (-lag) : '0') + '</td>' +
        '<td>' + esc(String(w.note || '')) + (cardLinks ? ' ' + cardLinks : '') + '</td></tr>';
    }).join('');
    var etaCount = rows.filter(function (w) { return pEtaLate(w) > 0; }).length;
    var reportCount = rows.length + ' ' + pPlural(rows.length, 'задача', 'задачи', 'задач') + (etaCount ? ' · не успевают: ' + etaCount : '');
    var reportCard = '<div class="pcard"><h3>Отчёт по строкам плана <span class="sec-count">' + esc(reportCount) + '</span></h3>' +
      '<p class="sub">Все строки плана: направление, статус, срок, факт и отклонение в днях. Прокрутка внутри таблицы.</p>' +
      '<div class="tbl-scroll"><table class="tbl"><thead><tr><th>Задача</th><th>Направление</th><th>Кто</th><th>Статус</th><th>План</th><th>Факт</th><th class="num">Откл., дн.</th><th>Заметка</th></tr></thead><tbody>' +
      (reportRows || '<tr><td colspan="8" class="empty">Строк плана нет.</td></tr>') + '</tbody></table></div></div>';

    return '<div class="page-hero"><div><h2>Ход работ</h2>' +
      '<p>Разрез по вашей очереди и плану: очередь по дням, план и факт, версии, фазы, PR и отставание. Все графики интерактивны — наведите на них, чтобы увидеть все серии в точке.</p></div>' +
      '<div class="sp">' + periodBarHtml() + '</div></div>' +
      sessionsCard +
      pultKpiHtml(pultKpiTiles(d)) +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Ваша очередь по дням</h3><p class="sub">Нарастающим итогом: поставлено вам и закрыто вами; справа — сколько пришло за день, медиана и прогноз.</p>' + ownerBlock + ownerLegend + '</div>' +
        '<div class="pcard"><h3>Задачи агентов: план и факт</h3><p class="sub">Нарастающим итогом: пунктир — план, сплошная — факт; от сегодня — пересчитанный план по темпу за 14 дней.</p>' + planBlock + '</div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Закрыто за неделю</h3><p class="sub">Строки плана, закрытые за 8 недель; пунктирные столбцы — прогноз по среднему темпу (за 8 недель: ' + pFmt(wk.mean, 1) + ' строк/нед).</p>' +
          chartHost(paceSpec) + chartLegend([{ t: 'закрыто строк', c: 'var(--done)' }, { t: 'прогноз: средний темп за 8 недель', c: 'var(--deploy)', dash: true }]) + '</div>' +
        '<div class="pcard"><h3>Сколько PR ждали мёржа</h3><p class="sub">Каждая точка — PR: когда открыт и сколько часов прошло до мёржа. Пустой кружок — ещё открыт. Шкала до 36 ч.</p>' + prBlock + '</div>' +
      '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>План и факт по версиям</h3><p class="sub">Сделано, открыто и просрочено по номерам версий.</p>' + stackHtml(liveStackVersions(), VER_LEGEND) + '</div>' +
        '<div class="pcard"><h3>Отставание от плана</h3><p class="sub">Открытые строки позже плана, дней.</p>' + lagBlock + '</div>' +
      '</div>' +
      '<div class="dgrid">' + cardsCard +
        '<div class="pcard"><h3>Очередь задач и номер версии</h3><p class="sub">a — глобальная версия, b — фичи плана, c — вне плана, d — баги. Пересчёт в 00:00 и 12:00 без ИИ.</p>' + tqBlock + '</div>' +
      '</div>' +
      statusCard +
      reportCard;
  }

  function liveRoadmapHtml() {
    var trackNames = workTracks();
    var t0 = startOfDay(Date.now()) - 14 * DAY;
    var span = 8 * 7 * DAY;
    var groups = {};
    workRows().forEach(function (w) {
      var d = w.data;
      var s = parseYmd(d.planStart), e = parseYmd(d.planEnd);
      if (!s || !e) return;
      var key = d.track || '—';
      var g = groups[key] || (groups[key] = { key: key, name: trackNames[key] || key, min: s, max: e, total: 0, done: 0 });
      g.min = Math.min(g.min, s); g.max = Math.max(g.max, e); g.total++;
      if (d.status === 'done') g.done++;
    });
    var list = Object.keys(groups).map(function (k) { return groups[k]; })
      .filter(function (g) { return g.max >= t0 && g.min <= t0 + span; })
      .sort(function (a, b) { return a.min - b.min; }).slice(0, 10);
    var bars = list.map(function (g) {
      var left = Math.max(0, (g.min - t0) / span * 100), end = Math.min(100, (g.max - t0) / span * 100);
      var width = Math.max(2, end - left), prog = Math.round(g.done / Math.max(1, g.total) * 100);
      return '<div class="g2-row"><div class="name">' + esc(g.name) + '<small>строк: ' + g.total + ' · закрыто ' + g.done + '</small></div>' +
        '<div class="g2-track"><div class="g2-bar ' + (g.done === g.total ? 'g' : '') + '" style="left:' + left.toFixed(2) + '%;width:' + width.toFixed(2) + '%"><span class="prog" style="width:' + prog + '%"></span><span>' + prog + '%</span></div></div></div>';
    }).join('');
    var todayPos = (2 / 8 * 100).toFixed(1);
    var weekHeads = [];
    for (var i = 0; i < 8; i++) weekHeads.push(fmtDayShort(t0 + i * 7 * DAY));
    var m = [];
    var vp = verplan();
    if (vp && Array.isArray(vp.phases)) vp.phases.forEach(function (ph) { var ts = parseYmd(ph.date); if (ts) m.push({ date: fmtDayShort(ts), name: ph.name, status: ts < Date.now() ? 'закрыта' : 'в работе' }); });
    var ms = m.slice(0, 8);
    var nearest = workRows().filter(function (w) { var d = parseYmd(w.data.planEnd); return d && d >= Date.now() - 3 * DAY; }).sort(function (a, b) { return parseYmd(a.data.planEnd) - parseYmd(b.data.planEnd); }).slice(0, 6);
    return '<div class="page-hero"><div><h2>Роадмап, планы и Гант</h2>' +
      '<p>Куда движется продукт по строкам плана: направления, сроки и прогресс. План берётся из очереди работ.</p></div>' +
      '<div class="sp"><button class="btn" type="button" data-nav-jump="priorities">Приоритеты</button><button class="btn" type="button" data-nav-jump="dashboard">Дашборд</button></div></div>' +
      '<div class="gantt-wrap"><div class="g2">' +
        '<div class="g2-head"><span>Направление</span><div class="g2-weeks">' + weekHeads.map(function (w) { return '<span>' + w + '</span>'; }).join('') + '</div></div>' +
        (bars || '<div class="empty">Строк плана с датами нет.</div>') +
      '</div></div>' +
      '<div class="legend" style="margin-top:-4px"><span><i class="g"></i>закрыто</span><span><i></i>в работе</span><span>вертикальная отметка — сегодня</span></div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Ближайшие сроки строк</h3><p class="sub">Что должно закрыться по плану.</p>' +
          '<table class="tbl"><thead><tr><th>Срок</th><th>Строка плана</th><th>Статус</th></tr></thead><tbody>' +
          (nearest.length ? nearest.map(function (w) {
            var ts = parseYmd(w.data.planEnd);
            return '<tr><td class="num">' + fmtDayShort(ts) + '</td><td>' + esc(w.data.title) + '</td><td><span class="badge-p ' + (w.data.status === 'done' ? 'low' : ts < Date.now() ? 'urgent' : 'medium') + '">' + (w.data.status === 'done' ? 'закрыта' : ts < Date.now() ? 'просрочена' : 'в плане') + '</span></td></tr>';
          }).join('') : '<tr><td colspan="3" class="empty">Ближайших сроков нет.</td></tr>') +
          '</tbody></table></div>' +
        '<div class="pcard"><h3>Контрольные точки</h3><p class="sub">Фазы и вехи плана.</p>' +
          '<table class="tbl"><thead><tr><th>Дата</th><th>Событие</th><th>Статус</th></tr></thead><tbody>' +
          (ms.length ? ms.map(function (x) { return '<tr><td class="num">' + esc(x.date) + '</td><td>' + esc(x.name) + '</td><td><span class="badge-p ' + (x.status === 'в работе' ? 'medium' : 'low') + '">' + esc(x.status) + '</span></td></tr>'; }).join('') : '<tr><td colspan="3" class="empty">Фаз в плане нет.</td></tr>') +
          '</tbody></table></div>' +
      '</div>';
  }

  function liveEpochsHtml() {
    var vp = verplan();
    var versions = liveVersions();
    var vOrder = versionOrder(versions);
    var phases = (vp && Array.isArray(vp.phases)) ? vp.phases : [];
    var phaseCards = phases.map(function (ph) {
      var g = versions[ph.ver] || { done: 0, total: 0 };
      var pct = g.total ? Math.round(g.done / g.total * 100) : 0;
      var closed = parseYmd(ph.date) && parseYmd(ph.date) < Date.now();
      return '<div class="epoch-card">' +
        '<div class="eh"><h3>' + esc(ph.name || ph.id) + '</h3><span class="st badge-p ' + (closed ? 'low' : 'medium') + '">' + (closed ? 'закрыта' : 'план') + '</span></div>' +
        '<div class="meta"><span>' + esc(ph.date || '') + '</span><span class="ver-badge">' + esc(ph.ver || '') + '</span></div>' +
        '<div class="theme">Строк по версии: ' + g.done + ' из ' + g.total + ' закрыто</div>' +
        '<div class="progress ' + (closed ? 'g' : '') + '"><span style="width:' + pct + '%"></span></div>' +
        '<div class="meta"><span>' + pct + '% версии</span></div></div>';
    }).join('');
    var weeks = weeksBack(8);
    var paceData = closureWeeksData(workRows(), Date.now(), 8);
    var avgPace = paceData.mean;
    var forecastLabels = [];
    for (var fp = 1; fp <= paceData.ahead.length; fp++) forecastLabels.push(fmtDayShort(weeks[weeks.length - 1] + fp * 7 * DAY));
    var paceLabels = weeks.map(fmtDayShort).concat(forecastLabels);
    var paceSpec = {
      kind: 'bars', label: 'Темп за 8 недель и прогноз по среднему темпу',
      labels: paceLabels, height: 220,
      series: [
        { name: 'Закрыто строк', color: 'var(--accent)', vals: paceData.counts.concat(paceData.ahead.map(function () { return null; })) },
        { name: 'Прогноз', color: 'var(--muted)', forecast: true, vals: paceData.counts.map(function () { return null; }).concat(paceData.ahead) }
      ],
      extra: function (j) { return j < paceData.counts.length ? 'неделя с ' + paceLabels[j] : 'прогноз: средний темп ' + pFmt(avgPace, 1) + ' строк/нед'; }
    };
    var phaseRows = phases.map(function (ph) {
      var g = versions[ph.ver] || { done: 0, total: 0 };
      var pct = g.total ? Math.round(g.done / g.total * 100) : 0;
      return '<div class="set-row2"><span>' + esc(ph.name) + '<small>' + esc(ph.date) + ' · ' + esc(ph.ver) + '</small></span>' +
        '<span style="display:flex;align-items:center;gap:8px;flex:1;max-width:280px"><span class="progress ' + (parseYmd(ph.date) < Date.now() ? 'g' : '') + '" style="flex:1"><span style="width:' + pct + '%"></span></span><b>' + g.done + '/' + g.total + '</b></span></div>';
    }).join('');
    var listOrder = vOrder;
    var lastVer = listOrder.filter(function (k) { return k !== 'outside' && versions[k].done > 0; }).slice(-1)[0];
    var lastG = lastVer ? versions[lastVer] : null;
    var forecastAt = vp && vp.forecast && vp.forecast.versions ? vp.forecast.versions : {};
    var rows = listOrder.map(function (k) {
      var g = versions[k];
      var fc = forecastAt[k] || '';
      return '<tr><td><b>' + esc(k === 'outside' ? 'вне версий' : k) + '</b></td><td class="num">' + (fc ? esc(fc) : '—') + '</td><td>' + g.done + '</td><td>' + (g.total - g.done) + '</td><td>' + g.late + '</td><td>' + esc((g.titles || []).join('; ').slice(0, 160)) + '</td></tr>';
    }).join('');
    return '<div class="page-hero"><div><h2>Эпохи, фазы и версии</h2>' +
      '<p>Фазы-выпуски и версии продукта по строкам плана: что уже закрыто, что идёт и какой прогноз по темпу.</p></div>' +
      '<div class="sp"><button class="btn" type="button" data-nav-jump="work">Ход работ</button><button class="btn" type="button" data-nav-jump="roadmap">Роадмап</button></div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Версий в плане</div><div class="v" style="font-size:18px">' + listOrder.filter(function (k) { return k !== 'outside'; }).length + '</div><div class="d">версий с работой</div></div>' +
        '<div class="kpi"><div class="k">Фаз-выпусков</div><div class="v" style="font-size:18px">' + phases.length + '</div><div class="d">из плана фаз и версий</div></div>' +
        '<div class="kpi"><div class="k">Темп за 8 недель</div><div class="v">' + (avgPace ? avgPace.toFixed(1) : '0') + '<small>строк/нед</small></div><div class="d">прогноз ' + pFmt(avgPace, 1) + '</div></div>' +
        '<div class="kpi"><div class="k">Последняя версия с работой</div><div class="v" style="font-size:18px">' + esc(lastVer || '—') + '</div><div class="d">' + (lastG ? lastG.done + ' из ' + lastG.total + ' строк' : 'нет данных') + '</div></div>' +
      '</div>' +
      '<div class="dgrid3">' + (phaseCards || '<div class="empty">План фаз и версий ещё не заведён.</div>') + '</div>' +
      '<div class="dgrid">' +
        '<div class="pcard"><h3>Фазы-выпуски</h3><p class="sub">Фаза плана и её выпуск: сколько строк закрыто по версии.</p>' + (phaseRows || '<div class="empty">Фаз в плане нет.</div>') + '</div>' +
        '<div class="pcard"><h3>Темп за 8 недель и прогноз</h3><p class="sub">Закрытые строки плана по неделям; пунктир — прогноз по среднему темпу.</p>' +
          chartHost(paceSpec) +
          chartLegend([{ t: 'факт', c: 'var(--accent)' }, { t: 'прогноз: средний темп за 8 недель', c: 'var(--muted)', dash: true }]) + '</div>' +
      '</div>' +
      '<div class="pcard"><h3>Версии: план и факт</h3><p class="sub">Даты прогноза — из плана фаз и версий.</p>' +
        '<table class="tbl"><thead><tr><th>Версия</th><th>Прогноз</th><th class="num">Сделано</th><th class="num">Открыто</th><th class="num">Просрочено</th><th>Что вошло</th></tr></thead><tbody>' +
        (rows || '<tr><td colspan="6" class="empty">Версий нет.</td></tr>') + '</tbody></table></div>';
  }

  function liveInboxHtml() {
    var open = INBOX.filter(function (x) { return inboxStatus(x) === 'new'; });
    var list = INBOX.filter(function (x) {
      var s = inboxStatus(x);
      if (state.inboxFilter === 'open' && s !== 'new') return false;
      if (state.inboxFilter !== 'all' && state.inboxFilter !== 'open' && x.type !== state.inboxFilter) return false;
      if (state.query && (x.title + ' ' + x.text).toLowerCase().indexOf(state.query) === -1) return false;
      return true;
    });
    var tab = function (id, label) { return '<button class="tab" type="button" data-tab="' + id + '" aria-pressed="' + (state.inboxFilter === id) + '">' + label + '</button>'; };
    var countType = function (t) { return INBOX.filter(function (x) { return x.type === t && inboxStatus(x) === 'new'; }).length; };
    var cards = list.length ? '<div class="ib-grid">' + list.map(function (x) {
      var s = inboxStatus(x);
      var actions = s === 'new' ?
        '<button class="btn primary" type="button" data-ib="accept" data-id="' + x.id + '">Принято</button>' +
        '<button class="btn" type="button" data-ib="later" data-id="' + x.id + '">Отложить на день</button>' +
        '<button class="btn" type="button" data-ib="reject" data-id="' + x.id + '">Отклонить</button>' :
        '<span style="font-size:12px;color:var(--muted)">' + esc(IB_STATUS[s] || s) + (s === 'later' ? '' : '') + '</span>' +
        (s === 'later' ? '<button class="btn" type="button" data-ib="accept" data-id="' + x.id + '">Принято</button>' + '<button class="btn" type="button" data-ib="reject" data-id="' + x.id + '">Отклонить</button>' : '');
      return '<article class="ib-card" data-ib-card="' + x.id + '">' +
        '<div class="ib-top"><span class="badge-p ' + (x.sev === 'critical' ? 'urgent' : x.sev === 'high' ? 'high' : x.sev === 'low' ? 'low' : 'medium') + '">' + esc(IB_TYPES[x.type] || x.type) + '</span>' +
        '<span class="badge-p low">' + esc(prodName(x.product)) + '</span>' +
        '<span class="ib-status">' + esc(IB_STATUS[s] || s) + ' · ' + esc(x.at) + '</span></div>' +
        '<h3>' + esc(x.title) + '</h3><p>' + esc(x.text) + '</p>' +
        '<div style="font-size:11.5px;color:var(--muted)">от: ' + esc(x.from) + ' · ' + esc(SEV_LABEL[x.sev] || x.sev) + ' · ' + esc(URG_LABEL[x.urg] || x.urg) + '</div>' +
        '<div class="ib-card-tools">' + pultMiniHtml(x.id, false, true) + '</div>' +
        '<div class="ib-actions">' + actions + '</div></article>';
    }).join('') + '</div>' : '<div class="pcard"><div class="empty">Под этот фильтр ничего не попало.</div></div>';
    return '<div class="page-hero"><div><h2>Входящие задачи и идеи</h2>' +
      '<p>Всё, что пришло в консоль. Отсюда пункт уходит в работу, в общую очередь или отклоняется — исход виден в фильтрах.</p></div>' +
      '<div class="sp"><button class="btn primary" type="button" data-compose>Поставить задачу</button></div></div>' +
      '<div class="kpis">' +
        '<div class="kpi"><div class="k">Ждут разбора</div><div class="v">' + open.length + '<small>из ' + INBOX.length + '</small></div><div class="d">новые входящие</div></div>' +
        '<div class="kpi"><div class="k">Идеи</div><div class="v">' + countType('idea') + '<small>новых</small></div><div class="d">ждём решения владельца</div></div>' +
        '<div class="kpi"><div class="k">Ошибки и алерты</div><div class="v">' + (countType('bug') + countType('alert')) + '<small>новых</small></div><div class="d">нужен разбор</div></div>' +
        '<div class="kpi"><div class="k">Задачи</div><div class="v">' + countType('task') + '<small>новых</small></div><div class="d">плановые</div></div>' +
      '</div>' +
      '<div class="tabs">' + tab('all', 'Все · ' + INBOX.length) + tab('open', 'Ждут разбора · ' + open.length) +
        tab('idea', '💡 Идеи · ' + countType('idea')) + tab('bug', '🐞 Ошибки · ' + countType('bug')) +
        tab('task', '📝 Задачи · ' + countType('task')) + tab('alert', '🚨 Алерты · ' + countType('alert')) +
      '</div>' + cards +
      '<div class="dgrid"><div class="pcard"><h3>Как разбирать входящие</h3><p class="sub">Порядок для ролей и агентов.</p>' +
        '<div class="set-row2"><span>Срочно + критично<small>сразу в работу</small></span><span class="badge-p urgent">в работу</span></div>' +
        '<div class="set-row2"><span>Идея без срока<small>накапливается в очереди идей</small></span><span class="badge-p medium">в очередь</span></div>' +
        '<div class="set-row2"><span>Плановое<small>уходит в «Потом»</small></span><span class="badge-p low">потом</span></div>' +
        '<div class="set-row2"><span>Дубль или неактуально<small>отклоняется с причиной</small></span><span class="badge-p low">отклонить</span></div></div>' +
        '<div class="pcard"><h3>Где ответить по входящему</h3><p class="sub">Входящее — такой же пункт очереди, ответ пишется в карточке.</p>' +
          '<div class="set-row2"><span>Открыть в очереди<small>кнопка «Очередь задач» в рельсе</small></span><span class="badge-p medium">Очередь</span></div>' +
          '<div class="set-row2"><span>Ответ владельца<small>комментарий и «Готово» в детали пункта</small></span><span class="badge-p high">ответ</span></div></div></div>';
  }

  function liveSettingsHtml() {
    var seg = function (set, val, opts) {
      return '<div class="seg2">' + opts.map(function (o) {
        return '<button type="button" data-set="' + set + '" data-val="' + o[0] + '" aria-pressed="' + (state[set] === o[0]) + '">' + o[1] + '</button>';
      }).join('') + '</div>';
    };
    return '<div class="page-hero"><div><h2>Настройки</h2>' +
      '<p>Всё, что влияет на вид и поведение «Пульта». Настройки сохраняются между сессиями — их можно выгрузить и перенести.</p></div>' +
      '<div class="sp"><button class="btn" type="button" data-export>Выгрузить настройки</button><button class="btn" type="button" data-reset>Сбросить</button></div></div>' +
      '<div class="setting-grid">' +
        '<div class="pcard"><h3>Внешний вид</h3><p class="sub">Тема и плотность списков.</p>' +
          '<div class="set-row2"><span>Тема<small>«авто» следует теме системы</small></span>' + seg('theme', state.theme, [['auto', 'Авто'], ['light', 'Светлая'], ['dark', 'Тёмная']]) + '</div>' +
          '<div class="set-row2"><span>Плотность<small>компактная ужимает отступы в строках</small></span>' + seg('density', state.density, [['comfortable', 'Обычная'], ['compact', 'Компактная']]) + '</div>' +
        '</div>' +
        '<div class="pcard"><h3>Очередь задач</h3><p class="sub">Раскладка страницы очереди.</p>' +
          '<div class="set-row2"><span>Вид<small>«список + деталь» или одна лента</small></span>' + seg('view', state.view, [['split', 'Список + деталь'], ['feed', 'Одна лента']]) + '</div>' +
          '<div class="set-row2"><span>Колонки<small>где стоит список</small></span>' + seg('layout', state.layout, [['list-left', 'Список слева'], ['list-right', 'Деталь слева'], ['single', 'Один столбец']]) + '</div>' +
          '<div class="set-row2"><span>Отчёты<small>колонка «Ход работ»</small></span>' + seg('reports', state.reports, [['off', 'Скрыть'], ['left', 'Слева'], ['right', 'Справа']]) + '</div>' +
          '<div class="set-row2"><span>Порядок<small>по разделам или одной очередью</small></span>' + seg('order', state.order, [['sections', 'По разделам'], ['queue', 'Одной очередью']]) + '</div>' +
          '<div class="set-row2"><span>Ожидающие пункты<small>показывать отложенные до даты</small></span><label><input type="checkbox" data-toggle="showWaiting"' + (state.showWaiting ? ' checked' : '') + '> показывать</label></div>' +
        '</div>' +
        '<div class="pcard"><h3>По умолчанию</h3><p class="sub">Для новых пунктов и уведомлений.</p>' +
          '<div class="set-row2"><span>Продукт<small>кнопка «Поставить задачу»</small></span><select data-set="defaultProduct">' + PRODUCTS.map(function (p) { return '<option value="' + p.id + '"' + (state.defaultProduct === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') + '</select></div>' +
          '<div class="set-row2"><span>Звук уведомлений<small>короткий сигнал на новое событие</small></span><label><input type="checkbox" data-toggle="sound"' + (state.sound ? ' checked' : '') + '> включён</label></div>' +
          '<div class="set-row2"><span>Видимые продукты<small>фильтр в шапке</small></span><span style="font-size:12px;color:var(--muted)">' + esc(state.products.map(prodName).join(', ')) + '</span></div>' +
        '</div>' +
        '<div class="pcard"><h3>Данные очереди</h3><p class="sub">Сейчас в базе консоли.</p>' +
          '<div class="set-row2"><span>Открытых пунктов<small>в очереди</small></span><span>' + openAll().length + '</span></div>' +
          '<div class="set-row2"><span>Входящие<small>всего / ждут разбора</small></span><span>' + INBOX.length + ' / ' + INBOX.filter(function (x) { return inboxStatus(x) === 'new'; }).length + '</span></div>' +
          '<div class="set-row2"><span>Источник данных<small>база консоли очереди</small></span><span class="badge-p medium">живые</span></div>' +
        '</div>' +
      '</div>';
  }

  function liveReportsHtml() {
    var tabs = [['kpi', 'Показатели'], ['owner', 'Очередь'], ['plan', 'План'], ['versions', 'Версии'], ['pr', 'PR'], ['gantt', 'Гант']];
    var kind = state.reportKind || 'kpi';
    if (!tabs.some(function (t) { return t[0] === kind; })) kind = 'kpi';
    var d = pultWorkData();
    var body = '';
    if (kind === 'owner') {
      var range = periodRange();
      body = '<div class="rblock"><h4>Ваша очередь по дням</h4><p class="sub">Нарастающим итогом: поставлено вам и закрыто вами; справа — сколько пришло за день, медиана и прогноз.</p>' +
        ownerChartHtml(range) + ownerChartLegend(range) + '</div>';
    } else if (kind === 'plan') {
      var pl = planChartData();
      body = '<div class="rblock"><h4>Задачи агентов: план и факт</h4><p class="sub">Нарастающим итогом: пунктир — план, сплошная — факт; от сегодня — пересчитанный план по темпу за 14 дней.</p>' +
        (pl ? '<p class="sub">' + esc(pl.note) + '</p>' + chartHost(pl.spec) + pl.legend : '<div class="empty">Нет задач с планом.</div>') + '</div>';
    } else if (kind === 'versions') {
      var versions = liveVersions();
      body = versionOrder(versions).map(function (k) {
        var g = versions[k];
        return '<div class="vcard"><span class="chip">' + esc(k === 'outside' ? 'вне версий' : k) + '</span>' +
          '<div class="vn">' + g.done + '/' + g.total + '</div>' +
          '<div class="rd">по плану к сегодня ' + g.due + ' · просрочено ' + g.late + '</div></div>';
      }).join('');
      var wk = closureWeeksData(d.rows, d.now, 8);
      var weeks = weeksBack(8);
      var labels = weeks.map(fmtDayShort);
      for (var f = 1; f <= wk.ahead.length; f++) labels.push(fmtDayShort(weeks[weeks.length - 1] + f * 7 * DAY));
      body += '<div class="wcard"><h4>Темп за 8 недель</h4><div class="big">' + pFmt(wk.mean, 1) + ' <small>строк/нед</small></div>' +
        '<div class="rd">закрыто ' + wk.total + ' · прогноз по среднему темпу</div></div>' +
        '<div class="rblock">' + chartHost({
          kind: 'bars', label: 'Закрытые строки плана по неделям за 8 недель и прогноз по среднему темпу', labels: labels, height: 200,
          series: [
            { name: 'Закрыто строк', color: 'var(--done)', vals: wk.counts.concat(wk.ahead.map(function () { return null; })) },
            { name: 'Прогноз', color: 'var(--deploy)', forecast: true, vals: wk.counts.map(function () { return null; }).concat(wk.ahead) }
          ]
        }) + chartLegend([{ t: 'закрыто строк', c: 'var(--done)' }, { t: 'прогноз: средний темп за 8 недель', c: 'var(--deploy)', dash: true }]) + '</div>';
      var tqDoc = LIVE.work.filter(function (w) { return w.id === 'task-queue' && w.data && w.data.kind === 'taskqueue'; })[0];
      if (tqDoc) {
        var v = tqDoc.data.version, items = Array.isArray(tqDoc.data.items) ? tqDoc.data.items.slice(0, 8) : [];
        body += '<div class="wcard"><h4>Очередь задач и номер версии</h4>' +
          (v && v.number ? '<div class="vn">' + esc(v.number) + '</div>' : '<div class="rd">версионирование не задано</div>') +
          (items.length ? '<ul class="rlist">' + items.map(function (c) { return '<li>' + esc((c.key || '') + ' ' + (c.t || '')) + '</li>'; }).join('') + '</ul>' : '') + '</div>';
      }
    } else if (kind === 'pr') {
      var pb = pultPrBlock(d);
      var merges = openQueue().filter(function (it) { return it.kind === 'merge'; });
      body = '<div class="wcard"><h4>Медиана ожидания мёржа</h4><div class="big">' + (d.pr && d.pr.median ? pFmt(d.pr.median, 1) : '—') + ' <small>ч · PR за 7 дней: ' + (d.pr ? d.pr.merged7 : 0) + '</small></div></div>' +
        '<div class="rblock"><h4>Сколько PR ждали мёржа</h4><p class="sub">Каждая точка — PR: когда открыт и сколько часов прошло до мёржа. Пустой кружок — ещё открыт. Шкала до 36 ч.</p>' + pb.html + '</div>' +
        '<div class="wcard"><h4>Открытых PR ждут мёржа</h4><div class="big">' + merges.length + ' <small>в очереди</small></div></div>' +
        merges.slice(0, 5).map(function (it) { return '<div class="wcard"><h4>' + esc(it.title) + '</h4><div class="rd">' + esc(it.from) + ' · ' + esc(it.age) + '</div></div>'; }).join('');
    } else if (kind === 'gantt') {
      var dated = d.rows.filter(function (w) { return parseYmd(w.planStart) || parseYmd(w.planEnd); });
      if (!dated.length) {
        body = '<div class="empty">Нет задач с датами.</div>';
      } else {
        var t0 = startOfDay(d.now) - 14 * DAY, maxE = t0 + 56 * DAY;
        dated.forEach(function (w) { var e = parseYmd(w.planEnd) || parseYmd(w.start) || 0; if (e > maxE) maxE = e; });
        var span = Math.max(56 * DAY, Math.ceil((maxE - t0) / (7 * DAY)) * 7 * DAY);
        var todayPos = (d.today - t0) / span * 100;
        body = '<div class="rblock"><h4>Диаграмма Ганта</h4><p class="sub">Рамка — план, заливка — факт, красный хвост — отставание, красная вертикаль — сегодня.</p>' +
          '<div class="gantt-wrap"><div class="g2" style="min-width:620px">' +
          dated.map(function (w) {
            var ps = parseYmd(w.planStart) || parseYmd(w.planEnd), pe = parseYmd(w.planEnd) || ps;
            var l = Math.max(0, (ps - t0) / span * 100), r = Math.max(0, Math.min(100, (pe - t0) / span * 100));
            var width = Math.max(2, r - l);
            var done = w.status === 'done';
            var lag = pLagOf(w, d.today);
            return '<div class="g2-row"><div class="name">' + esc(w.title) + '<small>' + esc(pultTrackName(w.track)) + ' · ' + esc(ST_LABEL[w.status] || w.status) + (lag > 0 ? ' · +' + lag + ' дн.' : '') + '</small></div>' +
              '<div class="g2-track"><div class="g2-bar ' + (done ? 'g' : lag > 0 ? 'r' : '') + '" style="left:' + l.toFixed(2) + '%;width:' + width.toFixed(2) + '%"><span class="prog" style="width:' + (done ? 100 : 0) + '%"></span></div>' +
              '<div class="g2-today" style="left:' + todayPos.toFixed(1) + '%"></div></div></div>';
          }).join('') + '</div></div></div>';
      }
    } else {
      body = pultKpiTiles(d).map(function (t) {
        return '<div class="wcard"><h4>' + esc(t.k) + '</h4><div class="big">' + t.v + '</div><div class="rd">' + esc(t.d) + '</div></div>';
      }).join('');
      var groups = pultCardsBy(d.rows, 'product', d.boards, d.today);
      if (groups.length) {
        var gt = 0, gc = 0, gd = 0;
        groups.forEach(function (g) { gt += g.total; gc += g.c.closed; gd += g.due; });
        body += '<div class="wcard"><h4>Готовность по разделам</h4><div class="big">' + gc + ' <small>из ' + gt + '</small></div><div class="rd">карточек закрыто · по плану к сегодня ' + gd + '</div></div>';
      }
    }
    return '<div class="rhead"><h3>Ход работ</h3><button type="button" data-close-reports>скрыть</button></div>' +
      '<div class="rtabs">' + tabs.map(function (t) { return '<button type="button" data-r="' + t[0] + '" aria-pressed="' + (kind === t[0]) + '">' + t[1] + '</button>'; }).join('') + '</div>' +
      body +
      '<div class="rasof">на ' + esc(fmtDayShort(d.now)) + ' · полный «Ход работ» — в разделе слева</div>';
  }

  /* подменяем страницы на живые */
  dashboardHtml = liveDashboardHtml;
  metricsHtml = liveMetricsHtml;
  workHtml = liveWorkHtml;
  roadmapHtml = liveRoadmapHtml;
  epochsHtml = liveEpochsHtml;
  inboxHtml = liveInboxHtml;
  settingsHtml = liveSettingsHtml;
  reportsHtml = liveReportsHtml;
  versionRows = function () { return liveStackVersions(); };
  openProto = function (title) {
    var link = null;
    ITEMS.forEach(function (it) { (it.prototypes || []).forEach(function (p) { if (!link && p.text === title) link = p; }); });
    if (link) { window.open(link.href, '_blank', 'noopener'); return; }
    toast('Прототип не найден в пунктах', { kind: 'info' });
  };

  document.addEventListener('input', function (e) {
    var t = e.target;
    if (!t || !t.matches || !t.matches('.gcustom')) return;
    var host = t.closest('[data-id]'); if (!host) return;
    var gi = t.dataset.gcustom;
    if (t.value.trim()) {
      host.querySelectorAll('.opt[data-g="' + gi + '"]').forEach(function (x) { x.setAttribute('aria-pressed', 'false'); });
      if (gsel[host.dataset.id]) delete gsel[host.dataset.id][+gi];
    }
    var all = Array.prototype.slice.call(host.querySelectorAll('.grill')).every(function (g) {
      if (g.querySelector('.opt[aria-pressed="true"]')) return true;
      var inp = g.querySelector('.gcustom');
      return !!(inp && inp.value.trim());
    });
    chosen = all ? 'grill' : null;
    var c = host.querySelector('[data-confirm]');
    if (c) c.disabled = !all;
  }, true);

  /* ── сохранение ответа владельца в базу очереди ─────────────────── */
  wsEl.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-confirm]');
    if (!btn || !wsEl.contains(btn)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    var host = btn.closest('[data-id]');
    if (!host) return;
    var it = ITEMS.filter(function (x) { return x.id === host.dataset.id; })[0];
    if (!it) return;
    var noteEl = host.querySelector('[data-note]');
    var data = { note: noteEl ? noteEl.value.trim() : '', at: new Date().toISOString() };
    if (it.grilling) {
      var answers = {}, ok = true;
      host.querySelectorAll('.grill').forEach(function (gEl, gi) {
        var q = it.grilling[gi];
        if (!q) { ok = false; return; }
        var on = gEl.querySelector('.opt[aria-pressed="true"]');
        if (on) {
          var oi = parseInt(on.dataset.o, 10);
          if (!q.ids || !q.ids[oi]) { ok = false; return; }
          answers[q.qid] = { option: q.ids[oi] };
          return;
        }
        var inp = gEl.querySelector('.gcustom');
        var txt = inp ? inp.value.trim() : '';
        if (txt) { answers[q.qid] = { option: '__custom', text: txt.slice(0, 2000) }; return; }
        ok = false;
      });
      if (!ok) { toast('Ответьте на все вопросы', { kind: 'warn' }); return; }
      data.answers = answers;
      data.choice = 'grilled';
      data.done = true;
    } else if (it.options) {
      var picked = sel[it.id] || chosen;
      if (!picked) { toast('Выберите вариант', { kind: 'warn' }); return; }
      data.choice = picked;
      data.done = true;
    } else {
      data.done = true;
      if (it.kind === 'decision' || it.kind === 'permit') data.choice = 'done';
    }
    btn.disabled = true;
    var base = (LIVE.checks[it.id] && typeof LIVE.checks[it.id].at === 'string') ? LIVE.checks[it.id].at : '';
    var payload = { data: data };
    if (base) payload.ifAnswerAt = base;
    apiFetch('/api/oq/v1/db/checks/' + encodeURIComponent(it.id), { method: 'PATCH', body: payload }).then(function () {
      chosen = null;
      delete sel[it.id]; delete gsel[it.id];
      clearDrafts(it.id);
      delete state.done[it.id];
      LIVE.checks[it.id] = Object.assign({}, LIVE.checks[it.id] || {}, data);
      var orderBefore = orderedVisible(visible());
      it.state = 'done';
      delete HELD[it.id];
      MELT[it.id] = Date.now();
      startMelt();
      toast(it.kindLabel + ' · отмечено', { kind: 'success', desc: it.title, action: { label: 'Отменить', fn: function () { undoQueueAnswer(it, data.at); } } });
      nextQueueItem(it, orderBefore);
      renderAll();
      scrollRowIntoView('center');
      loadLive();
    }).catch(function (err) {
      btn.disabled = false;
      if (err && err.status === 409) { toast('Ответ уже изменён в другом окне', { kind: 'warn' }); loadLive(); }
      else toast('Не сохранилось — попробуйте ещё раз', { kind: 'error' });
    });
  }, true);

  function undoQueueAnswer(it, writtenAt) {
    var cc = LIVE.checks[it.id] || {};
    var payload = { data: { done: false, choice: null, at: new Date().toISOString() } };
    payload.ifAnswerAt = cc.at || writtenAt || '';
    apiFetch('/api/oq/v1/db/checks/' + encodeURIComponent(it.id), { method: 'PATCH', body: payload }).then(function () {
      delete MELT[it.id]; delete HELD[it.id];
      currentId = it.id;
      toast(it.kindLabel + ' · ответ отменён', { kind: 'info', desc: it.title });
      loadLive();
    }, function (err) {
      if (err && err.status === 409) toast('Ответ уже изменён в другом окне', { kind: 'warn' });
      else toast('Не удалось отменить', { kind: 'error' });
      loadLive();
    });
  }

  function nextQueueItem(it, orderBefore) {
    var order = orderBefore || orderedVisible(visible());
    var idx = order.findIndex(function (x) { return x.id === it.id; });
    var target = null;
    if (idx >= 0) {
      for (var j = idx + 1; j < order.length; j++) {
        if (order[j].state !== 'done' && !done(order[j])) { target = order[j]; break; }
      }
      if (!target) for (var k = idx - 1; k >= 0; k--) {
        if (order[k].state !== 'done' && !done(order[k])) { target = order[k]; break; }
      }
    }
    if (target && target.id !== it.id) currentId = target.id;
    renderWorkspace();
  }

  /* входящие: реальные ответы владельца — «Принято»/«Отклонено» в checks, «Отложить» в scheduledAt */
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-ib]');
    if (!b) return;
    e.preventDefault(); e.stopImmediatePropagation();
    var id = b.dataset.id, act = b.dataset.ib;
    var item = INBOX.filter(function (x) { return x.id === id; })[0];
    var it = ITEMS.filter(function (x) { return x.id === id; })[0];
    if (!item || !it) return;
    var now = new Date().toISOString();
    if (act === 'later') { snoozeItem(id, new Date(Date.now() + 86400000).toISOString()); return; }
    var body = act === 'reject' ? { done: true, note: 'Отклонено', at: now } : { done: true, at: now };
    var msg = act === 'reject' ? 'Отклонено' : 'Принято';
    saveChecks(it, body, msg);
  }, true);

  function uploadFile(itemId, file) {
    return fetch('/api/oq/v1/files?item=' + encodeURIComponent(itemId), {
      method: 'POST', credentials: 'same-origin',
      headers: { 'X-Ops-Csrf': '1', 'X-File-Name': encodeURIComponent(file.name || 'file'), 'Content-Type': 'application/octet-stream' },
      body: file,
    }).then(function (r) {
      if (r.ok) return r.json();
      return r.json().catch(function () { return {}; }).then(function (j) { throw new Error((j && j.error) || ('HTTP ' + r.status)); });
    });
  }
  function uploadComposeFiles(itemId) {
    var inp = dlg && dlg.querySelector('#cmp-files');
    var files = inp && inp.files ? Array.prototype.slice.call(inp.files) : [];
    if (!files.length) return Promise.resolve();
    return files.reduce(function (p, f) {
      return p.then(function () { return uploadFile(itemId, f).catch(function () { toast('Файл не принят: ' + f.name, { kind: 'warn' }); }); });
    }, Promise.resolve());
  }

  /* «Поставить задачу» — создаём входящее в базе очереди */
  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('#cmp-send');
    if (!btn) return;
    e.preventDefault(); e.stopImmediatePropagation();
    var dlg = btn.closest('.sheetdlg');
    var ta = dlg && dlg.querySelector('#cmp-text');
    var text = ta && ta.value.trim() ? ta.value.trim() : 'Без описания';
    var pick = function (sel) { return dlg.querySelector('[data-cmp="' + sel + '"] .cmp-chip[aria-pressed="true"]'); };
    var t = pick('type'), u = pick('urg'), sv = pick('sev');
    var txt = function (el, def) { return el ? el.textContent : def; };
    var type = /ошибка/.test(txt(t, '')) ? 'bug' : /идея/.test(txt(t, '')) ? 'idea' : /алерт/.test(txt(t, '')) ? 'alert' : 'task';
    var urg = /сейчас/.test(txt(u, '')) ? 'now' : 'queue';
    var sev = /критич/.test(txt(sv, '')) ? 'critical' : /высок/i.test(txt(sv, '')) ? 'high' : /низк/.test(txt(sv, '')) ? 'low' : 'medium';
    var now = new Date();
    var stamp = now.getFullYear() + pad2(now.getMonth() + 1) + pad2(now.getDate()) + '-' + pad2(now.getHours()) + pad2(now.getMinutes()) + pad2(now.getSeconds());
    var id = 'i-' + stamp + '-' + Math.random().toString(16).slice(2, 6);
    var payload = {
      kind: 'inbox', added: ymd(now.getTime()), source: 'queue-page',
      title: text.slice(0, 120), body: 'Написано владельцем на странице очереди.\n\n' + text,
      inbox: { text: text, type: type, urgency: urg, severity: sev, receivedAt: now.toISOString(), forwarded: false, origin: 'сам (страница очереди)', originKind: 'self' },
      chips: [[IB_TYPES[type] || '📝 задача'], urg === 'now' ? ['⚡ Сейчас', 'wait'] : ['🗂 В очередь']]
    };
    apiFetch('/api/oq/v1/db/items/' + encodeURIComponent(id), { method: 'PUT', body: { data: payload } }).then(function () {
      return uploadComposeFiles(id).then(function () {
        if (typeof closeDlg === 'function') closeDlg();
        toast('Задача поставлена во «Входящие»', { kind: 'success', desc: text.slice(0, 60) });
        state.inboxFilter = 'all';
        loadLive();
      });
    }).catch(function () { toast('Не удалось поставить задачу', { kind: 'error' }); });
  }, true);

  /* ── старт ───────────────────────────────────────────────────────── */

  var sel = {}, gsel = {};
  /* ── детали пункта: id/ссылка/история, продукт, «Что не сработало», уточнение, отложить ── */
  var FIELD_META = {
    check: { label: 'Что не сработало', ph: 'Пусто, если всё в порядке' },
    server: { label: 'Ответ: вывод команды или результат', ph: 'Вставьте вывод команды' },
    merge: { label: 'Комментарий: номер деплоя, ошибки', ph: 'Комментарий: номер деплоя, ошибки' },
    decision: { label: 'Комментарий: необязательно', ph: 'Комментарий: необязательно' },
    permit: { label: 'Комментарий: необязательно', ph: 'Комментарий: необязательно' },
    inbox: { label: 'Комментарий', ph: 'Комментарий: необязательно' },
    prompt: { label: 'Комментарий', ph: 'Комментарий: необязательно' }
  };
  var SNOOZE_PERIODS = [['15 мин', 900000], ['1 ч', 3600000], ['3 ч', 10800000], ['12 ч', 43200000], ['1 д', 86400000], ['3 д', 259200000], ['1 нед', 604800000]];

  function pultBodyHtml(it, selOpt, gAns) {
    var html = '';
    var c = LIVE.checks[it.id] || {};
    if (it.state === 'done') {
      var sel = it.options && it.options.filter(function (o) { return o.id === c.choice; })[0];
      var lab = sel ? sel.label : (it.grilling && c.choice === 'grilled' ? 'Ответы подтверждены' : it.confirm);
      var dsum = datesSummary(it.dateSpec, c.dates);
      var melt = MELT[it.id] ? '<div class="melt-left" data-melt-left="' + esc(it.id) + '">' + esc(meltLeftOf(it.id)) + '</div>' : '';
      return '<div class="pult-summary">✓ ' + esc(lab) + (dsum ? ' · ' + esc(dsum) : '') + (c.note ? ' — ' + esc(String(c.note).slice(0, 140)) : '') + '</div>' + melt +
        '<div class="actions"><button class="btn ghost" type="button" data-reopen>Изменить ответ</button></div>';
    }
    if (it.grilling) {
      html += it.grilling.map(function (g, gi) {
        var at = gAns && gAns[gi];
        return '<div class="grill" data-g="' + gi + '" style="margin-bottom:14px"><div style="font-size:12.5px;color:var(--muted);margin-bottom:6px">' + esc(g.q) + '</div>' +
          (g.hint ? '<div class="grill-hint">' + esc(g.hint) + '</div>' : '') + '<div class="opts">' +
          g.opts.map(function (o, oi) {
            return '<button type="button" class="opt" data-g="' + gi + '" data-o="' + oi + '" aria-pressed="' + (at === oi) + '"><span class="k">' + (oi + 1) + '</span><span><b>' + esc(o) + '</b>' + (g.hints && g.hints[oi] ? '<small>' + esc(g.hints[oi]) + '</small>' : '') + '</span></button>';
          }).join('') + '</div>' +
          '<label class="grill-custom-l"><span>Свой вариант</span><input type="text" class="field gcustom" data-gcustom="' + gi + '" maxlength="2000" placeholder="Свой ответ на вопрос ' + (gi + 1) + '"></label></div>';
      }).join('') +
        (it.grillingConflicts && it.grillingConflicts.length ? '<div class="grill-conflicts">Возможные противоречия:<ul>' + it.grillingConflicts.map(function (c) { return '<li>' + esc(c.message || 'Ответы противоречат друг другу') + '</li>'; }).join('') + '</ul></div>' : '');
    } else if (it.options) {
      html += '<div class="opts">' + it.options.map(function (o, i) {
        return '<button type="button" class="opt" data-opt="' + esc(o.id) + '" aria-pressed="' + (selOpt === o.id) + '"><span class="k">' + (i + 1) + '</span><span><b>' + esc(o.label) + '</b>' + (o.hint ? '<small>' + esc(o.hint) + '</small>' : '') + '</span></button>';
      }).join('') + '</div>';
    }
    if (it.command) html += '<div class="codewrap"><pre>' + esc(it.command) + '</pre><button class="copy" type="button">Копировать</button></div>';
    if (it.commandNote) html += '<p class="txt cmd-note">' + esc(it.commandNote) + '</p>';
    if (it.after) html += '<p class="txt">' + esc(it.after) + '</p>';
    if (it.command2) html += '<div class="codewrap"><pre>' + esc(it.command2) + '</pre><button class="copy" type="button">Копировать</button></div>';
    if (it.prototypes) html += '<div class="actions" style="margin-bottom:14px">' + it.prototypes.map(function (p) {
      return '<button class="btn ghost" data-proto="' + esc(p.text) + '" type="button">🔗 ' + esc(p.text) + '</button>';
    }).join('') + '</div>';
    var fm = FIELD_META[it.kind] || { label: 'Комментарий', ph: 'Комментарий: необязательно' };
    if (it.field) fm = { label: it.field, ph: it.field };
    var pickOne = !!(it.options || it.grilling);
    var clarifyOn = !pickOne && c.clarify === true;
    var flabel = clarifyOn ? 'Уточнение агенту (задача не закроется)' : fm.label;
    var fph = clarifyOn ? 'Что уточнить — сообщение уйдёт агенту, задача останется открытой' : fm.ph;
    html += '<label class="pult-lbl" for="note-' + esc(it.id) + '">' + esc(flabel) + '</label>';
    html += '<textarea class="field" id="note-' + esc(it.id) + '" data-note rows="' + (it.kind === 'server' || it.kind === 'check' ? 3 : 2) + '" placeholder="' + esc(fph) + '"></textarea>';
    if (!pickOne) {
      var cAns = clarifyAnswered(c);
      var cLog = Array.isArray(c.clarifyLog) && c.clarifyLog.length;
      html += '<div class="pult-clarify-row"><button type="button" class="btn ghost pult-clarify" data-clarify title="Уточнение агенту без закрытия задачи"' + (clarifyOn ? ' aria-pressed="true"' : '') + '>' + (cAns ? 'Ознакомился' : 'Уточнить') + '</button>' +
        '<span class="clarify-status' + (clarifyOn ? ' on' : '') + '">' + esc(clarifyStatusText(c)) + '</span></div>' +
        '<div class="clarify-thread">' + ((clarifyOn || cLog) ? clarifyThreadHtml(c) : '') + '</div>';
    }
    if (it.dateSpec) {
      var ds = it.dateSpec, dv = (c.dates && typeof c.dates === 'object') ? c.dates : {};
      var dInput = function (part, label) {
        return '<label class="date-field"><span>' + esc(label) + '</span><input type="date" class="date-input" data-date-part="' + part + '" value="' + esc(dv[part] || '') + '"></label>';
      };
      var dFields = ds.mode === 'range' ? dInput('from', 'с') + dInput('to', 'по') : ds.mode === 'until' ? dInput('to', 'до') : dInput('from', 'дата');
      var dPresets = ds.mode === 'range'
        ? '<button type="button" class="date-preset" data-date-preset="week">Неделя</button><button type="button" class="date-preset" data-date-preset="month">Месяц</button>'
        : ds.mode === 'until'
          ? '<button type="button" class="date-preset" data-date-preset="week">Через неделю</button><button type="button" class="date-preset" data-date-preset="month">Через месяц</button>'
          : '<button type="button" class="date-preset" data-date-preset="today">Сегодня</button><button type="button" class="date-preset" data-date-preset="tomorrow">Завтра</button>';
      html += '<fieldset class="dates"><legend>' + esc(ds.label || 'Даты') + '</legend>' + dFields +
        '<div class="date-presets">' + dPresets + '<button type="button" class="date-preset" data-date-preset="clear">Сбросить</button></div><span class="date-err" aria-live="polite"></span></fieldset>';
    }
    var ready = !(it.blocked && it.blocked.length) && (!pickOne || (it.grilling ? it.grilling.every(function (q, gi) { return gAns && typeof gAns[gi] === 'number'; }) : !!selOpt));
    html += '<div class="actions pult-actions">' +
      '<button class="btn primary pult-confirm" data-confirm type="button" ' + (ready ? '' : 'disabled') + '>' + esc(it.confirm) + '</button>';
    if (it.scheduled) {
      html += '<span class="pult-wait">⏳ отложено до ' + esc(fmtWhen((LIVE.items.filter(function (x) { return x.id === it.id; })[0] || {}).data && (LIVE.items.filter(function (x) { return x.id === it.id; })[0] || {}).data.scheduledAt)) + '</span>' +
        '<button class="btn later" type="button" data-unsnooze>↩ Вернуть в очередь</button>';
    } else {
      html += '<details class="pult-snooze-d"><summary class="btn later" title="Временно скрыть пункт из открытых">⏳ Отложить</summary>' +
        '<div class="pult-snooze-opts" role="group" aria-label="На сколько отложить">' +
        SNOOZE_PERIODS.map(function (p) { return '<button type="button" class="btn" data-snooze-set="' + p[1] + '">' + p[0] + '</button>'; }).join('') + '</div></details>';
    }
    html += '<span class="hints">' + (pickOne ? '<kbd>1</kbd>–<kbd>3</kbd> выбрать · ' : '') + '<kbd>↑</kbd><kbd>↓</kbd> задачи · <kbd>↵</kbd> подтвердить · ' +
      '<kbd>h</kbd> история · <kbd>i</kbd> id · <kbd>l</kbd> ссылка · <kbd>q</kbd> отложить · <kbd>e</kbd> изменить · <kbd>c</kbd> команда</span></div>';
    return html;
  }

  function pultMiniHtml(id, withCode, compact) {
    var e = esc(id);
    var btn = function (attr, title, full, short) {
      return '<button type="button" ' + attr + '="' + e + '" title="' + title + '" aria-label="' + title + '">' + (compact ? short : full) + '</button>';
    };
    return '<span class="pult-mini' + (compact ? ' compact' : '') + '" role="group" aria-label="id, ссылка и история карточки">' +
      (withCode ? '<code title="id пункта">' + e + '</code>' : '') +
      btn('data-copy-id', 'Скопировать id пункта', 'копировать id', '⧉') +
      btn('data-copy-link', 'Скопировать ссылку на карточку', 'ссылка', '🔗') +
      btn('data-hist', 'История карточки', 'история', '↺') +
      '</span>';
  }

  function pultDetailHtml(vis) {
    var it = vis.filter(function (x) { return x.id === currentId; })[0];
    if (!it) return '<div class="empty">Пунктов нет — всё разобрано.</div>';
    var meta = (it.meta || []).map(function (m) {
      var cls = /✓/.test(m) ? ' ok' : /ждёт/.test(m) ? ' wait' : '';
      return '<span class="chip' + cls + '">' + esc(m) + '</span>';
    }).join('');
    var idx = vis.findIndex(function (x) { return x.id === it.id; });
    var nav = '<span class="pult-nav" role="group" aria-label="Переход между задачами">' +
      '<button type="button" data-prev-task title="Предыдущая задача (↑)" aria-label="Предыдущая задача"' + (idx <= 0 ? ' disabled' : '') + '>↑</button>' +
      '<button type="button" data-next-task title="Следующая задача (↓)" aria-label="Следующая задача"' + (idx >= vis.length - 1 ? ' disabled' : '') + '>↓</button></span>';
    var mini = pultMiniHtml(it.id, true, false);
    var prodOpts = PRODUCTS.map(function (p) { return '<option value="' + esc(p.id) + '"' + (p.id === it.product ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('');
    var prodSel = '<label class="pult-prod"><span>Продукт:</span><select data-product="' + esc(it.id) + '">' + prodOpts + '</select></label>';
    var memoSave = (it.kind === 'server' || it.kind === 'check') ? '<button type="button" class="btn ghost pult-memo-save" data-save-memo="' + esc(it.kind) + '">Сохранить в памятки</button>' : '';
    var subRow = '<div class="pult-subrow">' + prodSel + memoSave + '</div>';
    var updChip = it.updated ? '<span class="chip ok" title="Карточку обновили с прошлого просмотра">обновлено</span>' : '';
    if (it.updated) markSeen(it);
    var sv = SVERKA[it.id];
    var svChip = sv === 'merged' ? '<span class="chip ok" title="Сверено по GitHub: PR влит">сверка: влито ✓</span>'
      : sv === 'open' ? '<span class="chip wait" title="Сверено по GitHub: PR ещё открыт">сверка: открыт</span>'
      : sv === 'closed' ? '<span class="chip wait" title="Сверено по GitHub: PR закрыт без мёржа">сверка: закрыт</span>'
      : sv === 'none' ? '<span class="chip" title="Сверено по GitHub: PR не найден">сверка: PR не найден</span>'
      : sv === 'err' ? '<span class="chip" title="GitHub не ответил">сверка: нет ответа</span>' : '';
    return '<div class="dwrap' + (MELT[it.id] ? ' is-melting' : '') + '" data-id="' + esc(it.id) + '"><div class="dk"><span class="badge ' + esc(it.kind) + '">' + esc(it.kindLabel) + '</span>' + updChip + svChip +
      '<span class="dk-meta">' + meta + '</span><span class="dk-tools">' + nav + mini + '</span></div>' +
      subRow + '<h2>' + esc(it.title) + '</h2>' +
      '<p class="txt">' + esc(it.text) + '</p>' +
      (it.files && it.files.length ? '<div class="pult-files">' + it.files.map(function (f) {
        return '<a href="/api/oq/v1/files/' + encodeURIComponent(f.id) + '" target="_blank" rel="noopener">📎 ' + esc(f.name || f.id) + '</a>';
      }).join(' ') + '</div>' : '') +
      pultBodyHtml(it, sel[it.id], gsel[it.id]) +
      (it.after2 ? '<p class="txt">' + esc(it.after2) + '</p>' : '') + '</div>';
  }
  bodyHtml = pultBodyHtml;
  detailHtml = pultDetailHtml;

  function pultCopy(text, msg) {
    (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () {
      toast(msg || 'Скопировано', { kind: 'success', duration: 2000 });
    }, function () { toast('Скопируйте вручную: ' + text, { kind: 'warn' }); });
  }
  var SVERKA = {}, sverkaBusy = false, PR_REPOS = { taibe: 'agolubenk/tAIBE' };
  function prRefOf(it) {
    var found = [];
    (it.prototypes || []).forEach(function (p) {
      var m = /^https:\/\/github\.com\/([^/]+)\/([^/#?]+)\/pull\/(\d+)/.exec(p.href || '');
      if (m) found.push({ owner: m[1], repo: m[2], n: +m[3] });
    });
    if (!found.length) {
      var t = (it.title || '') + '\n' + (it.text || '');
      var m2 = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(t);
      if (m2) found.push({ owner: m2[1], repo: m2[2], n: +m2[3] });
      else {
        var m3 = /(?:PR|tAIBE)\s*#(\d+)/.exec(t);
        var rp = it.repo || PR_REPOS[it.product] || (it.product === 'hr-helper' && LIVE.prs && LIVE.prs.repo) || '';
        if (m3 && /^[^/\s]+\/[^/\s]+$/.test(String(rp))) { var q = String(rp).split('/'); found.push({ owner: q[0], repo: q[1], n: +m3[1] }); }
      }
    }
    return found[0] || null;
  }
  function sverkaOne(ref, cb) {
    var url = 'https://api.github.com/repos/' + encodeURIComponent(ref.owner) + '/' + encodeURIComponent(ref.repo) + '/pulls/' + ref.n;
    fetch(url, { headers: { Accept: 'application/vnd.github+json' } }).then(function (r) {
      if (r.status === 404) return cb('none');
      if (!r.ok) return cb('err');
      return r.json().then(function (j) { cb(j && j.merged_at ? 'merged' : j && j.state === 'open' ? 'open' : 'closed'); });
    }).catch(function () { cb('err'); });
  }
  function sverkaRun() {
    if (sverkaBusy) return;
    var jobs = [];
    ITEMS.forEach(function (it) {
      var ref = prRefOf(it);
      if (ref) jobs.push({ id: it.id, ref: ref });
    });
    if (!jobs.length) { toast('Сверка: пунктов с PR в очереди нет', { kind: 'info' }); return; }
    sverkaBusy = true;
    var queue = jobs.slice(), left = jobs.length, counts = { merged: 0, open: 0, closed: 0, none: 0, err: 0 };
    toast('Сверка: проверяю PR на GitHub', { kind: 'info', desc: jobs.length + ' пунктов' });
    function next() {
      var job = queue.shift(); if (!job) return;
      sverkaOne(job.ref, function (st) {
        SVERKA[job.id] = st; counts[st] = (counts[st] || 0) + 1;
        if (--left === 0) {
          sverkaBusy = false;
          renderWorkspace();
          toast('Сверка готова: влито ' + counts.merged + ', ещё нет ' + (counts.open + counts.closed + counts.none) +
            (counts.err ? ', ошибок ' + counts.err : ''), { kind: 'success' });
        } else { if (left % 10 === 0) renderWorkspace(); next(); }
      });
    }
    for (var w = 0; w < 4 && queue.length; w++) next();
  }

  function showHotkeys() {
    var rows = [
      ['↑ ↓ / k j', 'предыдущая / следующая задача'],
      ['1 2 3', 'выбрать вариант ответа'],
      ['↵ Enter', 'подтвердить ответ'],
      ['h', 'история карточки'],
      ['i', 'скопировать id'],
      ['l', 'скопировать ссылку'],
      ['q', 'отложить'],
      ['e', 'изменить ответ'],
      ['c', 'копировать команду'],
      ['u', 'уточнить / ознакомился'],
      ['?', 'эта справка'],
      ['Esc', 'закрыть окно']
    ];
    dlg.innerHTML = '<div class="panel" style="width:min(520px,100%)"><div class="ph"><h3>Горячие клавиши</h3><button class="close" type="button" data-close>✕</button></div>' +
      '<div class="hotkeys">' + rows.map(function (r) { return '<div class="hk-row"><kbd>' + esc(r[0]) + '</kbd><span>' + esc(r[1]) + '</span></div>'; }).join('') + '</div></div>';
    dlg.classList.add('open');
    var cl = dlg.querySelector('[data-close]'); if (cl) cl.addEventListener('click', function () { dlg.classList.remove('open'); dlg.innerHTML = ''; });
  }

  function showHistory(id) {
    var dlg = document.getElementById('dlg');
    if (!dlg) return;
    dlg.innerHTML = '<div class="panel" style="width:min(760px,100%)"><div class="ph"><h3>История пункта</h3><button class="close" type="button" data-close>✕</button></div>' +
      '<p class="lead">' + esc(id) + '</p><div id="hist-body" style="font-size:13px;line-height:1.5">Загружаю…</div></div>';
    dlg.classList.add('open');
    var cl = dlg.querySelector('[data-close]'); if (cl) cl.addEventListener('click', function () { dlg.classList.remove('open'); dlg.innerHTML = ''; });
    apiFetch('/api/oq/v1/history/items/' + encodeURIComponent(id) + '?limit=25').then(function (r) {
      var events = (r && r.events) || [];
      var body = dlg.querySelector('#hist-body');
      if (!events.length) { body.innerHTML = '<div class="empty">История пуста.</div>'; return; }
      var ACTION = { set: 'создано', update: 'изменено', import: 'импорт', merge: 'мёрж', product: 'смена продукта', delete: 'удалено' };
      body.innerHTML = events.map(function (ev) {
        var after = ev.after || ev.snapshot || {};
        var keys = Object.keys(after).filter(function (k) { return ['title', 'body', 'options', 'links', 'chips', 'archived', 'product', 'scheduledAt', 'cmd'].indexOf(k) >= 0; });
        var when = ev.at || ev.ts || ev.time || '';
        try { if (when) when = new Date(when).toLocaleString('ru-RU'); } catch (e) {}
        return '<div style="padding:10px 0;border-bottom:1px solid var(--line)"><div style="color:var(--muted);font-size:11.5px">' + esc(when) + ' · ' + esc(ACTION[ev.action] || ev.action || '') + (ev.actor ? ' · ' + esc(ev.actor) : '') + '</div>' +
          '<div style="margin-top:4px">' + esc(keys.map(function (k) { return k + ': ' + String(after[k]).slice(0, 120); }).join('; ')) + '</div></div>';
      }).join('');
    }).catch(function (e) { var body = dlg.querySelector('#hist-body'); if (body) body.innerHTML = '<div class="empty">История недоступна: ' + esc(e.message) + '</div>'; });
  }

  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var b;
    if ((b = t.closest('[data-copy-id]'))) { e.preventDefault(); pultCopy(b.dataset.copyId, 'id скопирован'); return; }
    if ((b = t.closest('[data-copy-link]'))) { e.preventDefault(); pultCopy(location.origin + '/queue#item=' + b.dataset.copyLink, 'Ссылка на карточку скопирована'); return; }
    if ((b = t.closest('[data-hist]'))) { e.preventDefault(); showHistory(b.dataset.hist); return; }
    if ((b = t.closest('[data-save-memo]'))) { e.preventDefault(); openMemoSave(b.dataset.saveMemo); return; }
    if ((b = t.closest('[data-clarify]'))) {
      e.preventDefault();
      var host = b.closest('[data-id]'); if (!host) return;
      var it = ITEMS.filter(function (x) { return x.id === host.dataset.id; })[0]; if (!it) return;
      var cc = LIVE.checks[it.id] || {};
      var nowIso = new Date().toISOString();
      if (cc.clarify === true && clarifyAnswered(cc)) {
        var log = Array.isArray(cc.clarifyLog) ? cc.clarifyLog.slice(-9) : [];
        log.push({
          q: String(cc.note || '').trim().slice(0, 1500),
          qAt: typeof cc.ownerAt === 'string' && cc.ownerAt ? cc.ownerAt : (cc.at || ''),
          a: String(cc.agentNote || '').trim().slice(0, 1500),
          aAt: typeof cc.agentAt === 'string' ? cc.agentAt : '',
          ackAt: nowIso,
        });
        saveChecks(it, { clarify: false, clarifyLog: log, note: '', done: false, at: nowIso }, 'Отмечено: ответ на уточнение прочитан');
        return;
      }
      if (cc.clarify === true) { saveChecks(it, { clarify: false, at: nowIso }); return; }
      var inp = host.querySelector('[data-note]');
      var text = inp ? inp.value.trim() : '';
      if (!text) { if (inp) inp.focus(); toast('Напишите уточнение в поле', { kind: 'warn' }); return; }
      saveChecks(it, { clarify: true, done: false, choice: null, note: text, at: nowIso }, 'Уточнение отправлено агенту');
      return;
    }
    if ((b = t.closest('[data-date-preset]'))) {
      e.preventDefault();
      var dhost = b.closest('[data-id]'); if (!dhost) return;
      var dit = ITEMS.filter(function (x) { return x.id === dhost.dataset.id; })[0]; if (!dit || !dit.dateSpec) return;
      var preset = b.dataset.datePreset, dmode = dit.dateSpec.mode;
      var plus = function (days) { return ymd(Date.now() + days * 86400000); };
      var dval = null;
      if (preset !== 'clear') {
        if (dmode === 'range') dval = { from: ymd(Date.now()), to: plus(preset === 'month' ? 30 : 7) };
        else if (dmode === 'until') dval = { to: plus(preset === 'month' ? 30 : 7) };
        else dval = { from: preset === 'tomorrow' ? plus(1) : ymd(Date.now()) };
      }
      saveChecks(dit, { dates: dval, at: new Date().toISOString() });
      return;
    }
    if ((b = t.closest('[data-reopen]'))) {
      e.preventDefault();
      var rhost = b.closest('[data-id]'); if (!rhost) return;
      var rit = ITEMS.filter(function (x) { return x.id === rhost.dataset.id; })[0]; if (!rit) return;
      saveChecks(rit, { done: false, choice: null, at: new Date().toISOString() });
      return;
    }
    if ((b = t.closest('[data-snooze-set]'))) {
      e.preventDefault();
      var host2 = b.closest('[data-id]'); if (!host2) return;
      var ms = parseInt(b.dataset.snoozeSet, 10) || 0;
      snoozeItem(host2.dataset.id, new Date(Date.now() + ms).toISOString());
      return;
    }
    if ((b = t.closest('[data-unsnooze]'))) {
      e.preventDefault();
      var host3 = b.closest('[data-id]'); if (!host3) return;
      snoozeItem(host3.dataset.id, null);
      return;
    }
  }, true);

  function saveChecks(it, data, okMsg) {
    var cc = LIVE.checks[it.id] || {};
    var payload = { data: data };
    if (typeof cc.at === 'string' && cc.at) payload.ifAnswerAt = cc.at;
    return apiFetch('/api/oq/v1/db/checks/' + encodeURIComponent(it.id), { method: 'PATCH', body: payload }).then(function () {
      clearDrafts(it.id);
      if (okMsg) toast(okMsg, { kind: 'success' });
      loadLive();
    }, function (err) {
      if (err && err.status === 409) { toast('Ответ уже изменён в другом окне', { kind: 'warn' }); loadLive(); }
      else toast('Не сохранилось — попробуйте ещё раз', { kind: 'error' });
    });
  }

  var KIND_NAME = { decision: 'Решения', permit: 'Разрешения', merge: 'Мёржи', server: 'На сервере', check: 'Проверить руками' };
  function memoPrompt(kind, picked) {
    var lines = ['Вынеси в памятки команды и действия из раздела «' + (KIND_NAME[kind] || kind) + '» очереди задач:'];
    picked.forEach(function (it) { lines.push('- ' + it.id + ' — ' + it.title); });
    lines.push('');
    lines.push('Перед сохранением доработай текст промптом: переформулируй шаги и команды коротко и понятно, сохранив точные команды и порядок действий.');
    lines.push('Проверь результат со стороны сессии-создателя пункта и Контроля (второй проход) и исправь замечания.');
    lines.push('Запиши памятку в «Памятки» (/queue, work/memo-<id>): title, body, cmds[{label, cmd}] — команды с кнопкой «Скопировать». Мёржить и выкатывать ничего не нужно.');
    return lines.join('\n');
  }
  function openMemoSave(kind) {
    var list = ITEMS.filter(function (it) { return it.kind === kind && it.state !== 'done'; });
    var label = KIND_NAME[kind] || kind;
    dlg.innerHTML = '<div class="panel"><div class="ph"><h3>Сохранить в памятки</h3><button class="close" type="button" data-close>✕</button></div>' +
      '<p class="lead">Раздел «' + esc(label) + '». Отметьте пункты, команды и действия которых сохранить в памятки, и отправьте агенту — сессия доработает текст, Контроль проверит его.</p>' +
      '<div class="memo-pick-list" id="memo-save-list">' + (list.length ? list.map(function (it) {
        return '<label class="pult-cb" style="display:flex;margin:4px 0"><input type="checkbox" value="' + esc(it.id) + '" checked> <span>' + esc(it.title) + ' <small style="color:var(--muted)">' + esc(it.id) + '</small></span></label>';
      }).join('') : '<p class="empty">В разделе нет открытых пунктов.</p>') + '</div>' +
      '<textarea class="field" id="memo-save-prompt" rows="8"></textarea>' +
      '<div class="actions"><button class="btn primary" id="memo-save-send" type="button">Отправить агенту</button><span id="memo-save-status" style="font-size:12px;color:var(--muted)"></span></div></div>';
    dlg.classList.add('open');
    dlg.querySelector('[data-close]').addEventListener('click', closeDlg);
    var ta = dlg.querySelector('#memo-save-prompt'), listEl = dlg.querySelector('#memo-save-list');
    var pickedItems = function () {
      var out = [];
      listEl.querySelectorAll('input[type="checkbox"]:checked').forEach(function (cb) {
        var it = ITEMS.filter(function (x) { return x.id === cb.value; })[0]; if (it) out.push(it);
      });
      return out;
    };
    var refresh = function () { ta.value = memoPrompt(kind, pickedItems()).slice(0, 8000); };
    refresh();
    listEl.addEventListener('change', refresh);
    dlg.querySelector('#memo-save-send').addEventListener('click', function () {
      var text = ta.value.trim() || 'Без описания';
      var ids = pickedItems().map(function (x) { return x.id; });
      var now = new Date();
      var stamp = now.getFullYear() + pad2(now.getMonth() + 1) + pad2(now.getDate()) + '-' + pad2(now.getHours()) + pad2(now.getMinutes()) + pad2(now.getSeconds());
      var id = 'i-' + stamp + '-' + Math.random().toString(16).slice(2, 6);
      var payload = {
        kind: 'inbox', added: ymd(now.getTime()), source: 'queue-page',
        title: ('В памятки: ' + ids.join(', ')).slice(0, 120), body: 'Написано владельцем на странице очереди.\n\n' + text,
        inbox: { text: text, type: 'task', urgency: 'queue', receivedAt: now.toISOString(), forwarded: false, origin: 'сам (страница очереди)', originKind: 'self' },
        chips: [['📝 задача'], ['🗂 В очередь']]
      };
      apiFetch('/api/oq/v1/db/items/' + encodeURIComponent(id), { method: 'PUT', body: { data: payload } }).then(function () {
        closeDlg();
        toast('Запрос агенту отправлен', { kind: 'success', desc: 'Памятка появится после доработки агентом' });
        loadLive();
      }).catch(function () { toast('Не удалось отправить', { kind: 'error' }); });
    });
  }

  function snoozeItem(id, iso) {
    var body = { data: { scheduledAt: iso } };
    apiFetch('/api/oq/v1/db/items/' + encodeURIComponent(id), { method: 'PATCH', body: body }).then(function () {
      toast(iso ? 'Пункт отложен' : 'Пункт возвращён в очередь', { kind: 'success', action: iso ? { label: 'Вернуть', fn: function () { snoozeItem(id, null); } } : undefined });
      loadLive();
    }).catch(function () { toast('Не удалось отложить пункт', { kind: 'error' }); });
  }

  document.addEventListener('change', function (e) {
    var t = e.target;
    if (!t || !t.matches) return;
    if (t.matches('[data-product]')) {
      var id = t.dataset.product, to = t.value;
      apiFetch('/api/oq/v1/items/' + encodeURIComponent(id) + '/product', { method: 'POST', body: { to: to } }).then(function () {
        toast('Продукт пункта изменён', { kind: 'success', desc: prodName(to) });
        loadLive();
      }).catch(function (err) { toast('Не удалось сменить продукт: ' + (err && err.message ? err.message : ''), { kind: 'error' }); });
      return;
    }
    if (t.matches('[data-done]')) {
      var host = t.closest('[data-id]'); if (!host) return;
      if (!t.checked) return;
      var conf = host.querySelector('[data-confirm]');
      if (conf && !conf.disabled) conf.click();
      return;
    }
    if (t.matches('[data-date-part]')) {
      var dhost = t.closest('[data-id]'); if (!dhost) return;
      var dit = ITEMS.filter(function (x) { return x.id === dhost.dataset.id; })[0]; if (!dit) return;
      var dc = LIVE.checks[dit.id] || {};
      var dv = Object.assign({}, dc.dates && typeof dc.dates === 'object' ? dc.dates : {});
      if (t.value) dv[t.dataset.datePart] = t.value; else delete dv[t.dataset.datePart];
      if (dit.dateSpec && dit.dateSpec.mode === 'range' && dv.from && dv.to && dv.from > dv.to) {
        var derr = t.closest('.dates') && t.closest('.dates').querySelector('.date-err');
        if (derr) derr.textContent = 'Дата «с» должна быть не позже «по»';
        t.value = (dc.dates && dc.dates[t.dataset.datePart]) || '';
        return;
      }
      saveChecks(dit, { dates: (dv.from || dv.to) ? dv : null, at: new Date().toISOString() });
    }
  }, true);


  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-compose]')) { e.preventDefault(); openDlg('compose'); return; }
    var openBtn = t.closest('[data-ib-open]');
    if (openBtn) {
      e.preventDefault();
      var id = openBtn.dataset.ibOpen;
      state.page = 'queue';
      state.filter = 'inbox';
      currentId = id;
      save();
      renderAll();
      try { history.replaceState(null, '', '#item=' + encodeURIComponent(id)); } catch (er) {}
      return;
    }
    var card = t.closest('[data-ib-card]');
    if (card && !t.closest('button') && !t.closest('select') && !t.closest('input') && !t.closest('a')) {
      var cid = card.dataset.ibCard;
      state.page = 'queue';
      state.filter = 'inbox';
      currentId = cid;
      save();
      renderAll();
    }
  }, true);
  loadLive();
  var wsOpen = false, wsSocket = null, wsTries = 0, wsTimer = 0, liveDebounce = 0;
  function scheduleLive() {
    clearTimeout(liveDebounce);
    liveDebounce = setTimeout(function () { if (!document.hidden) loadLive(); }, 400);
  }
  var wsLast = 0;
  function wsPing() {
    if (!wsOpen || !wsSocket) return;
    try { wsSocket.send(JSON.stringify({ jsonrpc: '2.0', id: 'ping', method: 'queue.ping' })); } catch (e) {}
  }
  function wsConnect() {
    if (typeof WebSocket !== 'function' || typeof location === 'undefined') return;
    var sock;
    try { sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/oq/v1/ws'); } catch (e) { return; }
    wsSocket = sock;
    sock.onopen = function () { wsOpen = true; wsTries = 0; wsLast = Date.now(); wsPing(); };
    sock.onmessage = function (ev) {
      wsLast = Date.now();
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m) return;
      if (m.method === 'queue.ready') { scheduleLive(); return; }
      if (m.method !== 'queue.changed') return;
      scheduleLive();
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
  // Тихий обрыв сокета (сон ноутбука, смена сети) не даёт onclose: без пинга страница до 60 с считала бы
  // соединение живым и не перечитывала очередь. Пинг каждые 20 с; молчание дольше 65 с — закрыть и переподключить.
  setInterval(function () {
    if (!wsOpen || !wsSocket) return;
    if (Date.now() - wsLast > 65000) { try { wsSocket.close(); } catch (e) {} return; }
    if (Date.now() - wsLast > 20000) wsPing();
  }, 15000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) loadLive(); });
  window.addEventListener('online', function () { loadLive(); });
  setInterval(function () { var b = document.getElementById('pult-sess'); if (b && b.open && !document.hidden) loadSessions(); }, 60000);
  setInterval(function () { if (!document.hidden && !wsOpen) loadLive(); }, 12000);
  setInterval(function () { if (!document.hidden && wsOpen) loadLive(); }, 60000);
  wsConnect();
  window.addEventListener('hashchange', function () { setTimeout(function () { if (/[#&]item=/.test(location.hash)) { applyHash(); renderAll(); } }, 30); });


  /* ── мобильный drawer деталей: выезжает справа на весь экран ───── */
  var MOBILE_BP = 860;
  var drawerOpen = false;
  var drawerAnimate = false;
  var drawerPushed = false;
  var savedListScroll = 0;
  var swipeStart = null;

  function isMobile(){ return window.innerWidth <= MOBILE_BP; }

  // Порядок пунктов — как в классической /queue (orderItems): от старых к новым по added, затем по createdAt,
  // затем по id; в «одной очереди» выполненные — после открытых. Время правки пункта порядок не меняет.
  function orderedVisible(vis){
    function cmp(a, b){ return a < b ? -1 : a > b ? 1 : 0; }
    function doneOf(it){ return it.state === 'done' || done(it) ? 1 : 0; }
    var sorted = vis.slice().sort(function(a, b){
      return doneOf(a) - doneOf(b) || cmp(a.added || '', b.added || '') || (a.createdAt || 0) - (b.createdAt || 0) || cmp(String(a.id), String(b.id));
    });
    if (state.order === 'sections'){
      var out = [];
      KINDS.forEach(function(k){
        sorted.forEach(function(it){ if (it.kind === k.id) out.push(it); });
      });
      sorted.forEach(function(it){
        if (!KINDS.some(function(k){ return k.id === it.kind; })) out.push(it);
      });
      return out;
    }
    return sorted;
  }

  function drawerHtml(vis){
    var order = orderedVisible(vis);
    var idx = order.findIndex(function(x){ return x.id === currentId; });
    var it = idx >= 0 ? order[idx] : null;
    var canPrev = idx > 0, canNext = idx >= 0 && idx < order.length - 1;
    return '<div class="pult-drawer-backdrop open" data-drawer-backdrop></div>' +
      '<aside class="pult-drawer open' + (drawerAnimate ? ' enter' : '') + '" role="dialog" aria-modal="true" aria-label="Детали задачи" tabindex="-1">' +
        '<div class="pult-drawer-head">' +
          '<button class="pult-drawer-btn icon" type="button" data-drawer-menu aria-label="Меню очереди" title="Меню">☰</button>' +
          '<div class="ttl">' + esc(it ? it.title : 'Детали') + '</div>' +
          '<button class="pult-drawer-btn close" type="button" data-drawer-close aria-label="Закрыть детали">✕ Закрыть</button>' +
        '</div>' +
        '<div class="pult-drawer-body"><div class="in">' + detailHtml(vis) + '</div></div>' +
        '<div class="pult-drawer-foot">' +
          '<button class="pult-drawer-btn" type="button" data-drawer-prev' + (canPrev ? '' : ' disabled') + ' aria-label="Предыдущая задача">← Предыдущая</button>' +
          '<span class="pult-drawer-pos">' + (idx >= 0 ? (idx + 1) : 0) + ' / ' + order.length + '</span>' +
          '<button class="pult-drawer-btn" type="button" data-drawer-next' + (canNext ? '' : ' disabled') + ' aria-label="Следующая задача">Следующая →</button>' +
        '</div>' +
      '</aside>';
  }

  function bindDrawer(){
    var back = wsEl.querySelector('[data-drawer-backdrop]');
    if (back) back.addEventListener('click', function(){ closeDrawer(); });
    wsEl.querySelectorAll('[data-drawer-close]').forEach(function(b){ b.addEventListener('click', function(){ closeDrawer(); }); });
    wsEl.querySelectorAll('[data-drawer-menu]').forEach(function(b){
      b.addEventListener('click', function(e){ e.stopPropagation(); document.getElementById('rail').classList.add('open'); });
    });
    wsEl.querySelectorAll('[data-drawer-prev]').forEach(function(b){ b.addEventListener('click', function(){ stepDrawer(-1); }); });
    wsEl.querySelectorAll('[data-drawer-next]').forEach(function(b){ b.addEventListener('click', function(){ stepDrawer(1); }); });
    drawerAnimate = false;
  }

  function openDrawer(){
    if (!isMobile() || state.view !== 'split') return;
    savedListScroll = window.pageYOffset || document.documentElement.scrollTop || 0;
    if (!drawerOpen){
      drawerOpen = true;
      drawerAnimate = true;
      if (!drawerPushed){
        try { history.pushState({ pultDrawer: currentId || true }, '', location.href); drawerPushed = true; } catch(e){}
      }
      document.body.classList.add('pult-drawer-open');
    }
    renderWorkspace();
    var d = wsEl.querySelector('.pult-drawer');
    if (d){ try { d.focus({ preventScroll: true }); } catch(e){} }
  }

  function closeDrawerState(){
    drawerOpen = false;
    drawerAnimate = false;
    drawerPushed = false;
    document.body.classList.remove('pult-drawer-open');
  }

  function closeDrawer(fromHistory){
    if (!drawerOpen) return;
    var pushed = drawerPushed;
    closeDrawerState();
    if (!fromHistory && pushed){ try { history.back(); } catch(e){} }
    if (state.page === 'queue' && state.view === 'split') renderWorkspace();
    var y = savedListScroll;
    requestAnimationFrame(function(){ try { window.scrollTo(0, y); } catch(e){} });
  }

  function stepDrawer(dir){
    var order = orderedVisible(visible());
    var idx = order.findIndex(function(x){ return x.id === currentId; });
    var to = idx + dir;
    if (idx < 0 || to < 0 || to >= order.length) return;
    currentId = order[to].id;
    drawerAnimate = false;
    renderWorkspace();
    var body = wsEl.querySelector('.pult-drawer-body');
    if (body) body.scrollTop = 0;
  }

  document.addEventListener('keydown', function(e){
    if (e.key === 'Escape' && drawerOpen && !dlg.classList.contains('open')) closeDrawer();
  });

  window.addEventListener('popstate', function(){
    if (drawerOpen){ drawerPushed = false; closeDrawer(true); }
  });

  window.addEventListener('resize', function(){
    if (!isMobile() && drawerOpen){ drawerPushed = false; closeDrawer(true); }
  });

  document.addEventListener('touchstart', function(e){
    if (!drawerOpen || !e.touches || e.touches.length !== 1) return;
    var t = e.target;
    if (t && t.closest && t.closest('input, textarea, select')) return;
    if (!t || !t.closest || !t.closest('.pult-drawer')) return;
    swipeStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, { passive: true });

  document.addEventListener('touchend', function(e){
    if (!swipeStart || !drawerOpen) return;
    var t = e.changedTouches && e.changedTouches[0];
    var st = swipeStart; swipeStart = null;
    if (!t) return;
    var dx = t.clientX - st.x, dy = t.clientY - st.y;
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    if (dx > 0) closeDrawer();
    else stepDrawer(1);
  }, { passive: true });

  document.addEventListener('touchcancel', function(){ swipeStart = null; }, { passive: true });
})();
