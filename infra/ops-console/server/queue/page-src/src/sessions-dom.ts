// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.

  var URL_ = '/api/oq/v1/sessions', OPEN_KEY = 'owner-queue-sessions-open';
  var box = null, body = null, count = null, timer = 0, etag = '', view = null, seq = 0, painted = '', failed = false;
  function paint() {
    if (!body) return;
    var html = view ? oqsRender(view, Date.now(), -new Date().getTimezoneOffset())
      : '<p class="sec-note">' + (failed ? 'Не удалось загрузить сессии — повтор через минуту.' : 'Загрузка…') + '</p>';
    if (html !== painted) { body.innerHTML = html; painted = html; }
    count.textContent = view && view.at ? String(oqsCount(view)) : '';
  }
  function load() {
    if (!box || !box.open || document.hidden) return;
    var s = ++seq, h = { Accept: 'application/json' };
    if (etag) h['If-None-Match'] = etag;
    fetch(URL_, { credentials: 'same-origin', cache: 'no-store', headers: h }).then(function (r) {
      if (s !== seq || r.status === 304) return null;
      failed = !r.ok;
      if (!r.ok) return null;
      etag = r.headers.get('ETag') || '';
      return r.json().then(function (v) { if (s === seq && v && typeof v === 'object') view = v; });
    }).then(paint, function () { if (s === seq) failed = true; paint(); });
  }
  function arm() {
    clearInterval(timer);
    timer = box.open ? setInterval(load, OQS_POLL_MS) : 0;
  }
  function mount() {
    var host = document.getElementById('agents');
    if (!host || box) return;
    box = document.createElement('details');
    box.className = 'sess';
    box.id = 'sess';
    var sum = document.createElement('summary');
    sum.innerHTML = '<h2 class="sec">Сессии</h2><span class="sec-count" id="sess-count"></span>';
    body = document.createElement('div');
    body.className = 'sess-body';
    box.appendChild(sum);
    box.appendChild(body);
    count = sum.querySelector('#sess-count');
    host.insertBefore(box, host.firstChild);
    try { if (localStorage.getItem(OPEN_KEY) === '1') box.open = true; } catch (e) { /* хранилище недоступно */ }
    box.addEventListener('toggle', function () {
      try { if (box.open) localStorage.setItem(OPEN_KEY, '1'); else localStorage.removeItem(OPEN_KEY); } catch (e) { /* хранилище недоступно */ }
      arm();
      if (box.open) { paint(); load(); }
    });
    arm();
    if (box.open) load();
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
