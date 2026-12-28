// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.
  // Карточки t-boards задач агентов — по продуктам, внутри — по разрезу #pick-cards; открытые карточки по дням — из сводки сверки.
  function cardsChart(ws, t) {
    var card = document.getElementById('plan-cards'), st = CARD_STATS;
    var KS = [['closed', 'закрыто', 'var(--st-good)'], ['review', 'на ревью — ждёт вашего «да»', 'var(--st-warn)'], ['open', 'открыто', 'var(--st-none)']];
    var r = cardsOf('pick-cards', ws, t);
    card.hidden = !r.products.length && !st;
    if (card.hidden) return;
    // Одна шкала на продукты и разделы — полосы сравнимы между собой.
    var max = 1;
    r.products.forEach(function (p) { if (p.total > max) max = p.total; });
    legend('lg-plan-cards', KS.map(function (k) { return { t: k[1], c: k[2] }; }));
    document.getElementById('ch-plan-cards').innerHTML = productRows(r, function (x, sub) {
      var segs = KS.filter(function (k) { return x.c[k[0]]; }).map(function (k) {
        return '<span style="flex:' + x.c[k[0]] + ' 1 0;background:' + k[2] + '"' + tipAttr([x.name, k[1] + ': ' + x.c[k[0]] + ' из ' + x.total]) + '></span>';
      }).join('');
      return '<div class="hb ' + (sub ? 'hb-sub' : 'hb-prod') + '"><span class="hb-name" title="' + esc(x.name) + '">' + esc(x.name) + '</span>' +
        '<div class="hb-bar"><div style="display:flex;gap:2px;width:' + Math.max(4, x.total * 100 / max) + '%">' + segs + '</div></div>' +
        '<span class="hb-val">' + x.c.closed + ' из ' + x.total + '</span></div>';
    }) || '<p class="empty">К строкам плана карточки ещё не прикреплены.</p>';
    var trend = document.getElementById('plan-cards-trend'), h = st ? st.history.slice().sort(function (a, b) { return a.d < b.d ? -1 : 1; }) : [];
    trend.hidden = h.length < 2;
    if (trend.hidden) return;
    // Точки — дни сверок (подписи дат на оси), без выдуманных значений между ними.
    legend('lg-plan-cards-trend', [{ t: 'Ошибки открыты', c: 'var(--c2)', cls: 'ln' }, { t: 'Задачи открыты', c: 'var(--c1)', cls: 'ln' }]);
    lineChart(document.getElementById('ch-plan-cards-trend'), {
      label: 'Открытые карточки t-boards по дням сверок', days: h.map(function (x) { return dParse(x.d); }), todayIdx: -1,
      series: [{ name: 'Ошибки', color: 'var(--c2)', vals: h.map(function (x) { return x.bugs; }) }, { name: 'Задачи', color: 'var(--c1)', vals: h.map(function (x) { return x.tasks; }) }],
      extra: function (j) { return h[j].inPlan ? 'в плане: ' + h[j].inPlan : ''; },
    });
  }

  function lagChart(ws, t) {
    var g = lagGroups(ws, t), all = g.open.concat(g.closed), host = document.getElementById('ch-lag');
    if (!all.length) { host.innerHTML = '<p class="empty">' + (ws.length ? 'Все задачи с планом идут в срок (' + g.onTime + ').' : noRows('Нет задач с планом.')) + '</p>'; return { late: 0, days: 0, closedLate: 0 }; }
    // Одна шкала на оба списка — полосы сравнимы между собой.
    var max = 1, days = 0, closedLate = 0;
    all.forEach(function (r) { if (Math.abs(r.lag) > max) max = Math.abs(r.lag); });
    g.open.forEach(function (r) { days += r.lag; });
    g.closed.forEach(function (r) { if (r.lag > 0) closedLate++; });
    function row(r) { return lagRow(r, max); }
    // Перерисовка пересобирает график целиком — раскрытый владельцем список не должен схлопываться от каждой записи.
    var prev = host.querySelector('details.hb-closed'), wasOpen = !!(prev && prev.open);
    // Строки «Просрочено сейчас» — прямые дети #ch-lag: бот очереди берёт только их (#ch-lag > .hb).
    var o = '<h4 class="hb-h">Просрочено сейчас — ' + g.open.length + '</h4>' +
      (g.open.length ? g.open.map(row).join('') : '<p class="empty">Открытых задач позже плана нет.</p>');
    if (g.closed.length) {
      o += '<details class="hb-closed"' + (wasOpen ? ' open' : '') + '><summary>Закрыто со сдвигом срока — ' + g.closed.length +
        ': с опозданием ' + closedLate + ', досрочно ' + (g.closed.length - closedLate) + '</summary>' +
        '<div class="hbars">' + g.closed.map(row).join('') + '</div></details>';
    }
    host.innerHTML = o + '<p class="empty">В срок: ' + g.onTime + ' задач.</p>';
    return { late: g.open.length, days: days, closedLate: closedLate };
  }
  function lagRow(r, max) {
    var w = r.w, pct = Math.abs(r.lag) * 50 / max;
    var bar = r.lag > 0
      ? '<span style="left:50%;width:' + pct + '%;background:var(--late);border-radius:0 4px 4px 0"></span>'
      : '<span style="right:50%;width:' + pct + '%;background:var(--c1);border-radius:4px 0 0 4px"></span>';
    return '<div class="hb"' + tipAttr([w.title, 'план: ' + fmtD(planEndOf(w)) + ' · факт: ' + (w.end ? fmtD(dParse(w.end)) : 'не готово'), (r.lag > 0 ? 'позже на ' : 'раньше на ') + Math.abs(r.lag) + ' дн.', w.note]) + '>' +
      '<span class="hb-name">' + esc(w.title) + '</span><div class="dv">' + bar + '</div>' +
      '<span class="hb-val' + (r.lag > 0 ? ' is-late' : '') + '">' + (r.lag > 0 ? '+' : '−') + Math.abs(r.lag) + ' дн.</span></div>';
  }

  function rangeText(a, b) { var x = dParse(a), y = dParse(b); if (!x && !y) return '—'; if (!y || (x && +x === +y)) return fmtD(x || y); if (!x) return 'до ' + fmtD(y); return fmtD(x) + ' – ' + fmtD(y); }
  function reportTable(ws, t) {
    var head = '<thead><tr><th>Задача</th><th>Направление</th><th>Кто</th><th>Статус</th><th>План</th><th>Факт</th><th>Откл., дн.</th><th>Заметка</th></tr></thead>';
    var body = ws.map(function (w) {
      var tr = TRACK[w.track], lag = lagOf(w, t), st = w.status || 'planned';
      var fact = w.start || w.end ? (w.end ? rangeText(w.start || w.end, w.end) : 'с ' + fmtD(dParse(w.start))) : '—';
      var link = w.link ? ' <a href="' + esc(w.link) + '" target="_blank" rel="noopener">' + esc(w.linkText || 'ссылка') + '</a>' : '';
      // Кнопка, а не ссылка: бот берёт первую <a> ячейки как ссылку строки.
      var cards = w.cards && w.cards.length ? ' <button type="button" class="cards-btn" data-cards="' + esc(w.id) + '" aria-haspopup="dialog">' + esc(cardsLabel(w.cards)) + '</button>' : '';
      return '<tr><td>' + esc(w.title) + (w.milestone ? ' ◆' : '') + etaLateTag(w) + '</td><td><span class="trk"><i style="background:' + tr.c + '"></i>' + esc(tr.name) + '</span></td>' +
        '<td>' + (w.who === 'owner' ? 'вы' : 'агент') + '</td><td><span class="st st-' + esc(st) + '">' + esc(ST_LABEL[st] || st) + '</span></td>' +
        '<td class="when">' + rangeText(w.planStart, w.planEnd) + '</td><td class="when">' + fact + '</td>' +
        '<td class="num' + (lag > 0 ? ' is-late' : '') + '">' + (lag == null ? '—' : lag > 0 ? '+' + lag : lag < 0 ? '−' + (-lag) : '0') + '</td>' +
        '<td>' + esc(w.note || '') + link + cards + '</td></tr>';
    }).join('');
    document.getElementById('report').innerHTML = head + '<tbody>' + body + '</tbody>';
    // Число строк — в заголовке: отчёт свёрнут, а владельцу видно, что в нём есть.
    var rc = document.getElementById('report-count');
    var atRisk = ws.filter(function (w) { return etaLate(w) > 0; }).length;
    if (rc) rc.textContent = ws.length + ' ' + plural(ws.length, 'задача', 'задачи', 'задач') + (atRisk ? ' · не успевают: ' + atRisk : '');
  }

  var cardsDlg = document.getElementById('cards-dlg');
  function closeCards() { if (typeof cardsDlg.close === 'function') cardsDlg.close(); else cardsDlg.removeAttribute('open'); }
  function openCards(id) {
    var w = workList().filter(function (x) { return x.id === id; })[0];
    if (!w || !w.cards || !w.cards.length) return;
    document.getElementById('cards-dlg-title').textContent = w.title;
    document.getElementById('cards-dlg-sub').textContent = cardsLabel(w.cards) + (TRACK[w.track] ? ' · ' + TRACK[w.track].name : '');
    document.getElementById('cards-dlg-list').innerHTML = w.cards.map(cardRowHtml).join('');
    if (typeof cardsDlg.showModal === 'function') cardsDlg.showModal(); else cardsDlg.setAttribute('open', '');
  }
  document.getElementById('report').addEventListener('click', function (ev) {
    var b = ev.target.closest && ev.target.closest('.cards-btn');
    if (b) openCards(b.getAttribute('data-cards'));
  });
  document.getElementById('cards-dlg-close').addEventListener('click', closeCards);
  cardsDlg.addEventListener('click', function (ev) { if (ev.target === cardsDlg) closeCards(); });

  // «Отчёт по задачам» свёрнут по умолчанию; раскрытый помнится в этом браузере (без localStorage — просто свёрнут).
  var repCard = document.getElementById('report-card'), REP_OPEN_KEY = 'owner-queue-report-open';
  try { if (localStorage.getItem(REP_OPEN_KEY) === '1') repCard.open = true; } catch (e) { /* хранилище недоступно */ }
  repCard.addEventListener('toggle', function () {
    try { if (repCard.open) localStorage.setItem(REP_OPEN_KEY, '1'); else localStorage.removeItem(REP_OPEN_KEY); } catch (e) { /* хранилище недоступно */ }
  });

  function gantt(ws, t) {
    var host = document.getElementById('gantt'), dated = ws.filter(function (w) { return dParse(w.planStart) || dParse(w.planEnd) || dParse(w.start); });
    if (!dated.length) { host.innerHTML = '<p class="empty" style="padding:10px">' + noRows('Нет задач с датами.') + '</p>'; return; }
    var a = t, b = t;
    dated.forEach(function (w) { ['planStart', 'planEnd', 'start', 'end', 'basePlanEnd'].forEach(function (k) { var d = dParse(w[k]); if (d && d < a) a = d; if (d && d > b) b = d; }); });
    a = addD(a, -1); b = addD(b, 2);
    var ppd = 28, nd = diffD(b, a) + 1, width = nd * ppd;
    function L(d) { return diffD(d, a) * ppd; }
    var grid = '', heads = '';
    for (var i = 0; i < nd; i++) {
      var d = addD(a, i);
      if (d.getDay() === 1) { grid += '<span class="g-wk" style="left:' + L(d) + 'px"></span>'; heads += '<span class="g-date" style="left:' + L(d) + 'px">' + esc(fmtD(d)) + '</span>'; }
    }
    var now = '<span class="g-now" style="left:' + (L(t) + ppd / 2) + 'px"></span>';
    var o = '<div class="g-row g-head"><div class="g-label">Задача</div><div class="g-track" style="width:' + width + 'px">' + grid + heads + now + '</div></div>';
    TRACKS.forEach(function (tr) {
      // Строки без дат (бэклог, ждут решения) на шкалу не ложатся — они в отчёте ниже.
      var list = dated.filter(function (w) { return w.track === tr.id; });
      if (!list.length) return;
      o += '<div class="g-row g-grp"><div class="g-label"><span class="trk"><i style="background:' + tr.c + '"></i>' + esc(tr.name) + '</span></div><div class="g-track" style="width:' + width + 'px">' + grid + now + '</div></div>';
      list.forEach(function (w) {
        var ps = dParse(w.planStart) || planEndOf(w), pe = planEndOf(w) || ps, s = dParse(w.start), e = dParse(w.end), lag = lagOf(w, t), bars = '';
        if (ps && pe) bars += '<span class="g-plan" style="left:' + L(ps) + 'px;width:' + ((diffD(pe, ps) + 1) * ppd - 2) + 'px;border-color:' + tr.c + ';background:color-mix(in srgb, ' + tr.c + ' 14%, transparent)"></span>';
        var as = s || (e ? ps : null), ae = e || (s ? t : null);
        if (as && ae && ae >= as) bars += '<span class="g-act" style="left:' + L(as) + 'px;width:' + ((diffD(ae, as) + 1) * ppd - 2) + 'px;background:' + tr.c + '"></span>';
        if (lag > 0 && pe) bars += '<span class="g-lag" style="left:' + L(addD(pe, 1)) + 'px;width:' + (lag * ppd - 2) + 'px"></span>';
        if (w.milestone && (e || pe)) bars += '<span class="g-ms" style="left:' + (L(e || pe) + ppd / 2) + 'px;' + (w.status === 'done' ? 'background:' + tr.c + ';border-color:' + tr.c : 'border-color:' + tr.c) + '"></span>';
        var tipL = tipAttr([w.title, 'план: ' + rangeText(w.planStart, w.planEnd), 'факт: ' + (s || e ? rangeText(w.start || w.end, w.end) + (e ? '' : ' (идёт)') : 'не начато'), 'статус: ' + (ST_LABEL[w.status] || w.status || 'в плане') + (lag > 0 ? ' · отставание ' + lag + ' дн.' : '') + (etaLate(w) > 0 ? ' · не успевает на ' + etaLate(w) + ' дн.' : ''), w.note]);
        o += '<div class="g-row"' + tipL + '><div class="g-label">' + esc(w.title) + etaLateTag(w) + '</div><div class="g-track" style="width:' + width + 'px">' + grid + now + (bars || '<span class="g-date" style="left:4px">без даты</span>') + '</div></div>';
      });
    });
    var undated = ws.length - dated.length;
    if (undated) o += '<div class="g-row"><div class="g-label empty">Без дат: ' + undated + ' — в отчёте</div><div class="g-track" style="width:' + width + 'px"></div></div>';
    host.innerHTML = o;
  }

  function roadmap(ws, t) {
    var host = document.getElementById('roadmap'), a = t, b = t;
    ws.forEach(function (w) { ['planStart', 'planEnd', 'start', 'end'].forEach(function (k) { var d = dParse(w[k]); if (d && d < a) a = d; if (d && d > b) b = d; }); });
    // Окно ближайших недель (карточка HR vb1ea4jq): по умолчанию — целые недели вокруг сегодня, столько, сколько
    // помещается с недельными подписями (до 2 назад и до 10 всего); «Весь горизонт» — прежний вид месяцами.
    // Телефон — всегда весь горизонт, как было.
    var win = rmWindowOn();
    if (win) {
      var wk = rmWindowWeeks(Math.max(300, (host.clientWidth || 720) - 150)), m0 = addD(t, -((t.getDay() + 6) % 7));
      var wa = addD(m0, -7 * wk.back), wb = addD(m0, 7 * (wk.total - wk.back) - 1);
      if (a < wa) a = wa;
      if (b > wb) b = wb;
    }
    a = addD(a, -((a.getDay() + 6) % 7)); b = addD(b, 6 - ((b.getDay() + 6) % 7));
    var nd = diffD(b, a) + 1;
    var inWin = function (d) { return !!d && d >= a && d <= b; };
    function P(d, half) { return ((diffD(d, a) + (half ? 0.5 : 0)) * 100 / nd).toFixed(2) + '%'; }
    // Подпись вехи шириной 112 px у края полосы прижимается внутрь — как в placeRoadmapLabels
    function PL(d) { return 'clamp(56px, ' + P(d, true) + ', calc(100% - 56px))'; }
    // Ширина полосы — та же, что у .rm-lane (колонка названий — 150 px); перерисовка при смене ширины — ResizeObserver ниже
    var laneW = Math.max(300, (host.clientWidth || 720) - 150), dx = laneW / nd;
    var lines = '', heads = '';
    for (var d = a; d <= b; d = addD(d, 7)) lines += '<span class="rm-wk" style="left:' + P(d) + '"></span>';
    var byWeeks = roadmapLabelMode(dx * 7) === 'weeks';
    if (byWeeks) {
      for (var dw = a; dw <= b; dw = addD(dw, 7)) heads += '<span class="rm-wk" style="left:' + P(dw) + '">' + esc(fmtD(dw) + ' – ' + fmtD(addD(dw, 6))) + '</span>';
    } else {
      // Месяцы: первый неполный — подписью в начале, если до следующего месяца хватает места; дальше — с 1-го числа
      var mo = new Date(a.getFullYear(), a.getMonth() + (a.getDate() === 1 ? 0 : 1), 1), first = true;
      if (a.getDate() !== 1 && diffD(mo, a) * dx >= 64) { heads += '<span class="rm-mo" style="left:0">' + esc(roadmapMonthLabel(a, true)) + '</span>'; first = false; }
      for (; mo <= b; mo = new Date(mo.getFullYear(), mo.getMonth() + 1, 1)) {
        lines += '<span class="rm-mo" style="left:' + P(mo) + '"></span>';
        // подпись — если до конца шкалы ей хватает места (иначе последний месяц вылез бы за край и дал прокрутку)
        var ml = roadmapMonthLabel(mo, first);
        if ((diffD(b, mo) + 1) * dx >= 8 + 7 * ml.length) { heads += '<span class="rm-mo" style="left:' + P(mo) + '">' + esc(ml) + '</span>'; first = false; }
      }
    }
    var now = '<span class="rm-now" style="left:' + P(t, true) + '"' + tipAttr(['Сегодня', fmtD(t)]) + '></span>';
    // Заголовок столбца — по подписям шкалы: над месяцами «Неделя» вводила в заблуждение (карточка HR epz36yxj).
    var o = '<div class="rm-row rm-head"><div class="rm-name">' + (byWeeks ? 'Неделя' : 'Месяц') + '</div><div class="rm-lane">' + heads + '</div></div>';
    REP.tracksIn(TRACKS, ws).forEach(function (tr) {
      var list = ws.filter(function (w) { return w.track === tr.id; }), lo = null, hi = null;
      list.forEach(function (w) { ['planStart', 'start'].forEach(function (k) { var d = dParse(w[k]); if (d && (!lo || d < lo)) lo = d; }); ['planEnd', 'end'].forEach(function (k) { var d = dParse(w[k]); if (d && (!hi || d > hi)) hi = d; }); });
      var done = list.filter(function (w) { return w.status === 'done'; }).length;
      var lane = lines;
      if (lo && lo < a) lo = a;
      if (hi && hi > b) hi = b;
      if (lo && hi && lo <= hi) lane += '<span class="rm-span" style="left:' + P(lo) + ';width:' + ((diffD(hi, lo) + 1) * 100 / nd).toFixed(2) + '%;background:' + tr.c + '"></span>';
      var late = list.filter(function (w) { return w.status !== 'done' && lagOf(w, t) > 0; });
      var msAll = list.filter(function (w) { return w.milestone && (dParse(w.end) || planEndOf(w)); });
      var ms = msAll.filter(function (w) { return inWin(dParse(w.end) || planEndOf(w)); });
      // Просрочено до начала окна (линза фронтенда #347, решение продукта): в окне такой задачи не видно, а просрочка —
      // главный красный сигнал. Число — у названия полосы, названия, план и отставание — в подсказке. Просроченную веху
      // считаем здесь, а не во «вне окна»; веху с меткой в окне — только меткой (roadmapBefore в блоке oq-pure).
      var before = win ? roadmapBefore(late, ms, a) : [];
      var away = msAll.filter(function (w) { return !inWin(dParse(w.end) || planEndOf(w)) && before.indexOf(w) < 0; }).length;
      var marks = ms.map(function (w) {
        var at = dParse(w.end) || planEndOf(w), isLate = w.status !== 'done' && lagOf(w, t) > 0;
        return { w: w, at: at, isLate: isLate, x: (diffD(at, a) + 0.5) * dx, prio: isLate ? 0 : w.status === 'done' ? 2 : 1 };
      });
      var levels = placeRoadmapLabels(marks, laneW, 112, 8);
      // Вехи без подписи (не влезли рядом с соседями): их название — только в подсказке, а на снимке бота (/charts)
      // подсказок нет. Число — у названия полосы, названия и даты — в её подсказке (карточка HR u68lwzb1).
      var hidden = marks.filter(function (m, i) { return !levels[i]; });
      marks.forEach(function (m, i) {
        var w = m.w;
        lane += '<span class="rm-ms' + (w.status === 'done' ? ' done' : '') + (m.isLate ? ' late' : '') + '" style="left:' + P(m.at, true) + ';color:' + tr.c + '"' + tipAttr([w.title, (w.status === 'done' ? 'достигнута ' : 'план ') + fmtD(m.at), w.note]) + '></span>';
        if (levels[i]) lane += '<span class="rm-lbl ' + levels[i] + '" style="left:' + PL(m.at) + '"' + tipAttr([w.title, (w.status === 'done' ? 'достигнута ' : 'план ') + fmtD(m.at), w.note]) + '>' + esc(w.title.split(':')[0].slice(0, 34)) + '<small>' + esc(fmtD(m.at)) + '</small></span>';
      });
      if (win) late = late.filter(function (w) { return inWin(planEndOf(w)); });
      if (!msAll.length && late.length) {
        late.forEach(function (w, i) {
          var at = planEndOf(w);
          lane += '<span class="rm-ms late" style="left:' + P(at, true) + ';color:' + tr.c + '"' + tipAttr([w.title, 'план ' + fmtD(at) + ' · отставание ' + lagOf(w, t) + ' дн.', w.note]) + '></span>';
        });
        lane += '<span class="rm-lbl dn" style="left:' + PL(planEndOf(late[0])) + '">просрочено: ' + late.length + '<small>с ' + esc(fmtD(planEndOf(late[late.length - 1]))) + '</small></span>';
      }
      o += '<div class="rm-row"><div class="rm-name"><span class="trk"><i style="background:' + tr.c + '"></i></span><span>' + esc(tr.name) + '<br><small style="font-weight:400;color:var(--muted)">сделано ' + done + ' из ' + list.length + '</small>' +
        (hidden.length ? '<br><small class="rm-hidden"' + tipAttr(hidden.map(function (m) { return m.w.title + ' — ' + fmtD(m.at); })) + '>+' + hidden.length + ' ' + plural(hidden.length, 'веха', 'вехи', 'вех') + ' без подписи</small>' : '') +
        (before.length ? '<br><small class="rm-before is-late"' + tipAttr(before.map(function (w) { return w.title + ' — план ' + fmtD(planEndOf(w)) + ', отставание ' + lagOf(w, t) + ' дн.'; })) + '>' + before.length + ' просрочено до окна</small>' : '') +
        (away ? '<br><small class="rm-away">' + away + ' ' + plural(away, 'веха', 'вехи', 'вех') + ' вне окна</small>' : '') + '</span></div><div class="rm-lane">' + lane + now + '</div></div>';
    });
    host.innerHTML = ws.length ? o : '<p class="empty" style="padding:10px">' + noRows('Нет задач.') + '</p>';
  }

  function kpis(owner, ws, lag, pr) {
    var c = { done: 0, doing: 0, blocked: 0, planned: 0 };
    ws.forEach(function (w) { c[stateOf(w)]++; });
    var ms = ws.filter(function (w) { return w.milestone; }), msDone = ms.filter(function (w) { return w.status === 'done'; }).length;
    var tiles = [
      [owner.done + ' из ' + owner.total, 'ваша очередь: закрыто · ждут вас ' + (owner.total - owner.done)],
      [c.done + ' из ' + ws.length, 'задачи агентов: сделано · в работе ' + c.doing + ' · ждут ' + c.blocked + ' · в плане ' + c.planned],
      [String(lag.late), 'просрочено сейчас · в сумме +' + lag.days + ' дн. · ещё ' + lag.closedLate + ' закрыто с опозданием'],
      pr ? [nf(pr.median, 1) + ' ч', 'медиана ожидания мёржа · PR за 7 дней: ' + pr.merged7] : null,
      [msDone + ' из ' + ms.length, 'вех достигнуто'],
    ].filter(Boolean);
    var st = CARD_STATS, cp = cardsInPlan(ws);
    if (st) {
      var b = st.bugs, k = st.tasks;
      tiles.push([String(b.critical + b.high + b.medium + b.low + b.none), 'ошибок открыто на досках · critical ' + b.critical + ' · high ' + b.high + ' · medium ' + b.medium + ' · low ' + b.low]);
      tiles.push([String(k.P0 + k.P1 + k.P2 + k.P3 + k.none), 'задач открыто на досках · P0 ' + k.P0 + ' · P1 ' + k.P1 + ' · P2 ' + k.P2 + ' · P3 ' + k.P3]);
    }
    if (cp.dated + cp.undated + cp.owner) {
      tiles.push([cp.dated + ' из ' + (cp.dated + cp.undated + cp.owner), 'открытых карточек со сроком · без срока ' + cp.undated + ' · ждут вашего решения ' + cp.owner + (st ? ' · вне плана ' + st.notInPlan : '')]);
    }
    devTiles(DEV, window.__oqViewOf ? window.__oqViewOf() : '', productNames(), Date.now()).forEach(function (x) { tiles.push(x); });
    var ready = dashReady();
    document.getElementById('kpis').innerHTML = tiles.map(function (x) { return '<div class="kpi' + (x[2] ? ' kpi-stale' : '') + '"><b>' + esc(ready ? x[0] : '…') + '</b><span>' + esc(x[1]) + '</span></div>'; }).join('');
  }
  // OPS-129: лента сессий для плиток worktree и PR — при загрузке и раз в 4 мин (как отметка Нерва), с ETag: без
  // изменений — 304 без тела. Нет связи или нет доступа — прежние числа, плитки просто не появляются.
  var DEV = null, devTag = '';
  function loadDev() {
    if (document.hidden || typeof fetch !== 'function') return;
    var h = { Accept: 'application/json' };
    if (devTag) h['If-None-Match'] = devTag;
    // 304 и сбой тоже перерисовывают: данные те же, а возраст растёт — Mac молчит, плитка должна побледнеть.
    fetch('/api/oq/v1/sessions', { credentials: 'same-origin', cache: 'no-store', headers: h }).then(function (r) {
      if (r.status === 304 || !r.ok) return null;
      devTag = r.headers.get('ETag') || '';
      return r.json().then(function (v) { DEV = v && Array.isArray(v.products) ? v.products : null; });
    }).then(function () { if (DEV) scheduleDash(); }, function () { if (DEV) scheduleDash(); });
  }
  loadDev();
  setInterval(loadDev, 240000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) loadDev(); });

  // ── Ход работ: продукт ──────────────────────────────────────────────────────
  // Выбор продукта вверху (page-products.ts, когда продуктов два и больше) отбирает строки всех отчётов в подмене базы.
  // Здесь — подпись у каждой карточки, какой продукт она показывает, и при «Все продукты» — разбивка по продуктам.
  // Один продукт или нет справочника — ни подписей, ни разбивки (страница как раньше). PR — только репозиторий HR.
  var HR_ONLY = { 'card-pr': 1 };
  function productNames() {
    var sel = document.querySelector('#head-bar .oq-product-pick'), by = null;
    if (sel) Array.prototype.forEach.call(sel.options, function (o) { if (o.value) (by = by || {})[o.value] = o.textContent; });
    return by;
  }
  function itemProduct(it) { return window.__oqProductOf ? window.__oqProductOf(it.id) : window.__oqDefaultProduct; }
  function paintScope(ws) {
    var names = productNames(), view = window.__oqViewOf ? window.__oqViewOf() : '', hr = names && (names[window.__oqDefaultProduct] || 'HR Helper');
    document.querySelectorAll('#agents .card').forEach(function (card) {
      var chip = card.querySelector('.scope'), h = card.querySelector('h3');
      if (!names) { if (chip) chip.remove(); return; }
      if (!chip) { chip = document.createElement('span'); chip.className = 'scope'; h.parentNode.insertBefore(chip, h.nextSibling); }
      chip.textContent = HR_ONLY[card.id] ? 'Продукт: ' + hr + ' (PR — только его репозиторий)' : 'Продукт: ' + (view ? names[view] || view : 'все');
    });
    var split = document.getElementById('dash-split');
    split.hidden = !names || !!view;
    if (split.hidden) return;
    var docs = window.__oqDocs ? window.__oqDocs('work') : [], wp = {};
    // Продукт задачи — как в подмене базы: по доскам карточек (задачи tAIBE пишет токен HR), иначе столбец product.
    docs.forEach(function (d) { wp[d.id] = window.__oqProductOfDoc ? window.__oqProductOfDoc('work', d) : d.product; });
    var its = allItems(), all = REP.splitByProduct(its, itemProduct);
    var open = REP.splitByProduct(its.filter(function (it) { return !isDone(it, state[it.id] || {}); }), itemProduct);
    var work = REP.splitByProduct(ws, function (w) { return wp[w.id]; });
    var slugs = Object.keys(names).concat(Object.keys(all), Object.keys(work)).filter(function (s, i, a) { return a.indexOf(s) === i && (all[s] || work[s]); });
    split.textContent = 'По продуктам: ' + (slugs.length ? slugs.map(function (s) {
      return (names[s] || s) + ' — вам ' + (all[s] || 0) + ', ждут ' + (open[s] || 0) + '; задач агентов ' + (work[s] || 0);
    }).join(' · ') : 'пока пусто') + '. Один продукт — выбор вверху страницы.';
  }

  var dashQueued = false, chartsQueued = false, lastW = 0;
  function scheduleDash() {
    if (dashQueued) return;
    dashQueued = true;
    (window.requestAnimationFrame || function (f) { return setTimeout(f, 16); })(function () { dashQueued = false; renderDash(); });
  }
  // От ширины зависят только графики-svg (Гант — в днях, роадмап — в процентах, полосы и отчёт — в CSS), и смена
  // ширины перестраивает только их: с 1400 px колонка отчётов тянется за окном, а весь «Ход работ» — длинный кадр.
  function drawCharts(t, ws) {
    var r = { owner: { total: 0, done: 0 }, pr: { merged7: 0, median: 0 } };
    lastW = widthOf(document.getElementById('ch-owner'));
    try { r.owner = ownerChart(t); } catch (e) { document.getElementById('ch-owner').textContent = 'График не построился: ' + e.message; }
    try { planChart(ws, t); } catch (e) { document.getElementById('ch-plan').textContent = 'График не построился: ' + e.message; }
    try { versionsChart(ws, t); } catch (e) { var vh = document.getElementById('ch-versions'); if (vh) vh.textContent = 'График не построился: ' + e.message; }
    try { phasesChart(ws, t); } catch (e) { var ph = document.getElementById('ch-phases'); if (ph) ph.textContent = 'График не построился: ' + e.message; }
    try { taskQueueChart(); } catch (e) { var tq = document.getElementById('ch-tq'); if (tq) tq.textContent = 'Очередь не построилась: ' + e.message; }
    try { cardsChart(ws, t); } catch (e) { document.getElementById('ch-plan-cards').textContent = 'График не построился: ' + e.message; }
    REP.loadPrs();
    try { r.pr = prChart(); } catch (e) { document.getElementById('ch-pr').textContent = 'График не построился: ' + e.message; }
    return r;
  }
  function widthChanged() { return widthOf(document.getElementById('ch-owner')) !== lastW; }
  function renderDash() {
    var t = today0(), ws = workList(), c = drawCharts(t, ws), lag = { late: 0, days: 0, closedLate: 0 }, st = null;
    try { st = statusChart(ws, t); } catch (e) { document.getElementById('ch-status').textContent = 'График не построился: ' + e.message; }
    try { lag = lagChart(ws, t); } catch (e) { document.getElementById('ch-lag').textContent = 'График не построился: ' + e.message; }
    try { reportTable(ws, t); } catch (e) { document.getElementById('report').textContent = 'Таблица не построилась: ' + e.message; }
    try { gantt(ws, t); } catch (e) { document.getElementById('gantt').textContent = 'Диаграмма не построилась: ' + e.message; }
    try { roadmap(ws, t); } catch (e) { document.getElementById('roadmap').textContent = 'Роадмап не построился: ' + e.message; }
    try { kpis(c.owner, ws, lag, c.pr); } catch (e) { /* плитки необязательны */ }
    try { paintScope(ws); } catch (e) { /* подписи продукта необязательны */ }
    try { jumpDash(c, ws, lag, st); } catch (e) { /* числа в шапке необязательны */ }
    document.getElementById('dash-asof').textContent = dashStale() ? 'нет связи с базой'
      : dashReady() ? 'обновлено ' + FMT_HM.format(new Date()) : 'загружаю…';
  }
  // Переключатель окна роадмапа: подпись постоянная — «Весь горизонт», состояние — aria-pressed (линза фронтенда #347:
  // меняющаяся подпись вместе с aria-pressed читалась диктором наоборот). Перерисовывается только роадмап.
  var rmRangeBtn = document.getElementById('rm-range');
  function paintRmRange() { rmRangeBtn.setAttribute('aria-pressed', String(RM_RANGE === 'all')); }
  if (rmRangeBtn) {
    paintRmRange();
    rmRangeBtn.addEventListener('click', function () {
      RM_RANGE = RM_RANGE === 'all' ? 'window' : 'all';
      try { localStorage.setItem(RM_RANGE_KEY, RM_RANGE); } catch (e) { /* приватное окно — до перезагрузки */ }
      paintRmRange();
      try { roadmap(workList(), today0()); } catch (e) { document.getElementById('roadmap').textContent = 'Роадмап не построился: ' + e.message; }
    });
  }
  if (window.ResizeObserver) {
    new ResizeObserver(function () {
      if (dashQueued || chartsQueued || !widthChanged()) return; // полная перерисовка в очереди и так возьмёт новую ширину
      chartsQueued = true;
      (window.requestAnimationFrame || function (f) { return setTimeout(f, 16); })(function () {
        chartsQueued = false;
        if (!dashQueued && widthChanged()) {
          var t0 = today0(), ws0 = workList();
          drawCharts(t0, ws0);
          try { roadmap(ws0, t0); } catch (e) { document.getElementById('roadmap').textContent = 'Роадмап не построился: ' + e.message; }
        }
      });
    }).observe(document.getElementById('ch-owner'));
  }

  // ── Раскладка: колонка отчётов ──────────────────────────────────────────────
  // Колонки задаёт CSS (@container page). Вверху страницы заголовок сдвигает колонку вниз и её низ уходит под край окна:
  // нижний отступ колонки дорастает на эту высоту (--rep-hidden), иначе конец отчёта недостижим. Tab останавливается на
  // колонке, только когда она прокручивается сама.
  var repCol = document.getElementById('reports-col'), colsEl = repCol.parentElement, colsQueued = false;
  function syncCols() {
    colsQueued = false;
    if (getComputedStyle(repCol).overflowY === 'auto') {
      var hidden = colsEl.getBoundingClientRect().top + (window.scrollY || window.pageYOffset || 0) + repCol.offsetHeight - window.innerHeight;
      repCol.style.setProperty('--rep-hidden', Math.max(0, Math.round(hidden)) + 'px');
      repCol.setAttribute('tabindex', '0');
    } else {
      repCol.style.removeProperty('--rep-hidden');
      repCol.removeAttribute('tabindex');
    }
  }
  function queueCols() {
    if (colsQueued) return;
    colsQueued = true;
    (window.requestAnimationFrame || function (f) { return setTimeout(f, 16); })(syncCols);
  }
  window.addEventListener('resize', queueCols);
  // Высота заголовка меняется с шириной, шрифтами и стилем бота на время скриншотов.
  if (window.ResizeObserver) new ResizeObserver(queueCols).observe(document.querySelector('.page-head'));
  syncCols();

