
var OQM_ID = /^(?:[a-z][a-z0-9-]{1,30}-)?memo-[A-Za-z0-9_.~:@+-]{1,75}$/;
// Невидимые и меняющие направление символы — метками ⟦U+…⟧, как у ссылок пунктов: владелец копирует и запускает
// команду, а на экране такие символы не видны (агент мог подменить команду).
var OQM_INVISIBLE = /(?![\uFE00-\uFE0F\u{E0100}-\u{E01EF}])\p{Default_Ignorable_Code_Point}|[\p{Cf}\p{Co}]|(?![\t\n\r])\p{Cc}/gu;
function oqmReveal(s: any): string {
  return String(s == null ? '' : s).replace(OQM_INVISIBLE, function (c: any) {
    var hex = c.codePointAt(0).toString(16).toUpperCase();
    while (hex.length < 4) hex = '0' + hex;
    return '⟦U+' + hex + '⟧';
  });
}
function oqmHidden(s: any) { OQM_INVISIBLE.lastIndex = 0; var r = OQM_INVISIBLE.test(String(s || '')); OQM_INVISIBLE.lastIndex = 0; return r; }
function oqmPad(n: number) { return (n < 10 ? '0' : '') + n; }
/** «Записал taibe-07, изменено 17.11 16:05» — кто и когда: памятку может переписать любой агент. */
function oqmByline(m: any) {
  var parts: string[] = [];
  if (m.source) parts.push('Записал ' + oqmReveal(m.source));
  if (m.updatedAt > 0) {
    var d = new Date(m.updatedAt);
    parts.push((m.version > 1 ? 'изменено ' : 'записано ') + oqmPad(d.getDate()) + '.' + oqmPad(d.getMonth() + 1) + ' ' + oqmPad(d.getHours()) + ':' + oqmPad(d.getMinutes()));
  }
  return parts.join(', ');
}
function oqmStr(v: any, max: number) { return typeof v === 'string' ? v.slice(0, max) : ''; }
/** Памятки из снимка work: только kind memo с заголовком; порядок — order, затем дата, затем заголовок. */
function oqmList(docs: any) {
  var out: any[] = [];
  (Array.isArray(docs) ? docs : []).forEach(function (d) {
    var x = d && d.data;
    if (!x || x.kind !== 'memo' || !OQM_ID.test(String(d.id)) || !oqmStr(x.title, 200).trim()) return;
    var cmds = (Array.isArray(x.cmds) ? x.cmds : []).filter(function (c: any) { return c && typeof c.cmd === 'string' && c.cmd.trim(); })
      .slice(0, 10).map(function (c: any) { return { label: oqmStr(c.label, 200), cmd: c.cmd.slice(0, 4000), hidden: oqmHidden(c.cmd) }; });
    out.push({
      id: d.id, title: oqmStr(x.title, 200), body: oqmStr(x.body, 4000), cmds: cmds, archived: x.archived === true,
      source: oqmStr(x.source, 80), version: typeof d.version === 'number' ? d.version : 0,
      updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : 0,
      order: typeof x.order === 'number' && isFinite(x.order) ? x.order : 1e9, added: oqmStr(x.added, 10),
    });
  });
  return out.sort(function (a: any, b: any) {
    return a.order - b.order || (a.added < b.added ? 1 : a.added > b.added ? -1 : 0) || (a.title < b.title ? -1 : 1);
  });
}
/** Абзацы текста: пустая строка делит абзацы, переносы внутри абзаца сохраняются (CSS pre-line). */
function oqmParas(body: any) {
  return String(body || '').replace(/\r\n?/g, '\n').split(/\n\s*\n/).map(function (p) { return p.trim(); }).filter(Boolean);
}
