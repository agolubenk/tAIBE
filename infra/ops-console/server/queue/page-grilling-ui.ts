/**
 * Обработчики grilling-карточки (радио-выбор, пресеты дат, копирование ответов) вынесены из page-render.ts,
 * чтобы модуль держался в пределах 500 строк (queue-page-guards.test.ts).
 */
export const PAGE_GRILLING_UI = `  function handleGrillOpt(gopt) {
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
  }
  function applyDatePreset(dpre) {
    var dpid = itemOf(dpre); if (!dpid) return;
    var dpi = itemById(dpid), dpe = entry(dpid), dpspec = dpi && dpi.dateSpec;
    if (!dpspec) return;
    var pd = dpre.dataset.preset || '';
    var ymd = function (off) { var x = new Date(); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() + off); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
    if (pd === 'clear') dpe.dates = null;
    else if (dpspec.mode === 'range') dpe.dates = pd === 'month' ? { from: ymd(0), to: ymd(30) } : { from: ymd(0), to: ymd(7) };
    else if (dpspec.mode === 'until') dpe.dates = { to: ymd(pd === 'month' ? 30 : 7) };
    else dpe.dates = { from: ymd(pd === 'tomorrow' ? 1 : 0) };
    markOwnAnswer(dpe); markMelt(dpid); persist(dpid); render();
  }
  function copyGrillAnswers(gcopy) {
    var gcid = itemOf(gcopy), gcit = gcid && itemById(gcid);
    if (!gcit || !gcit.grilling) return;
    var gce = entry(gcid);
    var gtext = gcit.grilling.questions.map(function (q, i) { return (i + 1) + '. ' + q.title + ' — ' + grillingAnswerLabel(q, (gce.answers || {})[q.id]); }).join(String.fromCharCode(10));
    copyText(gtext, gcopy);
  }
`
