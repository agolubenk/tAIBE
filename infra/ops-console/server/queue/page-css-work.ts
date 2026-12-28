/**
 * Стили страницы /queue: «Ход работ» (показатели, графики, Гант, роадмап, отчёт), сессии, телефон.
 */
export const PAGE_CSS_WORK = `/* ── Ход работ: показатели, графики, Гант, роадмап, отчёт ── */
.dash { display: grid; gap: 16px; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; }
.kpi { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; display: grid; gap: 2px; }
.kpi b { font-size: 22px; line-height: 1.2; font-variant-numeric: tabular-nums; }
.kpi span { font-size: 12px; color: var(--muted); }
.kpi.kpi-stale { opacity: .6; }
.card { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; display: grid; gap: 8px; min-width: 0; }
.card h3 { margin: 0; font-size: 15px; }
.card .sub { margin: 0; font-size: 13px; color: var(--muted); max-width: 74ch; }
/* Какой продукт показывает карточка (paintScope) — когда продуктов два и больше. */
.scope { justify-self: start; font-size: 12px; line-height: 1.4; color: var(--muted); padding: 1px 8px; border: 1px solid var(--line); border-radius: 10px; max-width: 100%; }
summary > .scope { margin-left: auto; }
.chart { position: relative; width: 100%; min-width: 0; }
.chart svg { display: block; overflow: visible; }
.ax { fill: var(--muted); font-size: 11px; font-family: var(--font-body); }
/* Обводка цветом карточки — подпись читается и поверх линии (подписи у «сегодня» в графике очереди, выбросы PR). */
.lbl { fill: var(--ink); font-size: 12px; font-family: var(--font-body); paint-order: stroke; stroke: var(--surface); stroke-width: 3px; stroke-linejoin: round; }
.gl { stroke: var(--line); stroke-width: 1; }
.lg { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 12px; color: var(--muted); }
.lg i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; }
.lg i.ln { width: 16px; height: 2px; border-radius: 1px; vertical-align: 3px; }
.lg i.ln.dash { background-image: linear-gradient(90deg, var(--surface) 50%, transparent 50%); background-size: 6px 2px; }
.lg i.dot { border-radius: 50%; }
.tip { position: fixed; z-index: 20; pointer-events: none; background: var(--surface); color: var(--ink); border: 1px solid var(--line); border-radius: 6px; padding: 6px 9px; font-size: 12px; line-height: 1.4; box-shadow: 0 4px 16px rgba(0,0,0,.14); max-width: 280px; display: none; }
.tip b { display: block; }
.hbars { display: grid; gap: 6px; }
.hb { display: grid; grid-template-columns: minmax(0, 190px) 1fr auto; gap: 10px; align-items: center; font-size: 13px; }
.hb-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hb-bar { display: flex; gap: 2px; height: 14px; min-width: 0; }
.hb-bar > span { height: 100%; min-width: 3px; }
.hb-bar > span:last-child { border-radius: 0 4px 4px 0; }
.hb-val { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dv { position: relative; height: 14px; }
.dv::before { content: ""; position: absolute; left: 50%; top: -3px; bottom: -3px; border-left: 1px solid var(--muted); }
.dv > span { position: absolute; top: 0; height: 100%; }
.hb-h { margin: 0; font-size: 13px; font-weight: 600; }
/* Разрез графика «Хода работ» (page-lanes.ts: #pick-plan, #pick-status, #pick-cards) и строки «продукт → раздел». */
.pick { justify-self: start; display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); max-width: 100%; min-width: 0; }
.oq-pick { font: inherit; font-size: 12px; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 2px 6px; min-width: 0; max-width: 100%; }
@media (pointer: coarse) { .oq-pick { font-size: 16px; min-height: 36px; } }
.hb-prod .hb-name { font-weight: 600; }
.hb-sub .hb-name { padding-left: 14px; color: var(--muted); }
/* Готовность: полоса — все карточки раздела (фон — открытые), заливка — закрытые и на ревью, чёрточка — план к сегодня. */
.hb-bar.rd { position: relative; gap: 0; border-radius: 4px; background: var(--st-none); }
.hb-bar.rd > span { border-radius: 0; }
.hb-bar.rd > span:first-of-type { border-radius: 4px 0 0 4px; }
.rd-plan { position: absolute; top: -3px; bottom: -3px; width: 0; margin-left: -1px; border-left: 2px solid var(--ink); }
.lg i.tick { width: 2px; height: 12px; border-radius: 0; vertical-align: -2px; }
details.hb-closed > summary:focus-visible { outline: 2px solid var(--c1); outline-offset: 2px; border-radius: 4px; }
details.hb-closed > summary { cursor: pointer; font-size: 13px; color: var(--muted); }
details.hb-closed > .hbars { margin-top: 6px; }
/* «Отчёт по задачам» — последняя карточка отчётов, свёрнута; заголовок h3 остаётся (по нему бот её не снимает картинкой) */
details.rep-card { display: block; }
details.rep-card > summary { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; cursor: pointer; list-style: none; border-radius: 4px; }
details.rep-card > summary::-webkit-details-marker { display: none; }
details.rep-card > summary h3 { display: inline-flex; align-items: center; gap: 8px; }
details.rep-card > summary h3::before { content: ""; flex: none; width: 6px; height: 6px; border: solid var(--muted); border-width: 0 2px 2px 0; transform: rotate(-45deg); transition: transform .15s ease; }
details.rep-card[open] > summary h3::before { transform: translateY(-2px) rotate(45deg); }
details.rep-card > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
details.rep-card > .rep-wrap { margin-top: 10px; }
/* «Сессии» (OPS-107, page-sessions.ts): над «Ходом работ», свёрнута; полоса — доля контекста, метка — порог передачи 85 %. */
details.sess > summary { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; cursor: pointer; list-style: none; border-radius: 4px; }
details.sess > summary::-webkit-details-marker { display: none; }
details.sess > summary h2 { display: inline-flex; align-items: center; gap: 8px; }
details.sess > summary h2::before { content: ""; flex: none; width: 6px; height: 6px; border: solid var(--muted); border-width: 0 2px 2px 0; transform: rotate(-45deg); }
details.sess[open] > summary h2::before { transform: translateY(-2px) rotate(45deg); }
details.sess > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
.sess-body { display: grid; gap: 12px; margin-top: 10px; }
.sess-prod { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; display: grid; gap: 6px; min-width: 0; }
.sess-prod.is-stale .sess-tree, .sess-prod.is-stale .sess-other { opacity: .6; }
.sess-prod h3 { margin: 0; font-size: 15px; }
.sess-prod h4 { margin: 6px 0 0; font-size: 13px; color: var(--muted); font-weight: 600; }
.sess-tree { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.sess-tree .sess-tree { margin-top: 8px; padding-left: 14px; border-left: 2px solid var(--line); }
.sess-rh { display: flex; align-items: baseline; gap: 8px; font-size: 14px; }
.sess-card { font-size: 12px; padding: 0 6px; border-radius: 10px; background: var(--accent-soft); color: var(--accent); white-space: nowrap; }
.sess-s { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 8px; align-items: center; font-size: 13px; }
.sess-s.is-end { opacity: .55; }
.sess-sh { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 0 8px; min-width: 0; }
.sess-who { font-weight: 600; overflow-wrap: anywhere; }
.sess-s.is-busy .sess-who::before { content: "● "; color: var(--done); }
.sess-meta, .sess-pct, .sess-asof { color: var(--muted); }
.sess-pct { font-variant-numeric: tabular-nums; font-size: 12px; }
.sess-none { grid-column: 1 / -1; }
.sess-bar { position: relative; height: 6px; background: var(--line); border-radius: 3px; overflow: hidden; }
.sess-bar > span { display: block; height: 100%; background: var(--done); }
.sess-bar.is-warn > span { background: var(--warn); }
.sess-bar > i { position: absolute; top: 0; bottom: 0; left: 85%; width: 2px; background: var(--ink); opacity: .5; }
.sess-hand { font-size: 12px; color: var(--muted); padding-left: 8px; }
.sess-hand.is-wait { color: var(--warn); }
.sess-other { display: grid; gap: 6px; }
.sess-stale { margin: 0; color: var(--warn); font-size: 14px; }
.sess-asof { margin: 0; font-size: 12px; font-weight: 400; }
.sess-health { margin: 0; font-size: 13px; color: var(--muted); }
.sess-health .is-over { color: var(--warn); font-weight: 600; }
.sess-health.is-none { color: var(--muted); }
.rep-wrap { overflow-x: auto; }
table.rep { width: 100%; border-collapse: collapse; font-size: 13px; min-width: 640px; }
table.rep th, table.rep td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
table.rep th { font-size: 12px; color: var(--muted); font-weight: 600; white-space: nowrap; }
table.rep td.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
table.rep td.when { white-space: nowrap; font-variant-numeric: tabular-nums; }
.is-late { color: var(--warn); font-weight: 600; }
.eta-late { display: inline-block; margin-left: 6px; font-size: 11px; font-weight: 600; color: var(--warn); white-space: nowrap; }
.trk { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.trk i { width: 8px; height: 8px; border-radius: 2px; display: inline-block; flex: none; }
/* Строка — во всю ширину шкалы, а не окна прокрутки: иначе при прокрутке вбок липкое название уезжало вместе со
   строкой (липкий элемент не выходит за свою строку), а линии строк и фон групп обрывались (просьба владельца 10.11).
   overscroll-behavior — прокрутка до края не листает историю браузера жестом. */
.gantt { overflow-x: auto; overscroll-behavior-x: contain; border: 1px solid var(--line); border-radius: 6px; }
.g-row { display: flex; width: max-content; min-width: 100%; min-height: 26px; border-bottom: 1px solid var(--line); }
.g-row:last-child { border-bottom: 0; }
.g-label { position: sticky; left: 0; z-index: 2; flex: 0 0 220px; width: 220px; background: var(--surface); padding: 4px 8px; font-size: 12px; line-height: 1.3; border-right: 1px solid var(--line); }
.g-grp .g-label, .g-head .g-label { font-weight: 700; }
.g-grp { background: var(--bg); }
.g-track { position: relative; flex: 0 0 auto; }
.g-plan { position: absolute; top: 5px; height: 16px; border: 1.5px solid; border-radius: 4px; }
.g-act { position: absolute; top: 9px; height: 8px; border-radius: 0 4px 4px 0; }
.g-lag { position: absolute; top: 11px; height: 4px; background: var(--late); border-radius: 0 2px 2px 0; }
.g-ms { position: absolute; top: 8px; width: 10px; height: 10px; margin-left: -5px; transform: rotate(45deg); border: 2px solid var(--ink); background: var(--surface); }
.g-wk { position: absolute; top: 0; bottom: 0; border-left: 1px dashed var(--line); }
.g-now { position: absolute; top: 0; bottom: 0; border-left: 2px solid var(--late); z-index: 1; }
.g-date { position: absolute; top: 6px; font-size: 11px; color: var(--muted); white-space: nowrap; padding-left: 3px; }
.rm-scroll { overflow-x: auto; }
.rm { border: 1px solid var(--line); border-radius: 6px; min-width: 660px; }
.rm-row { display: grid; grid-template-columns: 150px 1fr; border-bottom: 1px solid var(--line); }
.rm-row:last-child { border-bottom: 0; }
.rm-name { padding: 8px; font-size: 13px; font-weight: 600; border-right: 1px solid var(--line); display: flex; align-items: center; gap: 6px; }
.rm-lane { position: relative; min-height: 84px; }
.rm-head .rm-lane { min-height: 26px; }
.rm-wk { position: absolute; top: 0; bottom: 0; border-left: 1px dashed var(--line); font-size: 11px; color: var(--muted); padding: 5px 0 0 4px; white-space: nowrap; }
/* Месяц: сплошная линия и подпись — когда неделям тесно для своих подписей */
.rm-mo { position: absolute; top: 0; bottom: 0; border-left: 1px solid var(--line); font-size: 11px; color: var(--muted); padding: 5px 0 0 4px; white-space: nowrap; }
.rm-span { position: absolute; top: 50%; height: 4px; margin-top: -2px; border-radius: 2px; opacity: .45; }
.rm-ms { position: absolute; top: 50%; width: 12px; height: 12px; margin: -6px 0 0 -6px; transform: rotate(45deg); border: 2px solid currentColor; background: var(--surface); z-index: 1; }
.rm-ms.done { background: currentColor; }
.rm-ms.late { box-shadow: 0 0 0 2px var(--late); }
/* Подпись вехи — одной строкой с многоточием (полный текст — в подсказке): в две-три строки она вылезала из своей полосы */
.rm-lbl { position: absolute; width: 112px; margin-left: -56px; text-align: center; font-size: 11px; line-height: 1.25; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rm-lbl.up { bottom: calc(50% + 10px); }
.rm-lbl.dn { top: calc(50% + 10px); }
.rm-lbl small { color: var(--muted); display: block; }
.rm-now { position: absolute; top: 0; bottom: 0; border-left: 2px solid var(--late); }
details.agent-howto { background: var(--surface); border: 1px dashed var(--line); border-radius: 8px; padding: 10px 14px; font-size: 13px; }
details.agent-howto summary { cursor: pointer; font-weight: 600; }
details.agent-howto pre { background: var(--code-bg); border-radius: 6px; padding: 10px; overflow-x: auto; font-family: var(--font-mono); font-size: 12px; }
.empty { font-size: 13px; color: var(--muted); }
/* Карточки t-boards у строки плана: кнопка в заметке отчёта и окно со списком (вне #report — его читает бот) */
.cards-btn { font: inherit; font-size: 12px; line-height: 1.4; color: var(--accent); background: var(--accent-soft); border: 0; border-radius: 4px; padding: 2px 7px; margin-left: 4px; cursor: pointer; white-space: nowrap; }
dialog.cards-dlg { width: min(720px, calc(100vw - 32px)); max-height: min(80vh, 900px); border: 1px solid var(--line); border-radius: 10px; padding: 0; background: var(--surface); color: var(--ink); }
dialog.cards-dlg::backdrop { background: rgba(15, 19, 25, .45); }
.cards-dlg .dlg-head { position: sticky; top: 0; display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; padding: 12px 16px; background: var(--surface); border-bottom: 1px solid var(--line); }
.cards-dlg h3 { margin: 0; font-size: 15px; }
.cards-dlg .sub { margin: 2px 0 0; font-size: 12px; color: var(--muted); }
.cards-dlg ul { list-style: none; margin: 0; padding: 4px 16px 16px; }
.cards-dlg li { display: grid; grid-template-columns: auto 1fr; gap: 2px 8px; align-items: baseline; font-size: 13px; padding: 7px 0; border-bottom: 1px dashed var(--line); }
.cards-dlg li:last-child { border-bottom: 0; }
.cards-dlg li a { overflow-wrap: anywhere; }
.cards-dlg li.is-closed a { color: var(--muted); text-decoration: line-through; }
.cards-dlg li small { grid-column: 2; color: var(--muted); font-size: 12px; }
.cards-close { font: inherit; font-size: 13px; color: var(--accent); background: none; border: 1px solid var(--line); border-radius: 6px; padding: 4px 10px; cursor: pointer; flex: none; }
.sev { font-size: 11px; font-weight: 700; padding: 2px 6px; border-radius: 4px; background: var(--code-bg); color: var(--muted); white-space: nowrap; }
.sev-critical, .sev-P0 { color: var(--warn); box-shadow: inset 0 0 0 1px var(--warn); background: transparent; }
.sev-high, .sev-P1 { color: var(--warn); }
/* Настоящий домен у ссылки из пункта: подпись не выдаёт себя за другой адрес (safeLink → linkHostNote). */
.link-host { color: var(--muted); font-size: 0.92em; overflow-wrap: anywhere; }
.link-host.warn { color: var(--warn); font-weight: 600; }
/* До 1400 px окна шапка липнет всегда; с 641 до 1400 — ещё и «К решениям ↓» (решение владельца d-queue-jump-link). */
@media (max-width: 1399.98px) { .head-bar { position: sticky; top: env(safe-area-inset-top, 0px); } }
@media (min-width: 641px) and (max-width: 1399.98px) {
  .hb-to-dec { display: inline-flex; }
  /* Планшет и узкое окно Mac: «Тема» — строкой меню «Очередь», «Памятки» — значком (page-memos.ts), иначе шапка в 4 строки. */
  .head-bar .hb-theme { display: none; }
  .jump-phone.jump-theme { display: list-item; list-style: none; }
}
/* Телефон: отчёты — в окне «Отчёты», тело страницы начинается с данных очереди. Шапка — одна строка (просьба владельца
   10.11): у кнопок вместо названий значки (название — в aria-label и title), выбор продукта забирает оставшееся место. */
.rm-range { justify-self: start; }
@media (max-width: 640px) {
  .wrap { padding-top: 14px; gap: 16px; }
  .page-head .lede { display: none; }
  .data-head .howto { padding: 10px 12px; }
  .rm-range { display: none; }
  .col-reports { display: none; }
  .hb-reports { display: inline-flex; }
  .hb-long, #jump-dash { display: none; }
  .hb-ico { display: block; }
  .head-bar, .hb-nav { flex-wrap: nowrap; gap: 6px; }
  .head-bar { min-width: 0; }
  .hb-btn { padding: 0 9px; gap: 4px; }
  .hb-compose, .hb-reports, .hb-theme, .hb-layout { flex: none; width: 40px; padding: 0; justify-content: center; }
  .hb-nav .hb-layout, .hb-memos, .hb-waiting { display: none; }
  .hb-pult { display: none; }
  /* Стрелка меню на телефоне — 10 px из строки, где каждый пиксель у выбора продукта; меню видно по счётчику. */
  #jump-queue > summary::after { display: none; }
  .jump-phone { display: list-item; list-style: none; }
  .jump-phone.jump-theme { display: none; }
  .hb-compose[data-draft="1"] { width: auto; padding: 0 8px; }
  /* width: 0 — иначе ширина текста выбора («Все продукты») раздвигает сетку страницы шире экрана; место даёт flex-grow. */
  #head-bar .oq-product-pick { flex: 1 1 0; width: 0; min-width: 0; max-width: none; }
  .jump-n { padding: 1px 6px; }
  .jump { position: static; }
  /* «Ход работ» на телефоне: выбор группировки — отдельной строкой под заголовком и меткой «обновлено»:
     в одну строку он выталкивал метку за край экрана на 390 px (OPSP-37). */
  #agents .sec-head { flex-wrap: wrap; }
  #agents .sec-head .oq-lanes { order: 3; flex-basis: 100%; max-width: 100%; }
  .jump-list { left: 16px; right: 16px; min-width: 0; }
  dialog.sheet { inset: 0; width: 100%; height: 100%; height: 100dvh; max-height: none; margin: 0; border: 0; border-radius: 0; padding: env(safe-area-inset-top, 0px) 0 env(safe-area-inset-bottom, 0px); }
}
@media (max-width: 520px) {
  .g-label { flex-basis: 140px; width: 140px; }
  .hb { grid-template-columns: minmax(0, 110px) 1fr auto; }
  .agents li { grid-template-columns: 1fr; gap: 2px; }
  .cmd pre { padding-right: 12px; padding-top: 40px; }
  .opt { width: 100%; }
  /* Кнопки формы — короткие метки: в строку с переносом, а не каждая на всю ширину. */
  .compose .opt { width: auto; }
  .compose-group legend { width: 100%; margin-bottom: 2px; }
  .compose-send { width: 100%; margin-left: 0; }
  .oqf-chips { flex-direction: column; }
  .oqf-chip { width: 100%; }
  .oqf-chip .oqf-name { flex: 1; }
}
@media (prefers-reduced-motion: reduce) { .bar > span, details.rep-card > summary h3::before { transition: none; } }
@media (max-width: 640px) {
  .item { padding: 10px 11px; gap: 8px; }
  .item-head-top .mini-group { margin-left: auto; }
  .item-head-bottom { align-items: flex-start; }
}`
