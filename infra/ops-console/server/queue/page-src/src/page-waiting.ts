
  var waitingBtn: any = document.getElementById('waiting-btn'), waitingN: any = document.getElementById('waiting-n');
  var waitingTimer: any = 0;
  function isWaiting(it: any): boolean { return !!(it && it.scheduledAt && Date.parse(it.scheduledAt) > Date.now()); }
  function waitingOpen(): number { return allItems().filter(function (it) { return isWaiting(it) && !isDone(it, state[it.id] || {}); }).length; }
  function paintWaitingHeader(n?: any) {
    if (!waitingBtn) return;
    if (typeof n !== 'number') n = waitingOpen();
    var on = document.body.classList.contains('show-waiting');
    if (waitingN) waitingN.textContent = n ? String(n) : '';
    var label = (on ? 'Скрыть ожидающие' : 'Показать ожидающие') + (n ? ' (' + n + ')' : '');
    waitingBtn.setAttribute('aria-label', label);
    waitingBtn.title = label;
    waitingBtn.setAttribute('aria-pressed', String(on));
    var proxy = document.querySelector('.jump-act[data-proxy="waiting-btn"]');
    if (proxy) proxy.textContent = label;
  }
  function setWaiting(on: any): void {
    document.body.classList.toggle('show-waiting', on);
    paintWaitingHeader();
  }
  if (waitingBtn) {
    waitingBtn.addEventListener('click', function () { setWaiting(waitingBtn.getAttribute('aria-pressed') !== 'true'); });
  }
  function scheduleWaiting() {
    clearTimeout(waitingTimer);
    var next = 0;
    allItems().forEach(function (it) {
      if (!it.scheduledAt) return;
      var t = Date.parse(it.scheduledAt);
      if (t > Date.now() && (!next || t < next)) next = t;
    });
    if (next) waitingTimer = setTimeout(function () { render(); }, Math.min(next - Date.now() + 250, 2147480000));
  }
  // ── «Отложить» пункт (Q-51): срок scheduledAt скрывает пункт из открытых до выбранного момента (isWaiting и CSS),
  // после срока пункт возвращается сам. Периоды — минуты, часы, дни, недели. Срок пишется в items/<id> (PATCH):
  // scheduledAt читают страница (is-waiting), бот и open-снимок.
  var SNOOZE_PERIODS: Array<{ ms: number; label: string }> = [
    { ms: 15 * 60 * 1000, label: '15 мин' },
    { ms: 60 * 60 * 1000, label: '1 ч' },
    { ms: 3 * 60 * 60 * 1000, label: '3 ч' },
    { ms: 12 * 60 * 60 * 1000, label: '12 ч' },
    { ms: 24 * 60 * 60 * 1000, label: '1 д' },
    { ms: 3 * 24 * 60 * 60 * 1000, label: '3 д' },
    { ms: 7 * 24 * 60 * 60 * 1000, label: '1 нед' },
  ];
  function snoozeAt(ms: number, now?: number): string {
    return new Date((typeof now === 'number' ? now : Date.now()) + ms).toISOString();
  }
  function snoozeControlsHtml(it: any): string {
    if (!it || !it.fromDb || it.archived === true) return '';
    if (isWaiting(it)) {
      return '<div class="snooze"><span class="snooze-until">⏳ отложено до ' + esc(fmtDT(new Date(it.scheduledAt))) + '</span>' +
        '<button type="button" class="snooze-clear" title="Вернуть в очередь сейчас">↩ Вернуть в очередь</button></div>';
    }
    var opts = SNOOZE_PERIODS.map(function (p) {
      return '<button type="button" class="snooze-set" data-ms="' + p.ms + '">' + esc(p.label) + '</button>';
    }).join('');
    return '<div class="snooze"><details class="snooze-more"><summary title="Временно скрыть пункт из открытых">⏳ Отложить</summary>' +
      '<div class="snooze-opts" role="group" aria-label="На сколько отложить">' + opts + '</div></details></div>';
  }
  function snoozeItem(id: any, iso: any): void {
    var it = itemById(id);
    var prev = it ? it.scheduledAt : undefined;
    if (it) { if (iso) it.scheduledAt = iso; else delete it.scheduledAt; }
    render();
    var link: Promise<any> = window.claude && window.claude.use ? window.claude.use('db') : Promise.resolve(null);
    link.then(function (shared: any) {
      if (!shared) throw new Error('нет связи с очередью');
      return shared.doc('items/' + id).update({ scheduledAt: iso });
    }).catch(function () {
      var cur = itemById(id);
      if (cur) { if (prev) cur.scheduledAt = prev; else delete cur.scheduledAt; }
      render();
      var box = document.getElementById('oq-toasts');
      if (box) {
        var el = document.createElement('div'); el.className = 'oq-toast';
        el.textContent = 'Не удалось отложить пункт — попробуйте ещё раз';
        box.appendChild(el);
        setTimeout(function () { if (el.isConnected) el.remove(); }, 5000);
      }
    });
  }
