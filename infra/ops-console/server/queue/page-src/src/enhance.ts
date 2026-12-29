// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.
(function () {
  'use strict';
  function api(method, path, body) {
    return fetch('/api/oq/v1' + path, {
      method: method, credentials: 'same-origin',
      headers: Object.assign({ 'X-Ops-Csrf': '1' }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) { if (!res.ok) throw new Error(j.error || ('HTTP ' + res.status)); return j; });
    });
  }
  function say(el, text, err) {
    var s = el.querySelector('.saved');
    if (!s) return;
    s.textContent = text;
    s.classList.toggle('err', !!err);
  }
  function itemData(id) {
    var docs = window.__oqDocs ? window.__oqDocs('items') : [];
    for (var i = 0; i < docs.length; i++) if (docs[i].id === id) return docs[i].data;
    return null;
  }
  /** Вердикт «Контроля» в пункте: полный SHA головы (sha) и база PR (base); без обоих вливать нельзя. */
  function hasVerdict(id) {
    var d = itemData(id);
    return !!(d && /^[0-9a-f]{40}$/.test(d.sha || '') && /^[A-Za-z0-9._\/-]{1,200}$/.test(d.base || ''));
  }
  /** Исполнитель мёржа: при агенте кнопки «Влить» у владельца нет (IDEA-40). */
  function executorOf(id) {
    var d = itemData(id);
    return d && d.executor === 'agent' ? 'agent' : 'owner';
  }
  function syncButton(btn, id) {
    if (btn.dataset.busy) return;
    var ok = hasVerdict(id);
    var host = typeof btn.closest === 'function' ? btn.closest('.item') : null;
    var blocked = !!(host && host.classList && host.classList.contains('is-blocked'));
    btn.disabled = !ok || blocked;
    // Только при изменении: запись textContent — мутация childList, и наблюдатель ниже будил бы себя каждый кадр.
    var label = blocked ? 'Ждёт созависимую задачу' : ok ? 'Влить сейчас…' : 'Ждёт вердикта «Контроля»';
    var title = blocked ? 'Пока не решён пункт-зависимость — вливать нельзя' : ok ? '' : 'В пункте нет вердикта «Контроля» (поля sha и base) — вливать нельзя';
    if (btn.textContent !== label) btn.textContent = label;
    if (btn.title !== title) btn.title = title;
  }
  function mergeFlow(el, id, btn) {
    btn.dataset.busy = '1';
    btn.disabled = true;
    say(el, 'Спрашиваю GitHub…');
    api('GET', '/merge/' + encodeURIComponent(id)).then(function (m) {
      var what = m.skipCi ? 'без деплоя ([skip ci])' : (m.deploys && m.baseRef === 'main' ? 'ЗАПУСТИТ ДЕПЛОЙ ПРОДА' : 'деплой не ожидается');
      if (m.state !== 'open') throw new Error('PR #' + m.pr + ': ' + (m.state === 'merged' ? 'уже влит' : 'закрыт'));
      if (m.approval === 'missing') throw new Error('Нет вердикта «Контроля» (поля sha и base в пункте) — вливать нельзя');
      if (m.approval === 'mismatch') throw new Error('Голова PR ' + m.headSha.slice(0, 7) + ' — не та, что одобрил «Контроль» (' + m.approvedSha.slice(0, 7) + '): нужен новый вердикт');
      if (m.approval === 'base') throw new Error('«Контроль» одобрил PR для базы «' + m.approvedBase + '», а сейчас база «' + m.baseRef + '»: нужен новый вердикт');
      if (m.deployRunning && m.deploys && !m.skipCi) throw new Error('Сейчас идёт деплой — дождитесь окончания');
      var ok = window.confirm('Влить ' + m.repo + '#' + m.pr + ' «' + m.title + '»?\n\nКоммит: ' + m.headSha.slice(0, 7) + ' (' + m.headRef + ' → ' + m.baseRef + '), одобрен «Контролем»\nСпособ: ' + (m.method === 'squash' ? 'squash — одним коммитом' : 'merge — коммитом слияния') +
        (m.subject ? '\nЗаголовок: ' + m.subject : '') + '\nПоследствие: ' + what +
        (m.baseRef !== 'main' ? '\n\n⚠️ База PR — «' + m.baseRef + '», не main: прод не изменится, меняется ветка «' + m.baseRef + '»' : '') +
        (m.mergeable === false ? '\n\n⚠️ GitHub: ' + (m.mergeableState || 'есть конфликт') : ''));
      if (!ok) { say(el, ''); return null; }
      say(el, 'Вливаю…');
      return api('POST', '/merge/' + encodeURIComponent(id), { sha: m.headSha, version: m.version });
    }).then(function (r) { if (r) say(el, '✓ ' + r.message); })
      .catch(function (e) { say(el, e.message, true); })
      .then(function () { delete btn.dataset.busy; syncButton(btn, id); });
  }
  // Мёржи — в своём разделе или «одной очередью» в общем списке #sec-queue (кнопка раскладки в шапке страницы).
  function decorate() {
    document.querySelectorAll('#sec-merge .item[data-id], #sec-queue .item[data-kind="merge"][data-id]').forEach(function (el) {
      var btn = el.querySelector('.oq-merge');
      if (executorOf(el.dataset.id) === 'agent') { if (btn) btn.remove(); return; }
      if (!btn) {
        var row = el.querySelector('.answer');
        if (!row) return;
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'toggle oq-merge';
        btn.addEventListener('click', function () { mergeFlow(el, el.dataset.id, btn); });
        row.insertBefore(btn, row.firstChild);
      }
      syncButton(btn, el.dataset.id);
    });
    ['#sec-merge .sec-head', '#sec-queue .sec-head'].forEach(function (sel) {
      var head = document.querySelector(sel);
      if (!head || head.querySelector('.oq-redeploy')) return;
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'toggle oq-redeploy';
      b.textContent = 'Перезапустить деплой';
      b.addEventListener('click', function () {
        if (!window.confirm('Запустить деплой main на прод заново? ~3 минуты сайт отвечает 502.')) return;
        api('POST', '/redeploy').then(function (r) { window.alert(r.message); }, function (e) { window.alert(e.message); });
      });
      head.appendChild(b);
    });
  }
  var queued = false;
  new MutationObserver(function () {
    if (queued) return;
    queued = true;
    requestAnimationFrame(function () { queued = false; decorate(); });
  }).observe(document.body, { childList: true, subtree: true });
  decorate();
})();