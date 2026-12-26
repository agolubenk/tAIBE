/**
 * Пункты, поставленные на будущее (`scheduledAt` впереди): в обычной очереди и её счётчиках не видны — только
 * кнопкой «Ожидающие» в шапке (на телефоне — строкой в меню «Очередь»). Срок наступил — плановый render снимет класс.
 */
export const PAGE_WAITING = `
  var waitingBtn = document.getElementById('waiting-btn'), waitingN = document.getElementById('waiting-n');
  var waitingTimer = 0;
  function isWaiting(it) { return !!(it && it.scheduledAt && Date.parse(it.scheduledAt) > Date.now()); }
  function waitingOpen() { return allItems().filter(function (it) { return isWaiting(it) && !isDone(it, state[it.id] || {}); }).length; }
  function paintWaitingHeader(n) {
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
  function setWaiting(on) {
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
`;
