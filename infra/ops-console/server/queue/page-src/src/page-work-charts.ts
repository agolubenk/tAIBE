// @ts-nocheck — перенесённый DOM-код страницы: типы на модели (types.d.ts) и чистых модулях; строгий разбор по частям.
  // ── Ход работ: даты (dParse, diffD, planEndOf, lagOf, stateOf — в блоке oq-pure) ─
  function dayOf(iso) { var t = new Date(iso); return isNaN(t) ? null : new Date(t.getFullYear(), t.getMonth(), t.getDate()); }
  function today0() { var n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); }
  function addD(d, k) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + k); }
  var FMT_DAY = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
  var FMT_DT = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  var FMT_NUM = {};
  // Неверная дата — прочерк: format() бросает исключение там, где toLocale*String писал «Invalid Date».
  function fmtD(d) { return d && !isNaN(d) ? FMT_DAY.format(d).replace('.', '') : '—'; }
  function fmtDT(t: any) { return t && !isNaN(t) ? FMT_DT.format(t).replace('.', '') : '—'; }
  function nf(v, dec) { var k = dec || 0; return (FMT_NUM[k] || (FMT_NUM[k] = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: k }))).format(Number(v)); }
  var ST_COLOR = { done: 'var(--st-good)', doing: 'var(--st-warn)', blocked: 'var(--st-crit)', planned: 'var(--st-none)' };
  var ST_NAME = { done: 'сделано', doing: 'в работе', blocked: 'ждёт', planned: 'в плане' };

  // ── Ход работ: подсказка ────────────────────────────────────────────────────
  var tip = document.createElement('div');
  tip.className = 'tip'; tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);
  function showTip(html, x, y) {
    tip.innerHTML = html; tip.style.display = 'block';
    var r = tip.getBoundingClientRect(), left = x + 14, top = y + 14;
    if (left + r.width > window.innerWidth - 8) left = x - r.width - 14;
    if (top + r.height > window.innerHeight - 8) top = y - r.height - 14;
    tip.style.left = Math.max(8, left) + 'px'; tip.style.top = Math.max(8, top) + 'px';
  }
  function hideTip() { tip.style.display = 'none'; }
  document.addEventListener('pointermove', function (ev) {
    var el = ev.target.closest && ev.target.closest('[data-tip]');
    if (el) { showTip(tipHtml(el.getAttribute('data-tip')), ev.clientX, ev.clientY); return; }
    if (!(ev.target.closest && ev.target.closest('.chart svg'))) hideTip();
  });
  // Прокрутка страницы и любой области внутри (колонка отчётов, Гант, роадмап) — подсказка иначе висит над чужим местом.
  document.addEventListener('scroll', hideTip, { passive: true, capture: true });
  function tipAttr(lines) { return ' data-tip="' + esc(lines.filter(Boolean).join('\n')) + '"'; }

  // ── Ход работ: графики ──────────────────────────────────────────────────────
  function niceMax(v) {
    if (v <= 4) return 4;
    var p = Math.pow(10, Math.floor(Math.log10(v))), m = v / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
  }
  function legend(id, list) {
    document.getElementById(id).innerHTML = list.map(function (x) {
      return '<span>' + (x.c ? '<i class="' + (x.cls || '') + '" style="background-color:' + x.c + '"></i>' : '') + esc(x.t) + '</span>';
    }).join('');
  }
  function widthOf(host) { return Math.max(300, Math.floor(host.clientWidth || 720)); }

  // cfg.right — вторая шкала справа ({ title, series }): свои значения, своя ось, те же дни и подсказка.
  // s.end — своя подпись у конца линии вместо «имя: число»; '' — без подписи.
  function lineChart(host, cfg) {
    var R = cfg.right, W = widthOf(host), H = 230, m = { l: 34, r: R ? 40 : 112, t: R ? 24 : 14, b: 28 };
    var n = cfg.days.length, iw = W - m.l - m.r, ih = H - m.t - m.b, vmax = 1, rmax = 1;
    cfg.series.forEach(function (s) { s.vals.forEach(function (v) { if (v != null && v > vmax) vmax = v; }); });
    if (R) R.series.forEach(function (s) { s.vals.forEach(function (v) { if (v != null && v > rmax) rmax = v; }); });
    var ymax = niceMax(vmax);
    rmax = niceMax(rmax);
    function X(i) { return m.l + (n > 1 ? i * iw / (n - 1) : iw / 2); }
    function Y(v) { return m.t + ih - v * ih / ymax; }
    function YR(v) { return m.t + ih - v * ih / rmax; }
    var o = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(cfg.label) + '">';
    for (var k = 0; k <= 4; k++) {
      var y = Y(ymax * k / 4);
      o += '<line class="gl" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '"/>' +
        '<text class="ax" x="' + (m.l - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + nf(ymax * k / 4) + '</text>' +
        (R ? '<text class="ax" x="' + (W - m.r + 6) + '" y="' + (y + 4) + '">' + nf(rmax * k / 4, 1) + '</text>' : '');
    }
    if (R) o += '<text class="ax" x="' + (m.l - 6) + '" y="' + (m.t - 10) + '" text-anchor="end">' + esc(cfg.title || '') + '</text>' +
      '<text class="ax" x="' + (W - 2) + '" y="' + (m.t - 10) + '" text-anchor="end">' + esc(R.title) + '</text>';
    var step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 60))));
    for (var i = 0; i < n; i += step) o += '<text class="ax" x="' + X(i) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(fmtD(cfg.days[i])) + '</text>';
    if (cfg.todayIdx >= 0 && cfg.todayIdx < n) {
      o += '<line x1="' + X(cfg.todayIdx) + '" x2="' + X(cfg.todayIdx) + '" y1="' + m.t + '" y2="' + (m.t + ih) + '" stroke="var(--late)" stroke-width="1.5" stroke-dasharray="3 3"/>' +
        '<text class="ax" x="' + (X(cfg.todayIdx) + 4) + '" y="' + (m.t + 10) + '">сегодня</text>';
    }
    var ends = [];
    function draw(s, Yf, dec) {
      var d = '', pen = false, last = -1;
      s.vals.forEach(function (v, j) {
        if (v == null) { pen = false; return; }
        d += (pen ? 'L' : 'M') + X(j).toFixed(1) + ' ' + Yf(v).toFixed(1); pen = true; last = j;
      });
      o += '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"' + (s.dash ? ' stroke-dasharray="6 4"' : '') + '/>';
      if (last >= 0) {
        o += '<circle cx="' + X(last) + '" cy="' + Yf(s.vals[last]) + '" r="4" fill="' + s.color + '" stroke="var(--surface)" stroke-width="2"/>';
        if (s.end !== '') ends.push({ x: X(last), y: Yf(s.vals[last]) + 4, t: s.end || s.name + ': ' + nf(s.vals[last], dec) });
      }
    }
    cfg.series.forEach(function (s) { draw(s, Y, 0); });
    if (R) R.series.forEach(function (s) { draw(s, YR, 1); });
    ends.sort(function (a, b) { return a.y - b.y; });
    for (var e = 1; e < ends.length; e++) if (ends[e].y - ends[e - 1].y < 15) ends[e].y = ends[e - 1].y + 15;
    // Ниже оси подписи не уходят (там даты): нижняя прижимается к оси, остальные — вверх с тем же шагом.
    for (var u = ends.length - 1; u >= 0; u--) {
      var lim = u === ends.length - 1 ? m.t + ih + 2 : ends[u + 1].y - 15;
      if (ends[u].y > lim) ends[u].y = lim;
    }
    // Подпись у конца линии; у правого края, где ей не хватает места, — слева от точки.
    ends.forEach(function (x) {
      var left = x.x + 8 + x.t.length * 6.6 > W;
      o += '<text class="lbl" x="' + (left ? x.x - 8 : x.x + 8) + '" y="' + x.y + '"' + (left ? ' text-anchor="end"' : '') + '>' + esc(x.t) + '</text>';
    });
    o += '<line class="xh" x1="0" x2="0" y1="' + m.t + '" y2="' + (m.t + ih) + '" stroke="var(--muted)" stroke-width="1" visibility="hidden"/>' +
      '<rect class="hit" x="' + m.l + '" y="' + m.t + '" width="' + iw + '" height="' + ih + '" fill="transparent"/></svg>';
    host.innerHTML = o;
    var svg = host.querySelector('svg'), xh = svg.querySelector('.xh'), hit = svg.querySelector('.hit');
    hit.addEventListener('pointermove', function (ev) {
      var r = svg.getBoundingClientRect();
      var j = n > 1 ? Math.round((ev.clientX - r.left - m.l) * (n - 1) / iw) : 0;
      j = Math.max(0, Math.min(n - 1, j));
      xh.setAttribute('x1', X(j)); xh.setAttribute('x2', X(j)); xh.setAttribute('visibility', 'visible');
      var lines = [fmtD(cfg.days[j])];
      cfg.series.forEach(function (s) { if (s.vals[j] != null) lines.push(s.name + ': ' + nf(s.vals[j])); });
      if (R) R.series.forEach(function (s) { if (s.vals[j] != null) lines.push(s.name + ': ' + nf(s.vals[j], 1)); });
      if (cfg.extra) lines.push(cfg.extra(j));
      showTip(tipHtml(lines.filter(Boolean).join('\n')), ev.clientX, ev.clientY);
    });
    hit.addEventListener('pointerleave', function () { xh.setAttribute('visibility', 'hidden'); hideTip(); });
  }

  // Правая ось: пунктов за день и скользящая медиана за OWNER_MED_DAYS дней — с прогнозом на OWNER_AHEAD дней вперёд.
  var OWNER_MED_DAYS = 14, OWNER_AHEAD = 30;
  function ownerChart(t) {
    var items = allItems(), start = REP.earliestDay(items.map(function (it) { return it.added; }), t);
    var days = [];
    for (var d = start; d <= t; d = addD(d, 1)) days.push(d);
    var past = days.length, added = days.map(function () { return 0; }), done = days.map(function () { return 0; });
    items.forEach(function (it) {
      var ai = Math.max(0, diffD(dParse(it.added) || start, start));
      for (var i = ai; i < past; i++) added[i]++;
      var e = state[it.id] || {};
      if (!isDone(it, e)) return;
      var di = Math.max(ai, Math.min(past - 1, diffD((e.at && dayOf(e.at)) || t, start)));
      for (var j = di; j < past; j++) done[j]++;
    });
    var res = { total: added[past - 1] || 0, done: done[past - 1] || 0 };
    var perDay = REP.dailyCounts(items.map(function (it) { return it.added; }), start, past);
    // Меньше FORECAST_MIN пунктов с датой — медиана и прогноз не рисуются: по паре точек это шум, а не прогноз.
    var dated = REP.datedCount(items.map(function (it) { return it.added; })), med = dated >= REP.FORECAST_MIN ? REP.medianForecast(perDay, OWNER_MED_DAYS, OWNER_AHEAD) : null;
    if (med) for (var k = 1; k <= OWNER_AHEAD; k++) { days.push(addD(t, k)); added.push(null); done.push(null); perDay.push(null); }
    legend('lg-owner', [{ t: 'Поставлено вам', c: 'var(--c1)', cls: 'ln' }, { t: 'Закрыто вами', c: 'var(--c3)', cls: 'ln' },
      { t: 'Поставлено за день (правая ось)', c: 'var(--c5)', cls: 'ln' },
      med ? { t: 'Медиана за ' + OWNER_MED_DAYS + ' дн. и прогноз на ' + OWNER_AHEAD + ' дн. (правая ось)', c: 'var(--c5)', cls: 'ln dash' }
        : { t: 'Медиана и прогноз: мало данных — дата есть у ' + dated + ' ' + plural(dated, 'пункта', 'пунктов', 'пунктов') + ', нужно хотя бы ' + REP.FORECAST_MIN }]);
    lineChart(document.getElementById('ch-owner'), {
      label: 'Очередь задач по дням: поставлено и закрыто нарастающим итогом; справа — пунктов за день и медиана с прогнозом на месяц',
      days: days, todayIdx: past - 1, title: 'всего',
      series: [{ name: 'Поставлено', color: 'var(--c1)', vals: added }, { name: 'Закрыто', color: 'var(--c3)', vals: done }],
      right: { title: 'в день', series: [{ name: 'За день', color: 'var(--c5)', vals: perDay }].concat(med ? [{ name: 'Медиана', color: 'var(--c5)', vals: med, dash: true }] : []) },
      extra: function (j) {
        if (j >= past) return 'прогноз: медиана последних ' + OWNER_MED_DAYS + ' дн.';
        var w = added[j] - done[j]; return w ? 'ждали вас: ' + w : 'очередь пуста';
      },
    });
    return res;
  }

  // Темп — среднее готовых за день за PLAN_WIN дней (закрытия редкие и пачками: медиана — ноль), прогноз темпа — на
  // PLAN_AHEAD дней. Пересчитанный план — оставшиеся задачи среза при этом темпе; срок дальше PLAN_MAX дней не считается.
  var PLAN_WIN = 14, PLAN_AHEAD = 30, PLAN_MAX = 180;
  function baseTrackName(id) { var tr = BASE_TRACK[id]; return tr ? tr.name : id; }
  function planChart(ws, t) {
    var host = document.getElementById('ch-plan'), note = document.getElementById('plan-forecast');
    var part = window.__oqLanes ? window.__oqLanes.sliceRows(ws, baseTrackName) : { rows: ws, name: '' };
    var wp = part.rows.filter(function (w) { return planEndOf(w); });
    note.hidden = true;
    if (!wp.length) {
      legend('lg-plan', []);
      host.innerHTML = '<p class="empty">' + esc(noRows(part.name ? 'В срезе «' + part.name + '» нет задач с планом.' : 'Нет задач с планом.')) + '</p>';
      return;
    }
    var start = t, planFin = null;
    wp.forEach(function (w) {
      var pe = planEndOf(w);
      [dParse(w.planStart), pe, dParse(w.start), dParse(w.end)].forEach(function (d) { if (d && d < start) start = d; });
      if (!planFin || pe > planFin) planFin = pe;
    });
    // Даты строк разбираются один раз, а не на каждый день шкалы: график перестраивается и при каждой смене ширины.
    var past = diffD(t, start) + 1, pes = wp.map(planEndOf), ens = wp.map(function (w) { return dParse(w.end); });
    var endIso = wp.map(function (w) { return w.end; }), dated = REP.datedCount(endIso), enough = dated >= REP.FORECAST_MIN;
    var perDay = REP.dailyCounts(endIso, start, past), total = wp.length;
    var done = ens.filter(function (e) { return e && e <= t; }).length, left = total - done;
    var rate = enough ? REP.meanForecast(perDay, PLAN_WIN, 0)[past - 1] : 0;
    var rp = enough ? REP.replan(done, total, rate, PLAN_MAX) : null, finish = rp && rp.days != null ? addD(t, rp.days) : null;
    var end = planFin > t ? planFin : t;
    if (enough && addD(t, PLAN_AHEAD) > end) end = addD(t, PLAN_AHEAD);
    if (finish && finish > end) end = finish;
    var days = [];
    for (var d = start; d <= end; d = addD(d, 1)) days.push(d);
    var n = days.length;
    var plan = days.map(function (dd) { return pes.filter(function (pe) { return pe <= dd; }).length; });
    var planDay = days.map(function (dd) { return pes.filter(function (pe) { return +pe === +dd; }).length; });
    var fact = days.map(function (dd) { return dd > t ? null : ens.filter(function (e) { return e && e <= dd; }).length; });
    var re = days.map(function (_, j) { var k = j - past + 1; return rp && k >= 0 && k < rp.vals.length ? rp.vals[k] : null; });
    var pd = perDay.concat(days.slice(past).map(function () { return null; }));
    var avg = enough ? REP.meanForecast(perDay, PLAN_WIN, Math.min(PLAN_AHEAD, n - past)) : null;
    while (avg && avg.length < n) avg.push(null);
    var series = [{ name: 'План', color: 'var(--c2)', vals: plan, dash: true }, { name: 'Факт', color: 'var(--c3)', vals: fact }];
    if (rp && rp.vals.length > 1) series.push({ name: 'Пересчитанный план', color: 'var(--c3)', vals: re, dash: true, end: finish ? 'всё к ' + fmtD(finish) : 'дольше ' + PLAN_MAX + ' дн.' });
    var right = [{ name: 'Готово за день', color: 'var(--c5)', vals: pd, end: '' }];
    if (avg) right.push({ name: 'Темп', color: 'var(--c5)', vals: avg, dash: true });
    legend('lg-plan', [{ t: 'По плану', c: 'var(--c2)', cls: 'ln dash' }, { t: 'Готово на деле', c: 'var(--c3)', cls: 'ln' }]
      .concat(series.length > 2 ? [{ t: 'Пересчитанный план — по темпу', c: 'var(--c3)', cls: 'ln dash' }] : [])
      .concat([{ t: 'Готово за день (правая ось)', c: 'var(--c5)', cls: 'ln' }])
      .concat(avg ? [{ t: 'Темп: среднее за ' + PLAN_WIN + ' дн. и прогноз на ' + PLAN_AHEAD + ' дн. (правая ось)', c: 'var(--c5)', cls: 'ln dash' }] : []));
    var shift = finish ? diffD(finish, planFin) : 0, gap = plan[past - 1] - fact[past - 1];
    note.textContent = (part.name ? 'Срез «' + part.name + '». ' : '') + (gap > 0 ? 'Сегодня отстаём от плана на ' + gap + ' ' + plural(gap, 'задачу', 'задачи', 'задач') + '. ' : '') + (!enough
      ? 'Прогноз и пересчитанный план не строятся: мало данных — дата готовности есть у ' + dated + ' ' + plural(dated, 'задачи', 'задач', 'задач') + ', нужно хотя бы ' + REP.FORECAST_MIN + '.'
      : !left ? 'Все ' + total + ' ' + plural(total, 'задача', 'задачи', 'задач') + ' с планом готовы.'
      : !(rate > 0) ? 'За последние ' + PLAN_WIN + ' дн. задачи не закрывались — срок по темпу не считается; осталось ' + left + ' из ' + total + '.'
      : 'Пересчитанный план: осталось ' + left + ' из ' + total + ', темп — ' + nf(rate, 1) + ' в день (среднее за ' + PLAN_WIN + ' дн.) → ' +
        (finish ? 'всё к ' + fmtD(finish) + ' (через ' + rp.days + ' дн.)' : 'дольше ' + PLAN_MAX + ' дн.') + '; по плану — к ' + fmtD(planFin) +
        (finish ? (shift > 0 ? ', позже плана на ' + shift + ' дн.' : ', в срок') : '') + '.');
    note.hidden = false;
    lineChart(host, {
      label: 'Задачи агентов: план и факт нарастающим итогом, пересчитанный план; справа — готово за день и средний темп с прогнозом',
      days: days, todayIdx: past - 1, title: 'всего',
      series: series,
      right: { title: 'в день', series: right },
      extra: function (j) {
        var p = planDay[j] ? 'по плану за день: ' + planDay[j] : '';
        if (fact[j] == null) return p;
        var g = plan[j] - fact[j];
        return [p, g > 0 ? 'отстаём на ' + g + ' задач' : 'в графике'].filter(Boolean).join('\n');
      },
    });
  }

  function prChart() {
    var host = document.getElementById('ch-pr'), now = new Date(), src = REP.prs();
    // Репозиторий консоли — HR: у другого продукта своего источника PR нет, карточка спрятана.
    var card = document.getElementById('card-pr');
    card.hidden = otherProduct() || !!(src && src.none);
    if (card.hidden) return null;
    var pr = REP.prPoints(src && Array.isArray(src.prs) ? src.prs : [], now), pts = pr.pts;
    if (!pts.length) {
      document.getElementById('lg-pr').innerHTML = '';
      host.innerHTML = '<p class="empty">' + esc(!src ? 'Загружаю PR из GitHub…' : src.error ? 'Нет данных GitHub: ' + src.error : 'За 7 дней PR не было.') + '</p>';
      return pr;
    }
    // Шкала — до 36 ч (просьба владельца 10.11): PR дольше (например, ci #456 на неделю) не сжимает остальные точки в пол,
    // а стоит треугольником на верхней линии с подписью «#N · X ч»; подсказка — с настоящим числом.
    var sc = REP.prCap(pts, niceMax), ymax = sc.ymax;
    var W = widthOf(host), H = 230, m = { l: 34, r: 16, t: sc.over ? 36 : 14, b: 28 }, iw = W - m.l - m.r, ih = H - m.t - m.b;
    var d0 = dayOf(pts[0].c.toISOString()), t0 = +d0, t1 = +addD(today0(), 1);
    pts.forEach(function (p) { if (+p.c < t0) t0 = +dayOf(p.c.toISOString()); });
    function X(t) { return m.l + (t - t0) * iw / (t1 - t0); }
    function Y(h) { return m.t + ih - Math.min(h, ymax) * ih / ymax; }
    var o = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Время от открытия PR до мёржа, часы; шкала до ' + sc.cap + ' ч, дольше — на верхней линии">';
    for (var k = 0; k <= 4; k++) {
      var y = Y(ymax * k / 4);
      o += '<line class="gl" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '"/><text class="ax" x="' + (m.l - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + nf(ymax * k / 4) + '</text>';
    }
    o += '<text class="ax" x="2" y="' + (sc.over ? 10 : m.t - 3) + '">часы</text>';
    if (sc.over) o += '<line x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + m.t + '" y2="' + m.t + '" stroke="var(--late)" stroke-width="1.5"/>';
    var nd = Math.round((t1 - t0) / DAYMS), stepD = Math.max(1, Math.ceil(nd / Math.max(2, Math.floor(iw / 60))));
    for (var i = 0; i <= nd; i += stepD) { var dd = addD(new Date(t0), i); o += '<text class="ax" x="' + X(+dd) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(fmtD(dd)) + '</text>'; }
    if (ymax >= 24) o += '<line x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + Y(24) + '" y2="' + Y(24) + '" stroke="var(--late)" stroke-dasharray="4 4"/><text class="ax" x="' + (W - m.r) + '" y="' + (Y(24) - 4) + '" text-anchor="end">сутки</text>';
    // Подписи выбросов — в два ряда над верхней линией; не влезла — без подписи, число остаётся в подсказке.
    var rows = [[], []];
    pts.slice().sort(function (a, b) { return a.c - b.c; }).forEach(function (p) {
      p.x = X(+p.c); p.y = Y(p.h);
      var col = p.ours ? 'var(--c2)' : 'var(--c1)', fill = p.open ? 'var(--surface)' : col, stroke = p.open ? col : 'var(--surface)';
      if (p.h <= ymax) {
        o += '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="5" fill="' + fill + '" stroke="' + stroke + '" stroke-width="2"/>';
        return;
      }
      o += '<path d="M' + p.x.toFixed(1) + ' ' + (p.y - 6).toFixed(1) + 'l6 10h-12z" fill="' + fill + '" stroke="' + (p.open ? col : 'var(--surface)') + '" stroke-width="2" stroke-linejoin="round"/>';
      var t = '#' + p.n + ' · ' + nf(p.h, 0) + ' ч', w = t.length * 6.2, cx = Math.min(Math.max(p.x, m.l + w / 2), W - m.r - w / 2);
      [0, 1].some(function (r) {
        if (!rows[r].every(function (x) { return Math.abs(x - cx) >= w + 6; })) return false;
        rows[r].push(cx);
        o += '<text class="lbl" x="' + cx.toFixed(1) + '" y="' + (m.t - 9 - r * 13) + '" text-anchor="middle">' + esc(t) + '</text>';
        return true;
      });
    });
    o += '<rect class="hit" x="' + m.l + '" y="' + m.t + '" width="' + iw + '" height="' + ih + '" fill="transparent"/></svg>';
    host.innerHTML = o;
    var svg = host.querySelector('svg'), hit = svg.querySelector('.hit');
    hit.addEventListener('pointermove', function (ev) {
      var r = svg.getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top, best = null, bd = 18 * 18;
      pts.forEach(function (p) { var dx = p.x - px, dy = p.y - py, dist = dx * dx + dy * dy; if (dist < bd) { bd = dist; best = p; } });
      if (!best) { hideTip(); return; }
      showTip(tipHtml(['#' + best.n + ' — ' + best.t, 'открыт ' + fmtDT(best.c), (best.open ? 'ещё открыт, ждёт ' : 'ждал мёржа ') + nf(best.h, 1) + ' ч', best.ours ? 'из этой очереди' : 'другая сессия'].join('\n')), ev.clientX, ev.clientY);
    });
    hit.addEventListener('pointerleave', hideTip);
    legend('lg-pr', [{ t: 'PR из этой очереди', c: 'var(--c2)', cls: 'dot' }, { t: 'PR других сессий', c: 'var(--c1)', cls: 'dot' }]
      .concat(sc.over ? [{ t: '▲ дольше ' + sc.cap + ' ч — на верхней линии, в подписи — сколько на деле: ' + sc.over, c: 'var(--late)', cls: 'ln' }] : []));
    return pr;
  }

  // «Готовность по разделам» (просьба владельца 11.11): карточки t-boards задач агентов по продуктам, внутри — по разрезу
  // #pick-status (page-lanes.ts cardsBy). Факт — закрыто и на ревью, план — карточки задач со сроком не позже сегодня.
  var GROUP_CAP = 12;
  function ymdOf(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function cardsOf(id, ws, t) {
    return window.__oqLanes ? window.__oqLanes.cards(id, ws, ymdOf(t), baseTrackName) : { how: 'product', products: [] };
  }
  // Разделов продукта больше GROUP_CAP — последние сводятся в «Остальные (N)».
  function capGroups(gs) {
    if (gs.length <= GROUP_CAP) return gs;
    var rest = { name: 'Остальные (' + (gs.length - GROUP_CAP + 1) + ')', c: { closed: 0, review: 0, open: 0 }, total: 0, due: 0 };
    gs.slice(GROUP_CAP - 1).forEach(function (g) {
      rest.total += g.total; rest.due += g.due;
      ['closed', 'review', 'open'].forEach(function (k) { rest.c[k] += g.c[k]; });
    });
    return gs.slice(0, GROUP_CAP - 1).concat([rest]);
  }
  // Строки «продукт → разделы»: row(x, sub) — html одной строки; при разрезе «только продукты» — без разделов.
  function productRows(r, row) {
    return r.products.map(function (p) {
      return row(p, false) + (r.how === 'product' ? [] : capGroups(p.groups)).map(function (g) { return row(g, true); }).join('');
    }).join('');
  }
  function statusChart(ws, t) {
    var host = document.getElementById('ch-status'), r = cardsOf('pick-status', ws, t), sum = { closed: 0, total: 0, due: 0 };
    r.products.forEach(function (p) { sum.closed += p.c.closed; sum.total += p.total; sum.due += p.due; });
    legend('lg-status', [{ t: 'закрыто', c: 'var(--st-good)' }, { t: 'на ревью — ждёт вашего «да»', c: 'var(--st-warn)' }, { t: 'открыто', c: 'var(--st-none)' },
      { t: 'по плану закрыто к сегодня', c: 'var(--ink)', cls: 'tick' }]);
    if (!sum.total) { host.innerHTML = '<p class="empty">' + esc(noRows('К задачам агентов карточки t-boards ещё не прикреплены.')) + '</p>'; return sum; }
    var bare = ws.filter(function (w) { return !(w.cards || []).some(function (c) { return c.ws && !c.archived; }); }).length;
    host.innerHTML = productRows(r, function (x, sub) {
      var c = x.c, late = c.closed < x.due;
      function pct(v) { return (v * 100 / x.total).toFixed(1) + '%'; }
      return '<div class="hb ' + (sub ? 'hb-sub' : 'hb-prod') + '"' + tipAttr([x.name, 'закрыто: ' + c.closed + ' из ' + x.total, c.review ? 'на ревью: ' + c.review : '',
        'открыто: ' + c.open, 'по плану к сегодня: ' + x.due + (late ? ' — отстаём на ' + (x.due - c.closed) : '')]) + '>' +
        '<span class="hb-name" title="' + esc(x.name) + '">' + esc(x.name) + '</span>' +
        '<div class="hb-bar rd">' + (c.closed ? '<span style="width:' + pct(c.closed) + ';background:var(--st-good)"></span>' : '') +
        (c.review ? '<span style="width:' + pct(c.review) + ';background:var(--st-warn)"></span>' : '') +
        (x.due ? '<i class="rd-plan" style="left:' + pct(x.due) + '"></i>' : '') + '</div>' +
        '<span class="hb-val' + (late ? ' is-late' : '') + '">' + c.closed + ' из ' + x.total + ' · план ' + x.due + '</span></div>';
    }) + (bare ? '<p class="empty">Без карточек t-boards: ' + bare + ' ' + plural(bare, 'задача', 'задачи', 'задач') + ' — в готовность не входят.</p>' : '');
    return sum;
  }

  // «План и факт по версиям»: строки плана по версии Lavaeon (поле ver, page-lanes.ts): сделано, по плану к сегодня и
  // просрочка. Версии — по номерам, «вне нумерации» и «без версии» — в конце.
  function versionsChart(ws, t) {
    var host = document.getElementById('ch-versions'), L = window.__oqLanes;
    if (!host) return;
    if (!L || !L.verOf) { host.innerHTML = '<p class="empty">Разрез по версиям не загружен.</p>'; return; }
    var by = Object.create(null), list = [];
    ws.forEach(function (w) {
      var id = L.verOf(w), g = by[id];
      if (!g) { g = by[id] = { id: id, name: L.verName(id), total: 0, done: 0, due: 0, late: 0, days: 0 }; list.push(g); }
      var st = w.status || 'planned', pe = planEndOf(w), lag = st !== 'done' ? (lagOf(w, t) || 0) : 0;
      g.total++;
      if (st === 'done') g.done++;
      if (pe && pe <= t) g.due++;
      if (lag > 0) { g.late++; g.days += lag; }
    });
    list.sort(function (a, b) { return L.verRank(a.id) - L.verRank(b.id); });
    if (list.length === 1 && list[0].id === '~') { host.innerHTML = '<p class="empty">' + esc(noRows('Версии ещё не проставлены: поле ver у строк плана.')) + '</p>'; return; }
    legend('lg-versions', [{ t: 'сделано', c: 'var(--st-good)' }, { t: 'по плану к сегодня', c: 'var(--ink)', cls: 'tick' }, { t: 'просрочено', c: 'var(--late)' }]);
    host.innerHTML = list.map(function (g) {
      var pct = function (v) { return (v * 100 / g.total).toFixed(1) + '%'; };
      var late = g.late > 0;
      return '<div class="hb hb-prod"' + tipAttr([g.name, 'сделано: ' + g.done + ' из ' + g.total, 'по плану к сегодня: ' + g.due,
        g.done < g.due ? 'отстаём от плана на ' + (g.due - g.done) : 'в графике', late ? 'просрочено строк: ' + g.late + ' (' + g.days + ' дн.)' : '']) + '>' +
        '<span class="hb-name" title="' + esc(g.name) + '">' + esc(g.name) + '</span>' +
        '<div class="hb-bar rd">' + (g.done ? '<span style="width:' + pct(g.done) + ';background:var(--st-good)"></span>' : '') +
        (g.due ? '<i class="rd-plan" style="left:' + pct(g.due) + '"></i>' : '') + '</div>' +
        '<span class="hb-val' + (late ? ' is-late' : '') + '">' + g.done + ' из ' + g.total + (g.due ? ' · план ' + g.due : '') + (late ? ' · просрочено ' + g.late : '') + '</span></div>';
    }).join('');
  }

  // «Фазы и версии: темп за 8 недель и прогноз»: закрытые строки плана по неделям (столбцы), прогноз по тренду окна;
  // фазы-выпуски Lavaeon и версии с ориентиром по темпу. Зафиксированный план дат — work/plans-versions (VERPLAN).
  function paceChart(host, wk) {
    var counts = wk.counts, ahead = wk.ahead, n = counts.length + ahead.length;
    var vals = counts.concat(ahead), vmax = 1;
    vals.forEach(function (v) { if (v > vmax) vmax = v; });
    var ymax = niceMax(vmax), W = widthOf(host), H = 210, m = { l: 32, r: 10, t: 12, b: 34 }, iw = W - m.l - m.r, ih = H - m.t - m.b;
    var step = iw / n, bw = Math.max(5, Math.min(30, step * 0.64)), d0 = dParse(wk.from);
    function X(i) { return m.l + i * step + (step - bw) / 2; }
    function Y(v) { return m.t + ih - v * ih / ymax; }
    var o = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Закрытые строки плана по неделям за ' + counts.length + ' недель и прогноз по тренду на ' + ahead.length + ' недели">';
    for (var k = 0; k <= 4; k++) {
      var y = Y(ymax * k / 4);
      o += '<line class="gl" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '"/>' +
        '<text class="ax" x="' + (m.l - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + nf(ymax * k / 4) + '</text>';
    }
    var ls = Math.max(1, Math.ceil(46 / step));
    vals.forEach(function (v, i) {
      var x = X(i), fc = i >= counts.length, weekFrom = addD(d0, i * 7);
      var tip = tipAttr([(fc ? 'Прогноз' : 'Закрыто') + ': ' + nf(v, 1) + ' ' + plural(Math.round(v), 'строка', 'строки', 'строк'), 'неделя с ' + fmtD(weekFrom)]);
      if (v > 0) o += '<rect x="' + x.toFixed(1) + '" y="' + Y(v).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, v * ih / ymax).toFixed(1) + '" rx="2" fill="' + (fc ? 'var(--c2)' : 'var(--c3)') + '"' + (fc ? ' fill-opacity=".35" stroke="var(--c2)" stroke-dasharray="3 2"' : '') + tip + '/>';
      if (i % ls === 0) o += '<text class="ax" x="' + (X(i) + bw / 2).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(fmtD(weekFrom)) + '</text>';
    });
    host.innerHTML = o + '</svg>';
  }
  function phasesChart(ws, t) {
    var host = document.getElementById('ch-phases'), sumEl = document.getElementById('phases-sum'), listEl = document.getElementById('ch-phases-list');
    if (!host || !listEl || !sumEl) return;
    var L = window.__oqLanes;
    var verOf = L && L.verOf ? L.verOf : function (w) { return w.ver || '~'; };
    var plan = typeof VERPLAN !== 'undefined' && VERPLAN ? VERPLAN : null;
    var rel = {}, fromPlan = {}, phases = phasesOf(ws);
    if (plan) plan.versions.forEach(function (v) { if (v.release) { rel[v.id] = v.release; fromPlan[v.id] = 1; } });
    phases.forEach(function (p) { if (p.ver && !fromPlan[p.ver]) rel[p.ver] = p.date; });
    var r = versionsPlan(ws, t, {
      verOf: verOf, verName: L && L.verName ? L.verName : function (id) { return id; },
      verRank: L && L.verRank ? L.verRank : function () { return 99; }, releases: rel,
    });
    var wk = r.win, by = Object.create(null);
    r.versions.forEach(function (v) { by[v.id] = v; });
    var openAll = ws.filter(function (w) { return w.status !== 'done'; }).length, tail = '';
    if (wk.mean > 0 && openAll) tail = ' · осталось ' + openAll + ' ' + plural(openAll, 'строка', 'строки', 'строк') + ', по общему темпу — ' + Math.ceil(openAll / wk.mean) + ' нед. (≈' + fmtD(addD(t, Math.ceil(openAll / wk.mean) * 7)) + ')';
    var half = Math.floor(wk.counts.length / 2);
    sumEl.textContent = 'Темп за ' + wk.counts.length + ' недель (' + fmtD(dParse(wk.from)) + '–' + fmtD(dParse(wk.to)) + '): ' + nf(wk.mean, 1) + ' строк в неделю · медиана ' + nf(wk.median, 1) + ' · закрыто ' + wk.total + ' · последние ' + half + ' нед. — ' + wk.last + ' против ' + wk.prev + ' в первые ' + half + (wk.trend > 0 ? ' (темп растёт)' : wk.trend < 0 ? ' (темп падает)' : ' (ровный)') + tail;
    legend('lg-phases', [{ t: 'закрыто строк за неделю', c: 'var(--c3)' }, { t: 'прогноз: средний темп за ' + wk.counts.length + ' недель', c: 'var(--c2)' }]);
    paceChart(host, wk);
    var html = '<h4 class="hb-h">Фазы-выпуски Lavaeon</h4>';
    if (!phases.length) html += '<p class="empty">' + esc(noRows('Вех «Выпуск Lavaeon» в плане нет.')) + '</p>';
    else html += phases.map(function (p) {
      var v = by[p.ver] || null, done = v ? v.done : 0, total = v ? v.total : 0;
      var pct = total ? (done * 100 / total).toFixed(1) + '%' : '0%', val, late = false, tips = [p.title];
      if (p.released) val = fmtD(dParse(p.date)) + ' · выпущена';
      else if (v && v.eta && p.ver !== 'outside') {
        late = v.delay != null && v.delay > 0;
        val = fmtD(dParse(p.date)) + ' · по темпу ' + (late ? 'позже на ' + v.delay + ' дн.' : 'в срок');
        tips.push('прогноз по темпу: ' + fmtD(dParse(v.eta)));
      } else val = fmtD(dParse(p.date)) + ' · по плану';
      if (v) tips.push('строк версии: сделано ' + v.done + ' из ' + v.total + ', открыто ' + v.open + (v.late ? ', просрочено ' + v.late : ''));
      tips.push('дата фазы: ' + fmtD(dParse(p.date)));
      var tick = v && v.due ? '<i class="rd-plan" style="left:' + Math.min(100, v.due * 100 / Math.max(1, v.total)).toFixed(1) + '%"></i>' : '';
      return '<div class="hb hb-prod"' + tipAttr(tips) + '><span class="hb-name" title="' + esc(p.name) + '">' + esc(p.name) + '</span>' +
        '<div class="hb-bar rd">' + (done ? '<span style="width:' + pct + ';background:var(--st-good)"></span>' : '') + tick + '</div>' +
        '<span class="hb-val' + (late ? ' is-late' : '') + '">' + esc(val) + '</span></div>';
    }).join('');
    html += '<h4 class="hb-h">Версии Lavaeon: план и прогноз по темпу</h4>';
    if (!r.versions.length) html += '<p class="empty">' + esc(noRows('Строк плана нет.')) + '</p>';
    else html += r.versions.map(function (v) {
      var pct = (v.done * 100 / Math.max(1, v.total)).toFixed(1);
      var late = v.delay != null && v.delay > 0;
      var val = v.done + ' из ' + v.total + (v.eta ? ' · прогноз ' + fmtD(dParse(v.eta)) : v.open ? ' · темпа не было' : '');
      var tips = [v.name, 'сделано: ' + v.done + ' из ' + v.total, 'открыто: ' + v.open, 'по плану к сегодня: ' + v.due,
        'темп за ' + PLAN_WEEKS + ' нед.: ' + nf(v.pace, 1) + ' строк в неделю' + (v.release ? ', выпуск: ' + fmtD(dParse(v.release)) : ''),
        v.eta ? 'по темпу: ' + fmtD(dParse(v.eta)) + (v.delay != null ? (late ? ' (позже выпуска на ' + v.delay + ' дн.)' : ' (в срок выпуска)') : '') : '',
        v.open ? '' : 'все строки версии закрыты'];
      var tick = v.due ? '<i class="rd-plan" style="left:' + Math.min(100, v.due * 100 / Math.max(1, v.total)).toFixed(1) + '%"></i>' : '';
      return '<div class="hb hb-prod"' + tipAttr(tips) + '><span class="hb-name" title="' + esc(v.name) + '">' + esc(v.name) + '</span>' +
        '<div class="hb-bar rd">' + (v.done ? '<span style="width:' + pct + '%;background:var(--st-good)"></span>' : '') + tick + '</div>' +
        '<span class="hb-val' + (late ? ' is-late' : '') + '">' + esc(val) + '</span></div>';
    }).join('');
    listEl.innerHTML = html;
  }

  // «Очередь задач и номер версии» (OPS-77): документ work/task-queue (TASKQUEUE, page-inbox-pure.ts) — пересчёт
  // без ИИ дважды в сутки. Очередь уже отсортирована по весу; страница показывает номер a.b.c.d и верх очереди.
  function taskQueueChart() {
    var host = document.getElementById('ch-tq'), sumEl = document.getElementById('tq-sum');
    if (!host) return;
    var q = typeof TASKQUEUE !== 'undefined' ? TASKQUEUE : null;
    if (!q) {
      host.innerHTML = '<p class="empty">' + esc(noRows('Очередь задач ещё не пересчитана — документ work/task-queue.')) + '</p>';
      if (sumEl) sumEl.textContent = '';
      return;
    }
    var v = q.version;
    if (sumEl) sumEl.textContent = 'Пересчёт: ' + (q.atMsk || q.at) + ' МСК · без ИИ · открыто карточек: ' + q.open +
      (q.more ? ' (в очереди ' + q.items.length + ', ещё ' + q.more + ')' : '') +
      (v ? ' · номер ' + v.number + ' с ' + fmtD(dParse(v.since)) : ' · версионирования нет');
    var html = '';
    if (v) {
      var parts = [
        { n: v.a, t: 'a · глобальная версия' }, { n: v.b, t: 'b · фичи плана' },
        { n: v.c, t: 'c · фичи вне плана' }, { n: v.d, t: 'd · ошибки' },
      ];
      html += '<div class="hb hb-prod"' + tipAttr(['номер версии ' + v.number, 'a — глобальная версия, поднимает владелец',
        'b — фичи текущей версии плана, закрытые с ' + fmtD(dParse(v.since)),
        'c — фичи других версий, закрытые с ' + fmtD(dParse(v.since)),
        'd — ошибки, закрытые с ' + fmtD(dParse(v.since)) + ', без дублей', 'при подъёме a счёт начинается с нуля']) + '>' +
        '<span class="hb-name" title="Номер версии">' + esc(v.number) + '</span>' +
        '<div class="hb-bar rd"><span style="width:100%;background:var(--accent)"></span></div>' +
        '<span class="hb-val">' + esc(parts.map(function (p) { return p.t + ' ' + p.n; }).join(' · ')) + '</span></div>';
    }
    var top = q.items.slice(0, 12);
    if (!top.length) html += '<p class="empty">' + esc(noRows('Открытых карточек в очереди нет.')) + '</p>';
    else html += top.map(function (c, i) {
      var url = c.ws ? T_BOARDS + '/' + c.ws + '/task/' + c.key : '';
      return '<div class="hb hb-prod"' + tipAttr(['#' + (i + 1) + ' · вес ' + c.w, c.k + (c.s ? ' · ' + c.s : ''),
        c.st || 'без статуса', c.due ? 'срок ' + c.due : '']) + '>' +
        '<span class="hb-name" title="' + esc(c.t) + '">' + (i + 1) + '. ' +
        (url ? '<a href="' + esc(url) + '" target="_blank" rel="noopener">' + esc(c.key) + '</a>' : esc(c.key)) +
        ' · ' + esc(c.t) + '</span>' +
        '<span class="hb-val">вес ' + c.w + (c.due ? ' · до ' + fmtD(dParse(c.due)) : '') + '</span></div>';
    }).join('');
    if (q.more) html += '<p class="empty">Ещё ' + q.more + ' карточек — в документе очереди.</p>';
    host.innerHTML = html;
  }

