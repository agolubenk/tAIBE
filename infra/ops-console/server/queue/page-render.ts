/**
 * Страница /queue: якорь прокрутки, режим хранилища, отрисовка очереди, сохранение ответов,
 * окно прототипов, скрытие выполненных и применение снимков опроса.
 */
export const PAGE_RENDER = `  // Вызывать до render(): иначе render сначала спрячет выполненный пункт, и карточка мигнёт. Новый ответ на тающий
  // пункт — 10 с заново (снять класс и пересчитать стиль — анимация начнётся сначала, класс вернёт render).
  function markMelt(id) {
    var it = itemById(id);
    if (!it || !isDone(it, state[id])) { delete MELT[id]; return; }
    var el = itemEl(id);
    if (MELT[id] && el) { el.classList.remove('is-melting'); void el.offsetWidth; }
    MELT[id] = true;
  }
  document.addEventListener('animationstart', function (ev) {
    var id = ev.target && ev.target.dataset ? ev.target.dataset.id : '';
    if (/^oq-melt/.test(ev.animationName) && id && MELT[id]) kickMeltCount();
  });
  document.addEventListener('animationend', function (ev) {
    var id = ev.target && ev.target.dataset ? ev.target.dataset.id : '';
    if (!/^oq-melt/.test(ev.animationName) || !id || !MELT[id]) return;
    delete MELT[id];
    render();
  });

  // Якорь прокрутки (просьба владельца 15.11): новые пункты, ответы с других устройств, конец таяния и графики выше не
  // сдвигают карточку под курсором (или с фокусом); без них — верхнюю видимую. ANCHOR — где она была после последней
  // прокрутки; после изменений страницы она возвращается туда же. Браузерный якорь выключен (overflow-anchor у html):
  // он держит верхний видимый узел, теряет его, когда пункты базы перемонтируются, а в Safari его нет.
  var HOVER = null, ANCHOR = { id: null, top: 0 };
  function shown(el) { return !!el && el.isConnected && el.getClientRects().length > 0; }
  function anchorPick() {
    var vh = window.innerHeight;
    var inView = function (el) { if (!shown(el)) return false; var r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < vh; };
    var h = itemEl(HOVER); if (inView(h)) return h;
    var a = document.activeElement, f = a && a.closest ? a.closest('.item[data-id]') : null; if (inView(f)) return f;
    var all = document.querySelectorAll('section .list > .item[data-id]'), part = null;
    for (var i = 0; i < all.length; i++) {
      if (!inView(all[i])) continue;
      if (all[i].getBoundingClientRect().top >= 0) return all[i];
      part = part || all[i];
    }
    return part;
  }
  function rememberAnchor() {
    var el = anchorPick();
    ANCHOR.id = el ? el.dataset.id : null;
    ANCHOR.top = el ? el.getBoundingClientRect().top : 0;
  }
  function restoreAnchor() {
    var el = itemEl(ANCHOR.id);
    if (shown(el)) {
      var d = el.getBoundingClientRect().top - ANCHOR.top;
      if (Math.abs(d) >= 1) window.scrollBy(0, d);
    }
    rememberAnchor();
  }
  // Прокрутка — синхронно, без отложенного кадра: изменение страницы до кадра вернуло бы её к старому месту.
  window.addEventListener('scroll', rememberAnchor, { passive: true });
  document.addEventListener('pointerover', function (ev) {
    if (ev.pointerType === 'touch') return; // у касания нет наведения
    var id = itemOf(ev.target);
    if (id !== HOVER) { HOVER = id; rememberAnchor(); }
  });
  document.addEventListener('pointerout', function (ev) { if (!ev.relatedTarget) { HOVER = null; rememberAnchor(); } });
  // Касание: тап по тающей карточке держит её (.is-held), тап в другом месте отпускает — таяние начинается заново.
  document.addEventListener('pointerdown', function (ev) {
    if (ev.pointerType !== 'touch') return;
    var id = itemOf(ev.target);
    document.querySelectorAll('.item.is-held').forEach(function (el) { if (el.dataset.id !== id) el.classList.remove('is-held'); });
    var el = MELT[id] && itemEl(id);
    if (el) el.classList.add('is-held');
  }, { passive: true });
  // Страница поменяла высоту не через render (отчёты и графики дорисовались) — тот же возврат после раскладки, до кадра.
  if (window.ResizeObserver) new ResizeObserver(function () { restoreAnchor(); }).observe(document.querySelector('main.wrap') || document.body);

  ITEMS.forEach(function (it) { mount(it, false); });
  placeItems();
  showTarget();

  var modeEl = document.getElementById('mode');
  function setMode(mode) {
    modeEl.dataset.mode = mode;
    modeEl.textContent = mode === 'shared'
      ? 'Ответы сохраняются и видны агенту'
      : 'Ответы сохраняются только в этом браузере — продублируйте важное в чате';
  }

  // Форматтеры Intl — один на формат: toLocale*String собирает новый на каждый вызов, а страница форматирует время у
  // каждого пункта и тысячи дат «Хода работ» на каждое изменение данных (профиль OPS-76: половина времени renderDash).
  var FMT_HM = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
  function fmtTime(iso) { try { return FMT_HM.format(new Date(iso)); } catch (e) { return ''; } }

  function render() {
    placeItems();
    var total = 0, done = 0;
    allItems().forEach(function (it) {
      var el = document.querySelector('.item[data-id="' + it.id + '"]');
      if (!el) return;
      var e = state[it.id] || {};
      var st = itemState(it, e), d = st === 'done', again = st === 'again';
      el.classList.toggle('is-done', d);
      el.classList.toggle('is-again', again);
      var blocked = blockedDeps(it);
      el.classList.toggle('is-blocked', blocked.length > 0);
      var depsBox = el.querySelector('.deps');
      if (depsBox) {
        var depHtml = blocked.map(function (id) { return depChipHtml(id); }).join('');
        if (depsBox.__html !== depHtml) { depsBox.innerHTML = depHtml; depsBox.__html = depHtml; }
      }
      el.querySelectorAll('.answer .opt, .answer .gopt, .answer .gconfirm, .answer .gdone, .answer .gedit, .answer .cb, .answer .field, .answer .date-input, .answer .reopen').forEach(function (n) { n.disabled = blocked.length > 0; });
      if (!d) delete MELT[it.id]; // ответ снят или «ждёт вас снова» — таять нечему
      el.classList.toggle('is-melting', !!MELT[it.id]);
      markAgain(el, again);
      if (it.grilling) paintGrill(el, it, e);
      markUpdated(el, it);
      // Уточнение владельца: задача открыта, сообщение у агента; метка, рамка и строка статуса.
      var cOn = e.clarify === true && !d;
      var cAnswered = cOn && clarifyAnswered(e);
      el.classList.toggle('is-clarify', cOn);
      var ct = el.querySelector('.clarify-toggle');
      if (ct) {
        ct.setAttribute('aria-checked', String(cOn));
        ct.classList.toggle('is-ack', cAnswered);
        ct.textContent = cAnswered ? 'Ознакомился' : 'Уточнить';
        ct.title = cAnswered ? 'Ответ получен — отметить прочитанным; после можно уточнить снова' : 'Уточнение агенту без закрытия задачи';
      }
      var chipsEl = el.querySelector('.chips'), cchip = chipsEl && chipsEl.querySelector('.chip-clarify');
      if (cOn && chipsEl) {
        if (!cchip) { chipsEl.insertAdjacentHTML('beforeend', '<span class="chip chip-clarify"></span>'); cchip = chipsEl.querySelector('.chip-clarify'); }
        if (cchip) cchip.textContent = cAnswered ? 'ответ на уточнении' : 'уточнение агенту';
      } else if (!cOn && cchip) cchip.remove();
      var cs = el.querySelector('.clarify-status');
      if (cs) {
        if (!cOn) { cs.className = 'clarify-status'; cs.textContent = ''; }
        else if (cAnswered) { cs.className = 'clarify-status on'; cs.textContent = 'Ответ сессии получен — нажмите «Ознакомился», чтобы свернуть уточнение.'; }
        else {
          var ansAt = Date.parse(e.ownerAt || e.at || ''), agAt = Date.parse(e.agentAt || '');
          var working = (e.agentStatus === 'taken' || e.agentStatus === 'doing') && (isNaN(ansAt) || (!isNaN(agAt) && agAt > ansAt));
          cs.className = 'clarify-status on' + (working ? ' work' : '');
          cs.textContent = working ? 'Уточнение у агента — в работе' : 'Уточнение доставлено агенту — ждёт ответа';
        }
      }
      var cth = el.querySelector('.clarify-thread');
      if (cth) {
        var cthHtml = cOn || (Array.isArray(e.clarifyLog) && e.clarifyLog.length) ? clarifyThreadHtml(e) : '';
        if (cth._html !== cthHtml) { cth.innerHTML = cthHtml; cth._html = cthHtml; }
      }
      var flbl = el.querySelector('.field-label'), finp = el.querySelector('.field');
      if (flbl && finp) {
        if (cOn) { flbl.textContent = 'Уточнение агенту (задача не закроется)'; finp.placeholder = 'Что уточнить — сообщение уйдёт агенту, задача останется открытой'; }
        else { flbl.textContent = flbl.dataset.defaultLabel || flbl.textContent; finp.placeholder = finp.dataset.defaultPh || finp.placeholder; }
      }
      el.querySelectorAll('.opt').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.opt === e.choice)); });
      // «Ждёт вас снова» — галочка снята: одно нажатие «Сделано» и есть новый ответ (at позже записи агента).
      var cb = el.querySelector('.cb'); if (cb) cb.checked = !!e.done && !again;
      var f = el.querySelector('.field'); if (f && document.activeElement !== f) f.value = e.note || '';
      el.querySelectorAll('.date-input').forEach(function (n) {
        if (document.activeElement !== n) n.value = (e.dates && typeof e.dates === 'object' && e.dates[n.dataset.part]) || '';
      });
      var sum = el.querySelector('.summary-answer');
      if (sum) {
        var opt = it.options && it.options.filter(function (o) { return o.id === e.choice; })[0];
        var dsText = datesSummary(it.dateSpec, e.dates);
        sum.textContent = it.grilling ? (d ? '✓ Ответы подтверждены' + (dsText ? ' · ' + dsText : '') : '')
          : d ? ('✓ ' + (opt ? opt.label : (LABELS[it.kind].done || 'Сделано')) + (dsText ? ' · ' + dsText : '') + (e.note ? ' — ' + e.note.slice(0, 140) : '')) : '';
      }
      paintRelayItem(el, it, e, d);
      var ag = el.querySelector('.agent-status');
      if (ag) {
        var on = !!e.agentStatus;
        ag.classList.toggle('on', on);
        ag.innerHTML = on ? '<span class="st st-' + esc(e.agentStatus) + '">' + esc(ST_LABEL[e.agentStatus] || e.agentStatus) + '</span><span>Агент: ' + esc(e.agentNote || '') + '</span>' : '';
      }
      var sv = el.querySelector('.saved');
      if (sv) {
        // Несохранённая правка (pending) хранится в браузере и переживает перезагрузку (ревью «Контроля» #324, п. 2):
        // без отметки она выглядела бы сохранённой.
        var unsaved = !!saveErr[it.id] || (e.pending && !inflight[it.id]);
        sv.classList.toggle('err', unsaved || !!conflict[it.id]);
        sv.textContent = conflict[it.id] ? 'Ответ изменён в другом месте — показан сохранённый'
          : saveErr[it.id] ? 'Не сохранилось у агента — повторю сам; срочно — продублируйте в чате'
          : unsaved ? 'Не сохранилось — повторю, когда страница подключится'
          : e.pending ? 'Сохраняю…'
          : (savedAt[it.id] || e.at) ? 'Сохранено ' + fmtTime(savedAt[it.id] || e.at) : '';
      }
      if (it.kind !== 'inbox') { total++; if (d) done++; } // входящие — не дела владельца, в прогресс не идут
    });
    var openBy = {}, againBy = {}, qn = 0, qk = 0;
    document.querySelectorAll('section[data-section]').forEach(function (sec) {
      var kind = sec.dataset.section, n = 0, k = 0, a = 0;
      allItems().forEach(function (it) {
        if (it.kind !== kind) return;
        n++;
        var s = itemState(it, state[it.id] || {});
        if (s === 'done') k++; else if (s === 'again') a++;
      });
      var c = sec.querySelector('[data-count]'); if (c) c.textContent = queueReady() ? k + ' из ' + n : '…';
      openBy[kind] = n - k; againBy[kind] = a;
      if (listOfKind(kind, 'one') === 'queue') { qn += n; qk += k; }
    });
    // Общий список «одной очередью» — сумма четырёх разделов (считается и при раскладке по разделам: он лишь скрыт).
    var qc = document.querySelector('#sec-queue [data-count]'); if (qc) qc.textContent = queueReady() ? qk + ' из ' + qn : '…';
    jumpQueue(openBy, againBy);
    document.getElementById('progress').textContent = !queueReady() ? 'Загружаю ответы…'
      : (queueStale() ? 'Снимок 16.10, нет связи · сделано ' : 'Сделано ') + done + ' из ' + total;
    document.getElementById('bar').style.width = (queueReady() && total ? Math.round(done * 100 / total) : 0) + '%';
    kickMeltCount();
    scheduleDash();
    restoreAnchor();
  }

  // Сбой сохранения — повтор сам, с паузой 5 → 10 → … → 60 с, пока не сохранится (линза GLM #214): иначе ответ живёт
  // только в этом браузере, а владелец думает, что агент его видит. Отказ консоли по существу (4xx, кроме 429) не
  // повторяем — «не сохранилось» остаётся на экране.
  var retryWait = {}, retryTimer = {};
  function retryLater(id, err) {
    var st = err && err.status;
    if (st && st < 500 && st !== 429) return;
    retryWait[id] = Math.min((retryWait[id] || 2500) * 2, 60000);
    clearTimeout(retryTimer[id]);
    retryTimer[id] = setTimeout(function () { if (saveErr[id] && !inflight[id]) persist(id); }, retryWait[id]);
  }
  // Правка ответа помнит, от какого сохранённого ответа начата (base = at сохранённого, '' — ответа не было), и
  // сохраняется с ifAnswerAt: другой ответ, сохранённый за это время, — 409, и повтор старой правки его не перепишет
  // (ревью «Контроля» #324, п. 1). pending и base лежат в localStorage вместе с ответом: после перезагрузки
  // несохранённое повторяется с той же проверкой.
  function persist(id) {
    var e = entry(id);
    var pit = itemById(id);
    if (pit && pit.grilling && !e.assessment && !GRILL_CHECKING[id]) { saveLocal(); return; }
    if (!e.pending) { e.base = e.serverAt || ''; e.pending = true; }
    conflict[id] = false;
    saveLocal();
    if (!remote) return;
    if (inflight[id]) { dirty[id] = true; return; }
    inflight[id] = true;
    (async function () {
      try {
        do {
          dirty[id] = false;
          var sent = entry(id).at || '';
          var res = await remote.save(id, entry(id), entry(id).base || '');
          if (res && typeof res.version === 'number') savedVersion[id] = res.version;
          if (res && res.data && typeof res.data === 'object') {
            if (res.data.answers && typeof res.data.answers === 'object') entry(id).answers = res.data.answers;
            if (res.data.assessment && typeof res.data.assessment === 'object') entry(id).assessment = res.data.assessment;
          }
          entry(id).base = sent; // своё сохранено: следующая правка в этом цикле — уже от него
        } while (dirty[id]);
        var ok = entry(id);
        ok.serverAt = ok.base || ''; ok.pending = false; delete ok.base;
        savedAt[id] = new Date().toISOString(); saveErr[id] = false; retryWait[id] = 0;
        if (toastAfter[id]) { delete toastAfter[id]; showTaskToast(id); }
        saveLocal();
      } catch (err) {
        if (err && err.status === 409) dropStaleEdit(id);
        else { saveErr[id] = true; retryLater(id, err); }
      }
      finally {
        inflight[id] = false;
        if (GRILL_CHECKING[id]) { GRILL_CHECKING[id] = false; if (!saveErr[id]) GRILL_EDIT[id] = false; }
        render();
      }
    })();
  }
  // Сохранён другой ответ: своя правка устарела. Повтор снят, следующий снимок покажет сохранённое (at '' — снимок
  // возьмётся без сравнения времени с часами этого устройства).
  function dropStaleEdit(id) {
    var e = entry(id);
    e.pending = false; delete e.base; e.at = '';
    saveErr[id] = false; dirty[id] = false; conflict[id] = true;
    clearTimeout(retryTimer[id]); retryWait[id] = 0;
    saveLocal();
  }

  function itemOf(node) { var el = node.closest && node.closest('.item[data-id]'); return el ? el.dataset.id : null; }

  var protoDlg = document.getElementById('proto-dlg'), protoFrame = document.getElementById('proto-frame'), protoTitle = document.getElementById('proto-title'), protoOpen = document.getElementById('proto-open');
  var lastProtoBtn = null;
  function closeProtoModal() {
    if (!protoDlg) return;
    if (typeof protoDlg.close === 'function') protoDlg.close();
    else { protoDlg.removeAttribute('open'); if (protoFrame) protoFrame.removeAttribute('src'); }
  }
  if (protoDlg && protoFrame) {
    protoDlg.addEventListener('close', function () {
      protoFrame.removeAttribute('src');
      if (lastProtoBtn && typeof lastProtoBtn.focus === 'function') lastProtoBtn.focus();
      lastProtoBtn = null;
    });
    protoDlg.addEventListener('click', function (ev) { if (ev.target === protoDlg) closeProtoModal(); });
  }
  var protoClose = document.getElementById('proto-close');
  if (protoClose) protoClose.addEventListener('click', closeProtoModal);

  document.addEventListener('click', function (ev) {
    var t = ev.target;
    var pb = t.closest && t.closest('.proto-btn');
    if (pb) {
      var href = pb.dataset.proto || '';
      if (/^https:\\/\\/[^\\s"<>]+$/.test(href) && protoDlg && protoFrame) {
        ev.preventDefault();
        lastProtoBtn = pb;
        if (protoTitle) protoTitle.textContent = pb.dataset.protoTitle || 'Прототип';
        if (protoOpen) protoOpen.href = href;
        protoFrame.src = href;
        if (typeof protoDlg.showModal === 'function') protoDlg.showModal(); else protoDlg.setAttribute('open', '');
      }
      return;
    }
    // Клик по полю даты открывает календарь: нативный пикер по клику в тело поля не всегда вызывается.
    var dpick = t.closest && t.closest('.date-input');
    if (dpick && typeof dpick.showPicker === 'function') {
      try { dpick.showPicker(); } catch (err) { /* без жеста браузер откажет */ }
    }
    var card = t.closest && t.closest('.item[data-src="db"]');
    if (card && Object.prototype.hasOwnProperty.call(UPDATED, card.dataset.id)) markSeen(card.dataset.id);
    var cid = t.closest && t.closest('[data-copy-id]');
    if (cid) { copyText(cid.getAttribute('data-copy-id') || '', cid); return; }
    var clink = t.closest && t.closest('[data-copy-link]');
    if (clink) { var linkId = clink.getAttribute('data-copy-link') || ''; copyText(location.origin + location.pathname + '#item=' + encodeURIComponent(linkId), clink); return; }
    var ctg = t.closest && t.closest('.clarify-toggle');
    if (ctg) {
      var tgId = itemOf(ctg); if (!tgId) return;
      var te = entry(tgId);
      if (te.clarify && clarifyAnswered(te)) {
        ackClarify(te);
        persist(tgId); render(); return;
      }
      if (te.clarify) { te.clarify = false; te.clarifyClear = true; markOwnAnswer(te); persist(tgId); }
      else { te.clarify = true; te.done = false; te.choice = null; markOwnAnswer(te); if (te.note && te.note.trim()) { toastAfter[tgId] = true; persist(tgId); } else saveLocal(); }
      render(); return;
    }
    var hbtn = t.closest && t.closest('.hist-btn');
    if (hbtn) { var hid = itemOf(hbtn); if (hid) openHistory(hid, hbtn); return; }
    var hmore = t.closest && t.closest('.hist-more');
    if (hmore) {
      var next = hmore.dataset.next;
      if (next) { hmore.remove(); loadHistory(histItem, next, true); }
      return;    }
    var gopt = t.closest && t.closest('.gopt');
    if (gopt) {
      var gid = itemOf(gopt); if (!gid) return;
      var gq = gopt.closest('.gq'); if (!gq) return;
      var ge = entry(gid); ge.answers = ge.answers && typeof ge.answers === 'object' ? ge.answers : {};
      var goid = gopt.dataset.opt;
      var gprev = ge.answers[gq.dataset.q];
      ge.answers[gq.dataset.q] = goid === '__custom'
        ? { option: '__custom', text: gprev && gprev.option === '__custom' ? (gprev.text || '') : '' }
        : { option: goid };
      delete ge.assessment; saveLocal(); render();
      if (goid === '__custom') {
        var gcard = itemEl(gid);
        var ginp = gcard && gcard.querySelector('.gq[data-q="' + gq.dataset.q + '"] .gcustom');
        if (ginp) setTimeout(function () { ginp.focus(); }, 0);
      }
      return;
    }
    var dpre = t.closest && t.closest('.date-preset');
    if (dpre) {
      var dpid = itemOf(dpre); if (!dpid) return;
      var dpi = itemById(dpid), dpe = entry(dpid), dpspec = dpi && dpi.dateSpec;
      if (!dpspec) return;
      var pd = dpre.dataset.preset || '';
      var ymd = function (off) { var x = new Date(); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() + off); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
      if (pd === 'clear') dpe.dates = null;
      else if (dpspec.mode === 'range') dpe.dates = pd === 'month' ? { from: ymd(0), to: ymd(30) } : { from: ymd(0), to: ymd(7) };
      else if (dpspec.mode === 'until') dpe.dates = { to: ymd(pd === 'month' ? 30 : 7) };
      else dpe.dates = { from: ymd(pd === 'tomorrow' ? 1 : 0) };
      markOwnAnswer(dpe); markMelt(dpid); persist(dpid); render(); return;
    }
    var gcopy = t.closest && t.closest('.grill-copy');
    if (gcopy) {
      var gcid2 = itemOf(gcopy), gcit = gcid2 && itemById(gcid2);
      if (!gcit || !gcit.grilling) return;
      var gce = entry(gcid2);
      var gtext = gcit.grilling.questions.map(function (q, i) { return (i + 1) + '. ' + q.title + ' — ' + grillingAnswerLabel(q, (gce.answers || {})[q.id]); }).join(String.fromCharCode(10));
      copyText(gtext, gcopy);
      return;
    }
    var gconfirm = t.closest && t.closest('.gconfirm');
    if (gconfirm) {
      var cid = itemOf(gconfirm); if (!cid) return;
      var cit = itemById(cid), ce = entry(cid);
      if (!cit || !cit.grilling || !grillingComplete(cit.grilling, ce.answers)) return;
      GRILL_CHECKING[cid] = true; GRILL_EDIT[cid] = false; ce.assessment = null; markOwnAnswer(ce); persist(cid); render(); return;
    }
    var gedit = t.closest && t.closest('.gedit');
    if (gedit) {
      var eid = itemOf(gedit); if (!eid) return;
      var ee = entry(eid);
      if (ee.done) { ee.done = false; ee.choice = null; markOwnAnswer(ee); persist(eid); }
      GRILL_EDIT[eid] = true; render(); return;
    }
    var gdone = t.closest && t.closest('.gdone');
    if (gdone) {
      var did = itemOf(gdone); if (!did) return;
      var de = entry(did); de.done = true; de.choice = 'grilled'; markOwnAnswer(de); markMelt(did); persist(did); render(); return;
    }
    var opt = t.closest && t.closest('.opt');
    if (opt) {
      var id = itemOf(opt); if (!id) return;
      var e = entry(id); e.choice = opt.dataset.opt; e.done = true; markOwnAnswer(e);
      markMelt(id); persist(id); render(); return;
    }
    var re = t.closest && t.closest('.reopen');
    if (re) {
      var rid = itemOf(re); if (!rid) return;
      var r = entry(rid); r.choice = null; r.done = false; markOwnAnswer(r);
      persist(rid); render(); return;
    }
    var b = t.closest && t.closest('.copy');
    if (b) {
      var code = b.parentElement.querySelector('code');
      var text = b.dataset.copy || (code ? code.textContent : '');
      var ok = function () { b.classList.add('ok'); var old = b.textContent; b.textContent = 'Скопировано'; setTimeout(function () { b.classList.remove('ok'); b.textContent = old; }, 1400); };
      var fallback = function () { if (b.dataset.copy) { window.prompt('Скопируйте ссылку', b.dataset.copy); return; } if (!code) return; var rg = document.createRange(); rg.selectNodeContents(code); var s = window.getSelection(); s.removeAllRanges(); s.addRange(rg); };
      try { if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(ok, fallback); else fallback(); } catch (err) { fallback(); }
    }
  });

  document.addEventListener('keydown', function (ev) {
    var gopt = ev.target && ev.target.closest && ev.target.closest('.gopt');
    if (!gopt) return;
    var gq = gopt.closest('.gq'); if (!gq) return;
    var list = Array.prototype.slice.call(gq.querySelectorAll('.gopt'));
    var i = list.indexOf(gopt), n = list.length, j = -1;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') j = (i + 1) % n;
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') j = (i - 1 + n) % n;
    if (j < 0) return;
    ev.preventDefault();
    list[j].focus();
  });

  document.addEventListener('input', function (ev) {
    var t = ev.target; if (!t || !t.classList || !t.classList.contains('gcustom')) return;
    var id = itemOf(t); if (!id) return;
    var q = t.closest('.gq'); if (!q) return;
    var e = entry(id); e.answers = e.answers && typeof e.answers === 'object' ? e.answers : {};
    var text = t.value.slice(0, 2000);
    if (text.trim()) e.answers[q.dataset.q] = { option: '__custom', text: text }; else delete e.answers[q.dataset.q];
    delete e.assessment; saveLocal(); render();
  });

  document.addEventListener('change', function (ev) {
    var t = ev.target, id = itemOf(t); if (!id) return;
    var e = entry(id);
    if (t.classList.contains('gcustom')) { return; }
    if (t.classList.contains('cb')) { e.done = t.checked; if (e.done && e.clarify) { e.clarify = false; e.clarifyClear = true; } markOwnAnswer(e); }
    else if (t.classList.contains('field')) {
      e.note = t.value.slice(0, 2e4); markOwnAnswer(e);
      if (e.clarify && e.note.trim()) { e.done = false; toastAfter[id] = true; }
    }
    else if (t.classList.contains('date-input')) {
      var dv = e.dates && typeof e.dates === 'object' ? { from: e.dates.from, to: e.dates.to } : {};
      if (t.value) dv[t.dataset.part] = t.value; else delete dv[t.dataset.part];
      var dit = itemById(id), dspec = dit && dit.dateSpec;
      var datesBox = t.closest('.dates'), derr = datesBox && datesBox.querySelector('.date-err');
      if (dspec && dspec.mode === 'range' && dv.from && dv.to && dv.from > dv.to) {
        t.value = (e.dates && e.dates[t.dataset.part]) || '';
        if (derr) derr.textContent = 'Дата «с» должна быть не позже «по»';
        if (t.setCustomValidity) t.setCustomValidity('Дата «с» должна быть не позже «по»');
        if (t.reportValidity) t.reportValidity();
        return;
      }
      if (derr) derr.textContent = '';
      if (t.setCustomValidity) t.setCustomValidity('');
      e.dates = dv.from || dv.to ? dv : null;
      markOwnAnswer(e);
    }
    else return;
    // persist до render: строка «Сохранено» показывает «Сохраняю…» (pending), а не время до записи (Claude-линза #337).
    markMelt(id); persist(id); render();
  });

  var hideBtn = document.getElementById('hide-done');
  function setHide(on) {
    hideBtn.setAttribute('aria-pressed', String(on));
    hideBtn.textContent = on ? 'Показать выполненные' : 'Скрыть выполненные';
    document.body.classList.toggle('hide-done', on);
    kickMeltCount();
  }
  setHide(true);
  hideBtn.addEventListener('click', function () { setHide(hideBtn.getAttribute('aria-pressed') !== 'true'); });

  function rowsOf(snap) {
    if (!snap) return [];
    var list = Array.isArray(snap) ? snap : (snap.docs || snap.items || snap.rows || snap.results || []);
    if (!Array.isArray(list) && typeof list === 'object') list = Object.keys(list).map(function (k) { return { id: k, data: list[k] }; });
    return list.map(function (d) {
      var id = d.id || d.key || d.doc_id || (typeof d.path === 'string' ? d.path.split('/').pop() : '');
      var data = typeof d.data === 'function' ? d.data() : (d.data || d.value || d.fields || d);
      return { id: id, data: data, version: typeof d.version === 'number' ? d.version : null, updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : 0,
        createdAt: typeof d.createdAt === 'number' ? d.createdAt : 0 };
    }).filter(function (r) { return r.id && r.data && typeof r.data === 'object'; });
  }
  function apply(snap) {
    LIVE.checks = true;
    // Снимок пришёл после сбоя опроса (подмена базы повторяет его, когда консоль снова ответила): ответы снова
    // сохраняются — страница возвращается к общей базе сама, без перезагрузки ботом или владельцем.
    if (remote && modeEl.dataset.mode === 'local') setMode('shared');
    rowsOf(snap).forEach(function (r) {
      // Снимок, снятый до своего сохранения (медленная сеть), — не тот ответ, от которого правят дальше: он откатил бы
      // базу правки, и следующая правка получила бы ложный 409 (ревью «Контроля» #324, minor).
      if (snapshotIsStale(r.version, savedVersion[r.id])) return;
      var e = entry(r.id);
      var snapAt = typeof r.data.at === 'string' ? r.data.at : '';
      // Своя правка ждёт повтора, а в базе уже другой ответ (не тот, от которого правка начата, и не она сама) —
      // правка устарела: повтор снимается сразу, не дожидаясь 409.
      if (e.pending && !inflight[r.id] && snapAt !== (e.base || '') && snapAt !== (e.at || '')) dropStaleEdit(r.id);
      e.serverAt = snapAt;
      // Ответ владельца из снимка — только если здесь нет своей несохранённой правки: снимок, снятый до сохранения,
      // откатил бы заметку, и следующий persist отправил бы старую поверх новой (линза GLM #214, major).
      if (ownerSnapshotApplies(e, r.data, !!inflight[r.id] || !!dirty[r.id] || !!saveErr[r.id] || !!e.pending)) {
        ownerFieldsInto(e, r.data);
      }
      agentFieldsInto(e, r.data);
    });
    saveLocal(); render();
  }

`
