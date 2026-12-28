  // ── Пункты владельцу, которые агенты добавляют в базу (items/<id>) ──────────
  function inlineText(s: any): string {
    return esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
  }
  function codeBlockHtml(code: any): string {
    return '<div class="cmd"><pre><code>' + esc(code) + '</code></pre><button class="copy" type="button">Копировать</button></div>';
  }
  // Блок без разметки, но похожий на команду или SQL, тоже получает оформление кода с кнопкой «Копировать».
  function looksLikeCode(text: any): boolean {
    var t = text.trim();
    if (!t) return false;
    if (/^\s*(?:[-*•]|\d+[.)])\s+/.test(t)) return false;
    if (/^(WITH|SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|EXPLAIN|SHOW|BEGIN|COMMIT|SET|FROM|WHERE|JOIN|ANALYZE|VACUUM)\b/i.test(t)) return true;
    if (/^(?:\$|#)?\s*(curl|wget|ssh|scp|git|docker|kubectl|node|npm|pnpm|yarn|python3?|bash|sh|cd|export|sudo|systemctl|journalctl|psql|mysql|sqlite3|grep|sed|awk|cat|ls|tail|head|find|chmod|cp|mv|rm|tar|base64)\b/.test(t)) return true;
    return t.split('\n').length >= 2 && /[{};]/.test(t) && /(?:^|\n)\s*(?:[A-Za-z_][\w]*\s*(?:=|\(|\{)|SELECT\b|FROM\b|WHERE\b|JOIN\b|UNION\b|BEGIN\b|COMMIT\b|function\b|const\b|let\b|var\b)/i.test(t);
  }
  function listBlockHtml(lines: any): string {
    var out = '', para: any[] = [], list: any = null;
    function flushPara() {
      if (para.length) { out += '<p>' + para.map(inlineText).join('<br>') + '</p>'; para = []; }
    }
    function flushList() {
      if (!list) return;
      out += '<' + list.tag + (list.tag === 'ol' && list.start !== 1 ? ' start="' + list.start + '"' : '') + '>' + list.items.join('') + '</' + list.tag + '>';
      list = null;
    }
    lines.forEach(function (line: any) {
      var mb = /^\s*[-*•]\s+(.*)$/.exec(line);
      var mn = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
      if (mb) {
        flushPara();
        if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; }
        list.items.push('<li>' + inlineText(mb[1]) + '</li>');
      } else if (mn) {
        flushPara();
        var n = Number(mn[1]);
        if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', start: n, items: [] }; }
        var val = n !== list.start + list.items.length ? ' value="' + n + '"' : '';
        list.items.push('<li' + val + '>' + inlineText(mn[2]) + '</li>');
      } else {
        flushList();
        if (line.trim()) para.push(line);
      }
    });
    flushList(); flushPara();
    return out;
  }
  function textToHtml(t: any): string {
    if (typeof t !== 'string' || !t.trim()) return '';
    var lines = t.slice(0, 12000).replace(/\r\n?/g, '\n').split('\n');
    var out = '', block: string[] = [];
    function flush() {
      while (block.length && !block[0].trim()) block.shift();
      while (block.length && !block[block.length - 1].trim()) block.pop();
      if (!block.length) return;
      var text = block.join('\n');
      out += looksLikeCode(text) ? codeBlockHtml(text) : listBlockHtml(block);
      block = [];
    }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fence = /^\s*(```+|~~~+)\s*([\w-]*)\s*$/.exec(line);
      if (fence) {
        flush();
        var mark: string = fence[1], code: string[] = [];
        for (i++; i < lines.length; i++) {
          var close = /^\s*(```+|~~~+)\s*$/.exec(lines[i]);
          if (close && close[1].slice(0, 3) === mark.slice(0, 3)) break;
          code.push(lines[i]);
        }
        out += codeBlockHtml(code.join('\n'));
        continue;
      }
      if (!line.trim()) { flush(); continue; }
      block.push(line);
    }
    flush();
    return out;
  }
  function safeLink(l: any): string {
    if (!l || typeof l.href !== 'string' || !/^https:\/\/[^\s"<>]+$/.test(l.href)) return '';
    // Невидимые символы подписи — метками, как в боте: пометку оба считают по одному и тому же тексту.
    var text: any = revealInvisible(typeof l.text === 'string' && l.text ? l.text.slice(0, 120) : l.href);
    // Настоящий домен — рядом с подписью (у входящих ссылки приходят от бота из пересланного): link-host бот
    // при пересказе пропускает и считает сам (tg-html.mjs), иначе пометка повторилась бы дважды.
    var note = linkHostNote(text, l.href);
    return '<a href="' + esc(l.href) + '" target="_blank" rel="noopener">' + esc(text) + '</a>' +
      (note ? '<span class="link-host' + (note.indexOf('⚠️') >= 0 ? ' warn' : '') + '">' + esc(note) + '</span>' : '');
  }
  function itemFromDb(id: any, d: any): any {
    if (!d || typeof d.title !== 'string' || !LABELS[d.kind] || d.archived === true) return null;
    if (!/^[A-Za-z0-9_.~:@+-]{1,80}$/.test(id)) return null;
    var it: any = { id: id, kind: d.kind, title: d.title.slice(0, 300), added: typeof d.added === 'string' ? d.added.slice(0, 10) : '', fromDb: true };
    var sch = typeof d.scheduledAt === 'string' || typeof d.scheduledAt === 'number' ? Date.parse(d.scheduledAt) : NaN;
    if (!isNaN(sch)) it.scheduledAt = new Date(sch).toISOString();
    var chips: any[] = Array.isArray(d.chips) ? d.chips.filter(function (c: any) { return Array.isArray(c) && typeof c[0] === 'string'; })
      .map(function (c: any) { return [c[0].slice(0, 40), ['deploy', 'ssh', 'wait'].indexOf(c[1]) >= 0 ? c[1] : '']; }) : [];
    if (typeof d.source === 'string' && d.source) chips.push(['от: ' + lineTail(d.source, 40), '', d.source.slice(0, 1000)]);
    // Мёрж: кто вливает (executor пункта) — при агенте кнопки «Влить» у владельца нет (IDEA-40).
    if (d.kind === 'merge' && (d.executor === 'agent' || d.executor === 'owner')) {
      it.executor = d.executor;
      chips.push([d.executor === 'agent' ? 'вливает: агент' : 'вливает: владелец', '']);
    }
    it.chips = chips.slice(0, 6);
    var links = Array.isArray(d.links) ? d.links.slice(0, 8).map(safeLink).filter(Boolean) : [];
    it.body = textToHtml(d.body) + (links.length ? '<p>' + links.join(' · ') + '</p>' : '');
    it.after = textToHtml(d.after);
    if (typeof d.cmd === 'string' && d.cmd) it.cmd = d.cmd.slice(0, 8000);
    if (typeof d.cmd2 === 'string' && d.cmd2) it.cmd2 = d.cmd2.slice(0, 8000);
    if (typeof d.field === 'string') it.field = d.field.slice(0, 120);
    if (typeof d.placeholder === 'string') it.placeholder = d.placeholder.slice(0, 120);
    var protos = prototypesOf(d);
    if (protos.length) it.prototypes = protos;
    var dateSpec = dateSpecOf(d);
    if (dateSpec) it.dateSpec = dateSpec;
    if (Array.isArray(d.dependsOn)) it.dependsOn = d.dependsOn.filter(function (x: any) { return typeof x === 'string' && /^[A-Za-z0-9_.~:@+-]{1,80}$/.test(x); }).slice(0, 8);
    if (d.kind === 'inbox') {
      // Входящее из Telegram: текст — как прислан владельцем (пересланное может быть чужим), только как текст.
      var ib = d.inbox && typeof d.inbox === 'object' ? d.inbox : null;
      if (!ib || !INBOX_TYPE[ib.type] || !INBOX_URGENCY[ib.urgency] || typeof ib.text !== 'string') return null;
      var ibChips = [[INBOX_TYPE[ib.type], ''], [INBOX_URGENCY[ib.urgency], ib.urgency === 'now' ? 'wait' : '']];
      if (typeof ib.severity === 'string' && Object.prototype.hasOwnProperty.call(INBOX_SEVERITY, ib.severity)) {
        ibChips.push([INBOX_SEVERITY[ib.severity], ib.severity === 'critical' || ib.severity === 'high' ? 'deploy' : '']);
      }
      it.chips = ibChips.concat(it.chips.filter(function (c: any) { return c[0].indexOf('от: ') === 0; })).slice(0, 6);
      var meta = (typeof ib.origin === 'string' && ib.origin ? 'Переслано: ' + ib.origin.slice(0, 200) : 'Своё сообщение') +
        // Время — в часовом поясе браузера, как на всей странице (владелец читает его как своё).
        (typeof ib.receivedAt === 'string' && !isNaN(+new Date(ib.receivedAt)) ? ' · получено ' + fmtDT(new Date(ib.receivedAt)) : '') +
        (ib.hasMedia === true ? ' · во вложении фото или файл (в Telegram)' : '');
      var shown = ib.text.length > 1500 ? ib.text.slice(0, 1500) + '… (полный текст — у агента через MCP)' : ib.text;
      it.body = textToHtml(meta) + textToHtml(shown) + (links.length ? '<p>' + links.join(' · ') + '</p>' : '');
      // Сколько файлов обещал создатель и какие не приняты — карточка пишет «ещё загружаются» или «не приняты».
      var expected = typeof ib.filesExpected === 'number' && ib.filesExpected > 0 ? Math.min(Math.floor(ib.filesExpected), 20) : 0;
      var failed = Array.isArray(ib.filesFailed) ? ib.filesFailed.filter(function (f: any) { return f && typeof f.name === 'string' && typeof f.reason === 'string'; })
        .slice(0, 20).map(function (f: any) { return { name: f.name.slice(0, 200), reason: f.reason.slice(0, 200) }; }) : [];
      if (expected || failed.length) it.files = { expected: expected, failed: failed, receivedAt: typeof ib.receivedAt === 'string' ? ib.receivedAt.slice(0, 40) : '' };
    }
    if (d.kind === 'decision' || d.kind === 'permit') {
      var gr = grillingOf(d);
      if (gr) it.grilling = gr;
      var opts = Array.isArray(d.options) ? d.options.filter(function (o: any) { return o && typeof o.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(o.id) && typeof o.label === 'string'; })
        .map(function (o: any) { return { id: o.id, label: o.label.slice(0, 120), hint: typeof o.hint === 'string' ? o.hint.slice(0, 60) : '' }; }) : [];
      if (!opts.length && !it.grilling) return null;
      it.options = opts.slice(0, 5);
    }
    return it;
  }
  function applyItems(snap: any): void {
    LIVE.items = true;
    // createdAt строки — второй ключ порядка (orderItems), updatedAt — запасной, если консоль его не прислала. В ключ
    // снимка они не входят: запись агента в поле, которого страница не показывает (sha, pr, deploy), не пересоздаёт
    // пункты и не стирает набранный ответ. createdAt пункта не меняется, поэтому порядок от снимка не зависит.
    var at: Record<string, any> = {};
    var list: any[] = rowsOf(snap).map(function (r: any) { at[r.id] = r; return itemFromDb(r.id, r.data); }).filter(Boolean)
      .filter(function (it: any) { return !ITEMS.some(function (b: any) { return b.id === it.id; }); });
    var key = JSON.stringify(list) + (otherProduct() ? '|other' : '');
    list.forEach(function (it: any) { it.createdAt = at[it.id].createdAt; it.updatedAt = at[it.id].updatedAt; });
    list.forEach(function (it: any) { it.version = at[it.id].version || 0; });
    var marks = typeof checkUpdated === 'function' ? checkUpdated(list) : false;
    if (key === dbItemsKey) { DB_ITEMS = list; if (marks) render(); return; }
    dbItemsKey = key;
    // Тающий пункт не перемонтируется: иначе таяние началось бы заново, а курсор и фокус потеряли бы карточку.
    var inList: Record<string, any> = {};
    list.forEach(function (it: any) { inList[it.id] = true; });
    document.querySelectorAll('.item[data-src="db"]').forEach(function (el: any) {
      var id = el.dataset.id;
      if (MELT[id] && inList[id]) return;
      delete MELT[id];
      el.remove();
    });
    DB_ITEMS = list;
    list.forEach(function (it: any) { if (!MELT[it.id] || !itemEl(it.id)) mount(it, true); });
    render(); // порядок в списках ставит placeItems в начале render
    showTarget();
    if (FILES) FILES.itemsChanged();
  }

