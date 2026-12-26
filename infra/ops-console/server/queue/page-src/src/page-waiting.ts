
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
