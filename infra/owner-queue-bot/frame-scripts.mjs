// Функции, которые выполняются ВНУТРИ фрейма артефакта (frame.evaluate сериализует их исходник).
// Поэтому каждая самодостаточна: никаких замыканий и импортов.
// Источник истины — отрисованная страница: бот читает то же, что видит владелец, и жмёт те же кнопки,
// так что логика артефакта (сохранение, пункты из базы, «Ход работ») не дублируется.

/** Признак фрейма артефакта «Очередь задач». */
export function isQueueFrame() {
  return !!document.getElementById('sec-decision') && !!document.getElementById('mode');
}

/**
 * Снимок страницы: шапка, разделы, пункты с ответами и статусами агентов, «Ход работ».
 * ids — только эти пункты (снимок после ответа), без него — все. Тела пунктов — самая дорогая часть снимка.
 */
export function snapshotPage(ids) {
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const txt = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');

  // DOM → подмножество HTML, которое понимает Telegram (b, i, code, pre, a).
  function conv(node) {
    if (node.nodeType === 3) return esc(node.textContent.replace(/\s+/g, ' '));
    if (node.nodeType !== 1) return '';
    const tag = node.tagName;
    const inner = () => Array.from(node.childNodes).map(conv).join('');
    switch (tag) {
      case 'BR': return '\n';
      case 'BUTTON': case 'SCRIPT': case 'STYLE': return '';
      // Пометка домена у ссылки страницы (safeLink) — бот считает её сам в sanitizeTg (tg-html.mjs), без повтора.
      case 'SPAN': if (node.classList.contains('link-host')) return ''; return inner();
      case 'P': case 'DIV': case 'H3': case 'H4': return inner().trim() + '\n\n';
      case 'H2': { const s = inner().trim(); return s ? '<b>' + s + '</b>\n' : ''; }
      case 'UL': return Array.from(node.children).map((li) => '• ' + conv(li).trim()).join('\n') + '\n\n';
      case 'OL': return Array.from(node.children).map((li, i) => (i + 1) + '. ' + conv(li).trim()).join('\n') + '\n\n';
      case 'B': case 'STRONG': { const s = inner(); return s.trim() ? '<b>' + s + '</b>' : s; }
      case 'I': case 'EM': { const s = inner(); return s.trim() ? '<i>' + s + '</i>' : s; }
      case 'CODE': return '<code>' + esc(node.textContent) + '</code>';
      case 'PRE': return '<pre>' + esc(node.textContent) + '</pre>\n';
      case 'A': {
        const href = node.getAttribute('href') || '';
        const s = inner();
        return /^https?:\/\/[^\s"<>]+$/.test(href) ? '<a href="' + esc(href).replace(/"/g, '&quot;') + '">' + s + '</a>' : s;
      }
      default: return inner();
    }
  }
  const tidy = (s) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  // Тело пункта по порядку: текст и командные блоки (их владелец копирует).
  function parts(container) {
    const out = [];
    let buf = '';
    const flush = () => { const s = tidy(buf); if (s) out.push({ t: 'html', v: s }); buf = ''; };
    Array.from(container.childNodes).forEach((n) => {
      if (n.nodeType === 1 && n.classList.contains('cmd')) {
        flush();
        const code = n.querySelector('code');
        out.push({ t: 'cmd', v: code ? code.textContent : '' });
      } else buf += conv(n);
    });
    flush();
    return out;
  }

  const only = Array.isArray(ids) ? ids : null;
  const secEls = Array.from(document.querySelectorAll('section[data-section]'));
  const DONE_KEEP = 20;
  const keptDone = new Set();
  if (!only) {
    for (const s of secEls) {
      const doneEls = Array.from(s.querySelectorAll('.item[data-id].is-done:not(.is-waiting)'));
      for (const el of doneEls.slice(-DONE_KEEP)) keptDone.add(el);
    }
  }
  const els = only
    ? only.map((id) => document.querySelector('.item[data-id="' + CSS.escape(String(id)) + '"]')).filter(Boolean)
    : Array.from(document.querySelectorAll('.item[data-id]')).filter((el) => !el.classList.contains('is-waiting') && (!el.classList.contains('is-done') || keptDone.has(el)));
  const items = els.map((el) => {
    const sec = el.closest('section[data-section]');
    const body = el.querySelector('.item-body');
    const field = el.querySelector('.field');
    const ag = el.querySelector('.agent-status');
    const st = ag && ag.classList.contains('on') ? ag.querySelector('.st') : null;
    const agSpans = ag ? ag.querySelectorAll('span') : [];
    const saved = el.querySelector('.saved');
    const done = el.classList.contains('is-done');
    const base = {
      id: el.dataset.id,
      kind: sec ? sec.dataset.section : '',
      src: el.dataset.src === 'db' ? 'db' : 'seed',
      executor: el.dataset.executor === 'agent' || el.dataset.executor === 'owner' ? el.dataset.executor : '',
      title: txt(el.querySelector('.item-title')),
      chips: Array.from(el.querySelectorAll('.chips .chip')).map((c) => txt(c)),
      done,
      agentStatus: st ? (Array.from(st.classList).find((c) => c.indexOf('st-') === 0) || '').slice(3) : '',
      agentNote: st && agSpans[1] ? txt(agSpans[1]).replace(/^Агент:\s*/, '') : '',
    };
    // В полном снимке тело и поля только у открытых пунктов, а из выполненных — только последние 20 на
    // раздел (для «Показать выполненные»). Выполненных в очереди тысячи: разбор DOM каждой карточки давал
    // мегабайты JSON и секунды CPU на каждом 20-секундном опросе. Карточка выполненного пункта догружается
    // снимком с ids, когда её открывают; полное число выполненных — в sections[].done.
    if (done && !only) return base;
    return {
      ...base,
      parts: body ? parts(body) : [],
      options: Array.from(el.querySelectorAll('.opt')).map((b) => ({
        id: b.dataset.opt,
        label: (b.childNodes[0] ? b.childNodes[0].textContent : '').trim(),
        hint: txt(b.querySelector('small')),
        pressed: b.getAttribute('aria-pressed') === 'true',
      })),
      hasCheckbox: !!el.querySelector('.cb'),
      doneLabel: txt(el.querySelector('.done-row')),
      fieldLabel: txt(el.querySelector('label.answer-label[for]')),
      multiline: !!field && field.tagName === 'TEXTAREA',
      note: field ? field.value : '',
      summary: txt(el.querySelector('.summary-answer')),
      agentStatusText: txt(st),
      // Метка держателя входящего: «🟢 … в сети» или «🔇 … молчит N ч»; страница без неё — ''.
      holder: txt(el.querySelector('.holder-st:not([hidden])')),
      saved: txt(saved),
      saveErr: !!saved && saved.classList.contains('err'),
    };
  });

  const sections = secEls.map((s) => ({
    kind: s.dataset.section,
    title: txt(s.querySelector('h2.sec')),
    count: txt(s.querySelector('[data-count]')),
    note: txt(s.querySelector('.sec-note')),
    done: s.querySelectorAll('.item[data-id].is-done:not(.is-waiting)').length,
  }));

  const report = Array.from(document.querySelectorAll('#report tbody tr')).map((tr) => {
    const td = tr.querySelectorAll('td');
    const a = td[7] ? td[7].querySelector('a') : null;
    return {
      title: txt(td[0]), track: txt(td[1]), who: txt(td[2]), status: txt(td[3]),
      plan: txt(td[4]), fact: txt(td[5]), lag: txt(td[6]),
      note: td[7] ? txt(td[7]).replace(a ? txt(a) : '\u0000', '').trim() : '',
      link: a ? a.getAttribute('href') : '',
      linkText: txt(a),
    };
  });

  const modeEl = document.getElementById('mode');
  const howto = document.querySelector('header .howto');
  const ssh = document.getElementById('ssh-howto');
  // Связь страницы с консолью (window.__oqConn ставит подмена базы консоли, page-scripts.ts): причина для сигнала
  // «Очередь не подключилась к консоли». null — только старая консоль без записи. Запись есть, а опроса checks ещё не
  // было — okAt 0: «удачного опроса не было», а не «связь вернулась» (линза Claude #370, N1: ложный 🟢 новой вкладки).
  const oq = window.__oqConn;
  const c = oq && (oq.checks || {});
  const conn = c ? { okAt: +c.okAt || 0, errAt: +c.errAt || 0, err: String(c.err || '').slice(0, 200), status: +c.status || 0, fails: +c.fails || 0 } : null;
  // Памятки — из того же снимка work, что и окно «Памятки» страницы (page-memos.ts): по ним бот показывает памятку
  // «Вход и выход на сервер» в справке ssh — текст больше не дублируется в блоке #ssh-howto.
  const memoDocs = window.__oqDocs ? window.__oqDocs('work') : [];
  const memos = (Array.isArray(memoDocs) ? memoDocs : []).map((d) => {
    const x = d && d.data;
    if (!x || x.kind !== 'memo' || x.archived === true || typeof x.title !== 'string' || !x.title.trim()) return null;
    const cmds = (Array.isArray(x.cmds) ? x.cmds : []).filter((cmd) => cmd && typeof cmd.cmd === 'string' && cmd.cmd.trim())
      .slice(0, 10).map((cmd) => ({ label: String(cmd.label || '').slice(0, 200), cmd: cmd.cmd.slice(0, 4000) }));
    return { id: String(d.id || ''), title: x.title.slice(0, 200), body: String(x.body || '').slice(0, 4000), cmds };
  }).filter(Boolean);
  return {
    conn,
    title: txt(document.querySelector('h1')),
    lede: txt(document.querySelector('.lede')),
    guide: howto ? tidy(conv(howto)) : '',
    sshGuide: ssh ? tidy(conv(ssh)) : '',
    memos,
    news: Array.from(document.querySelectorAll('.done-today')).map((p) => tidy(conv(p))),
    checkedAt: txt(document.querySelector('.status-row > span')),
    mode: modeEl ? modeEl.dataset.mode : 'pending',
    modeText: txt(modeEl),
    progress: txt(document.getElementById('progress')),
    sections,
    items,
    dash: {
      asof: txt(document.getElementById('dash-asof')),
      kpis: Array.from(document.querySelectorAll('#kpis .kpi')).map((k) => ({ value: txt(k.querySelector('b')), label: txt(k.querySelector('span')) })),
      status: Array.from(document.querySelectorAll('#ch-status .hb')).map((r) => ({ name: txt(r.querySelector('.hb-name')), value: txt(r.querySelector('.hb-val')) })),
      // Только «Просрочено сейчас» — прямые дети графика; закрытые не в срок свёрнуты в <details> внутри него.
      lag: Array.from(document.querySelectorAll('#ch-lag > .hb')).map((r) => ({ name: txt(r.querySelector('.hb-name')), value: txt(r.querySelector('.hb-val')) })),
      report,
    },
    footer: txt(document.querySelector('footer')),
  };
}

/**
 * Действие владельца через элементы самой страницы — тот же путь, что клик мышью:
 * обработчики артефакта сами сохраняют ответ в checks/<id>.
 */
export function actOnItem({ id, op, value }) {
  const mode = document.getElementById('mode');
  if (!mode || mode.dataset.mode !== 'shared') {
    return { ok: false, error: 'Страница не подключена к общей базе (режим «' + (mode ? mode.dataset.mode : '?') + '»): ответ сохранился бы только в браузере бота.' };
  }
  const el = document.querySelector('.item[data-id="' + CSS.escape(id) + '"]');
  if (!el) return { ok: false, error: 'Пункт не найден на странице — возможно, его убрали.' };
  const fire = (node) => node.dispatchEvent(new Event('change', { bubbles: true }));
  if (op === 'choose') {
    const b = el.querySelector('.opt[data-opt="' + CSS.escape(value) + '"]');
    if (!b) return { ok: false, error: 'Такого варианта у пункта уже нет.' };
    b.click();
  } else if (op === 'done') {
    const cb = el.querySelector('.cb');
    if (!cb) return { ok: false, error: 'У пункта нет отметки «Сделано».' };
    if (cb.checked !== !!value) { cb.checked = !!value; fire(cb); }
  } else if (op === 'note') {
    const f = el.querySelector('.field');
    if (!f) return { ok: false, error: 'У пункта нет поля для текста.' };
    f.value = String(value);
    fire(f);
  } else if (op === 'reopen') {
    const r = el.querySelector('.reopen');
    if (!r) return { ok: false, error: 'Нечего менять.' };
    r.click();
  } else if (op === 'snooze') {
    const d = el.querySelector('.snooze-more');
    if (d) d.open = true;
    const b = el.querySelector('.snooze-set[data-ms="' + CSS.escape(String(value)) + '"]');
    if (!b) return { ok: false, error: 'У пункта нет кнопки «Отложить».' };
    b.click();
  } else if (op === 'unsnooze') {
    const b = el.querySelector('.snooze-clear');
    if (!b) return { ok: false, error: 'Пункт не отложен.' };
    b.click();
  } else return { ok: false, error: 'Неизвестное действие' };
  return { ok: true };
}

/** Страница доделала задачи после ответа консоли (перерисовка пункта): следующий кадр и задача после него. */
export function settled() {
  return new Promise((resolve) => {
    const next = () => setTimeout(resolve, 0);
    if (typeof requestAnimationFrame === 'function' && !document.hidden) requestAnimationFrame(next);
    else next();
  });
}

/**
 * Покой зеркала: анимации и переходы мгновенные, курсор не мигает (CSS — mirror-idle.mjs, CALM_CSS).
 * Идемпотентно: стиль ставится один раз на документ и переживает перерисовку содержимого.
 */
export function calmPage(css) {
  if (document.getElementById('oqb-calm')) return true;
  const s = document.createElement('style');
  s.id = 'oqb-calm';
  s.textContent = css || '';
  (document.head || document.documentElement).appendChild(s);
  return true;
}

/** На время скриншотов — шире колонка, чтобы Гант и роадмап влезли без прокрутки. */
export function setShotLayout(on) {
  let s = document.getElementById('oqb-shot');
  if (on && !s) {
    s = document.createElement('style');
    s.id = 'oqb-shot';
    s.textContent = '.wrap{max-width:1260px!important}.tip{display:none!important}';
    document.head.appendChild(s);
  } else if (!on && s) s.remove();
  return true;
}
