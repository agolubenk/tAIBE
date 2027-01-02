/**
 * Стили страницы /queue: тема, раскладка, шапка, карточки, меню, форма «Поставить задачу» и вложения.
 */
export const PAGE_CSS_BASE = `/* Layout: заголовок, «Ход работ» (показатели, графики, Гант, роадмап, отчёт), данные — инструкция, сводка, разделы
   по типу действия. Уже 1400 px — одна колонка до 880 px, отчёты выше данных; шире — отчёты слева, данные справа. */
:root {
  --bg: #f3f5f8;
  --surface: #ffffff;
  --ink: #18212c;
  --muted: #5a6574;
  --line: #dde2ea;
  --accent: #2c55c4;
  --accent-soft: #e6ecfb;
  --done: #2f7d57;
  --done-soft: #e3f2ea;
  --deploy: #9a5a0c;
  --deploy-soft: #fbefdc;
  --ssh: #116a72;
  --ssh-soft: #dff1f2;
  --warn: #a23b3b;
  --code-bg: #f0f2f6;
  /* графики: категориальные слоты и статусы проверены validate_palette.js (light/dark) */
  --c1: #2a78d6; --c2: #eb6834; --c3: #1baf7a; --c4: #eda100; --c5: #6250d6;
  /* --c6 — общий цвет продуктовых блоков (направления из базы): блоки различает подпись, не оттенок */
  --c6: #e87ba4;
  --late: #e34948; --st-good: #0ca30c; --st-warn: #fab219; --st-crit: #d03b3b; --st-none: #c3c2b7;
  --font-display: "Unbounded", "Onest", system-ui, sans-serif;
  --font-body: "Onest", system-ui, -apple-system, "Segoe UI", sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0f1319; --surface: #161c24; --ink: #e5e9ef; --muted: #9aa5b4; --line: #29313c;
    --accent: #86a6ff; --accent-soft: #1d2a48; --done: #6cc596; --done-soft: #17301f;
    --deploy: #f0b462; --deploy-soft: #3a2a12; --ssh: #6fd0d6; --ssh-soft: #12302f; --warn: #f08a8a; --code-bg: #1d242e;
    --c1: #3987e5; --c2: #d95926; --c3: #199e70; --c4: #c98500; --c5: #9085e9; --c6: #d55181; --late: #e66767; --st-none: #4b5563;
    color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --bg: #0f1319; --surface: #161c24; --ink: #e5e9ef; --muted: #9aa5b4; --line: #29313c;
  --accent: #86a6ff; --accent-soft: #1d2a48; --done: #6cc596; --done-soft: #17301f;
  --deploy: #f0b462; --deploy-soft: #3a2a12; --ssh: #6fd0d6; --ssh-soft: #12302f; --warn: #f08a8a; --code-bg: #1d242e;
    --c1: #3987e5; --c2: #d95926; --c3: #199e70; --c4: #c98500; --c5: #9085e9; --c6: #d55181; --late: #e66767; --st-none: #4b5563;
  color-scheme: dark;
}
* { box-sizing: border-box; }
body { background: var(--bg); color: var(--ink); font-family: var(--font-body); font-size: 15px; line-height: 1.55; }
.wrap { max-width: 880px; margin: 0 auto; padding-inline: 16px; padding-top: 28px; display: grid; gap: 28px; container: page / inline-size; }
header { display: grid; gap: 14px; }
/* Раскладка. Две колонки включает ширина .wrap (@container page), а не окна: окно от 1400 px даёт внутри ≥ 1353 px
   (с классической полосой прокрутки), а бот на время скриншотов сужает .wrap до 1260 (внутри 1228; frame-scripts.mjs,
   setShotLayout) — карточки снимаются в одну колонку. Без @container .wrap не расширяется: одна колонка, как раньше.
   Нижний отступ страницы — внутри колонки данных: .cols доходит до низа, и липкая колонка не уезжает вверх. */
.cols { display: grid; grid-template-columns: minmax(0, 1fr); gap: 28px; }
.col-reports, .col-data { min-width: 0; }
.col-data { display: grid; grid-template-columns: minmax(0, 1fr); gap: 28px; align-content: start; padding-bottom: 64px; }
/* Длинное слово (ссылка в заметке агента) не раздвигает колонку: на 393 px страница уезжала вбок (QA, 23.10). */
.col-data > * { min-width: 0; }
@supports (container-type: inline-size) { @media (min-width: 1400px) { .wrap { max-width: 1880px; } } }
@container page (min-width: 1300px) {
  .cols { grid-template-columns: minmax(0, 4fr) minmax(0, 3fr); column-gap: 24px; align-items: start; }
  /* Шапка липкая и здесь; колонка отчётов прилипает под ней (--bar-h — высота шапки, считает скрипт). */
  .head-bar { position: sticky; top: 0; }
  /* --rep-hidden — сколько колонки вверху страницы уходит под край окна (её сдвигает заголовок); считает скрипт */
  .col-reports {
    position: sticky; top: calc(16px + var(--bar-h, 0px)); height: calc(100vh - 32px - var(--bar-h, 0px)); height: calc(100dvh - 32px - var(--bar-h, 0px));
    overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable;
    padding: 2px 12px calc(16px + var(--rep-hidden, 0px)) 2px; border-radius: 8px;
  }
  .col-reports:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
}
/* «К пунктам очереди» — первая остановка Tab, видна только в фокусе: мимо графиков и открытого отчёта к данным */
.skip { position: fixed; top: 8px; left: 16px; z-index: 30; max-width: calc(100vw - 32px); padding: 8px 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--accent); font-weight: 600; text-decoration: none; transform: translateY(-200%); }
.skip:focus { transform: none; outline: 2px solid var(--accent); outline-offset: 2px; }
h1 { font-family: var(--font-display); font-weight: 600; font-size: clamp(22px, 4vw, 30px); line-height: 1.2; margin: 0; text-wrap: balance; letter-spacing: -0.01em; }
.lede { margin: 0; color: var(--muted); max-width: 66ch; }
.howto { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; display: grid; gap: 8px; }
.howto[hidden] { display: none; }
.howto h2 { font-size: 15px; margin: 0; }
.howto ol { margin: 0; padding-left: 20px; display: grid; gap: 4px; max-width: 72ch; }
.howto a { overflow-wrap: anywhere; }
/* «Как пользоваться» — на всю ширину колонки данных (просьба владельца 21.10). */
.data-head .howto ol { max-width: none; }
.howto-d > summary { display: flex; align-items: center; gap: 8px; cursor: pointer; list-style: none; width: fit-content; border-radius: 4px; }
.howto-d > summary::-webkit-details-marker { display: none; }
.howto-d > summary::before { content: ""; flex: none; width: 6px; height: 6px; border: solid var(--muted); border-width: 0 2px 2px 0; transform: rotate(-45deg); }
.howto-d[open] > summary::before { transform: translateY(-2px) rotate(45deg); }
.howto-d > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
.howto-d > ol, .howto-d > .legend { margin-top: 8px; }
/* Шапка: «Поставить задачу», переходы к разделам очереди и «Хода работ» с числами, «К решениям ↓» (до 1400 px),
   «Отчёты» (телефон) и тема. Липкая до 1400 px окна и в две колонки (@container выше); бот снимает карточки в
   1260 px при окне 1400 — там шапка не липнет и на кадр не ложится. --bar-h — её высота, считает скрипт. */
html { scroll-padding-top: calc(env(safe-area-inset-top, 0px) + var(--bar-h, 0px) + 8px); }
/* Якорь прокрутки ставит скрипт (keepAnchor, просьба владельца 15.11): браузерный держит верхний видимый узел, а не
   карточку под курсором, и вместе со скриптом сдвигал бы страницу дважды. */
html { overflow-anchor: none; }
.head-bar { z-index: 15; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: -16px -16px 0; padding: 8px 16px; background: var(--bg); border-bottom: 1px solid var(--line); }
.hb-nav { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.hb-btn { font: inherit; font-size: 14px; display: inline-flex; align-items: center; gap: 6px; min-height: 40px; padding: 0 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink); cursor: pointer; text-decoration: none; white-space: nowrap; }
.hb-btn:hover { border-color: var(--accent); }
.hb-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
/* Текст — цвет фона страницы: в светлой теме светлый на синем (6:1), в тёмной — тёмный на голубом (7,8:1); белый на
   голубом тёмной темы давал 2,3:1. */
.hb-compose { background: var(--accent); border-color: var(--accent); color: var(--bg); font-weight: 600; }
.hb-compose:hover { border-color: var(--ink); }
/* В закрытой форме остался текст — точка на кнопке (черновик живёт в sessionStorage вкладки). */
.hb-compose[data-draft="1"]::after { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
#reports-dlg .card, #reports-dlg #kpis { scroll-margin-top: 64px; }
.hb-theme { margin-left: auto; }
.hb-waiting[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.hb-ico, .hb-reports, .hb-to-dec { display: none; }
.hb-ico { flex: none; }
.jump { position: relative; }
.jump > summary { list-style: none; }
.jump > summary::-webkit-details-marker { display: none; }
.jump > summary::after { content: ""; width: 6px; height: 6px; margin-left: 2px; border: solid var(--muted); border-width: 0 2px 2px 0; transform: translateY(-2px) rotate(45deg); }
.jump[open] > summary::after { transform: translateY(1px) rotate(-135deg); }
.jump-n { min-width: 22px; padding: 1px 7px; border-radius: 10px; background: var(--accent-soft); color: var(--accent); font-size: 12px; font-weight: 700; text-align: center; font-variant-numeric: tabular-nums; }
.jump-n.zero { background: var(--done-soft); color: var(--done); }
.jump-n.stale { background: transparent; color: var(--muted); box-shadow: inset 0 0 0 1px var(--line); }
.jump-list { position: absolute; top: calc(100% + 6px); left: 0; z-index: 25; min-width: 280px; max-width: calc(100vw - 32px); max-height: min(70vh, 560px); overflow-y: auto; margin: 0; padding: 6px; list-style: none; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 8px 28px rgba(0, 0, 0, .16); }
.jump-list a { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; padding: 9px 10px; border-radius: 6px; color: var(--ink); text-decoration: none; font-size: 14px; }
.jump-list a:hover, .jump-list a:focus-visible { background: var(--accent-soft); color: var(--accent); outline-offset: -2px; }
.jump-c { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.jump-c.hot { color: var(--warn); font-weight: 600; }
/* Телефон: «Одной очередью» и «Тема» — строками меню «Очередь», их места в шапке у «Роли» и «Памятки» (OPS-82). */
.jump-phone { display: none; }
.jump-phone.jump-sep { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--line); }
.jump-act { display: block; width: 100%; min-height: 40px; padding: 9px 10px; border: 0; border-radius: 6px; background: none; color: var(--ink); font: inherit; font-size: 14px; text-align: left; cursor: pointer; }
.jump-act:hover, .jump-act:focus-visible { background: var(--accent-soft); color: var(--accent); outline-offset: -2px; }
/* Окна шапки: форма «Поставить задачу» и (на телефоне) «Отчёты». Esc и ✕ закрывают, фокус внутри (showModal). */
dialog.sheet { width: min(760px, calc(100vw - 32px)); max-width: none; max-height: calc(100dvh - 48px); margin: 24px auto auto; padding: 0; overflow: auto; overscroll-behavior: contain; border: 1px solid var(--line); border-radius: 12px; background: var(--bg); color: var(--ink); box-shadow: 0 18px 60px rgba(0, 0, 0, .28); }
dialog.sheet::backdrop { background: rgba(15, 19, 25, .45); }
.sheet-head { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 6px 6px 16px; background: var(--surface); border-bottom: 1px solid var(--line); }
.sheet-head h2 { margin: 0; font-size: 17px; }
.sheet-close { flex: none; width: 44px; height: 44px; border: 0; border-radius: 8px; background: none; color: var(--muted); font: inherit; font-size: 20px; line-height: 1; cursor: pointer; }
.sheet-close:hover { background: var(--code-bg); color: var(--ink); }
.sheet-close:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.sheet-body { padding: 14px 16px 18px; }
dialog.sheet .compose { background: var(--surface); }
/* «Ждёт вас снова»: владелец ответил, а сессия после ответа снова ждёт его (правило — open-rule.ts консоли). */
.item.is-again { border-color: var(--warn); }
.chip-again { background: transparent; color: var(--warn); box-shadow: inset 0 0 0 1px var(--warn); font-weight: 600; }
/* Автопередача входящих сессии (server/queue/relay.ts): жива ли и кому что передано. */
.relay-note { margin: 0; font-size: 13px; color: var(--done); max-width: 72ch; }
.relay-note.warn { color: var(--warn); }
.relay-st { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
.relay-st.warn, .relay-st .warn { color: var(--warn); }
.relay-st code { font-family: var(--font-mono); font-size: 12px; }
.relay-st .copy { margin-left: 6px; }
.holder-st { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
.holder-st.warn { color: var(--warn); }
.legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 13px; color: var(--muted); }
.status-row { display: flex; flex-wrap: wrap; gap: 10px 18px; align-items: center; font-size: 13px; color: var(--muted); }
.mode { display: inline-flex; align-items: center; gap: 6px; }
.mode::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
.mode[data-mode="shared"]::before { background: var(--done); }
.mode[data-mode="local"]::before { background: var(--deploy); }
.progress { display: grid; gap: 6px; }
.bar { height: 6px; background: var(--line); border-radius: 3px; overflow: hidden; }
.bar > span { display: block; height: 100%; width: 0; background: var(--done); transition: width .3s ease; }
.progress-label { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
.toolbar { display: flex; gap: 10px; flex-wrap: wrap; }
.toggle { font: inherit; font-size: 13px; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 5px 10px; cursor: pointer; }
.toggle[aria-pressed="true"] { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.sec-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
h2.sec { font-size: 18px; font-weight: 700; margin: 0; }
.sec-count { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.sec-note { margin: 0; color: var(--muted); font-size: 14px; max-width: 72ch; }
.item { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
.item.is-done { background: transparent; }
.item.is-done:not(.is-melting) .item-body { display: none; }
body.hide-done .item.is-done:not(.is-melting) { display: none; }
/* Пункты с scheduledAt в будущем: в обычной очереди скрыты, видны только в режиме «Показать ожидающие». */
body:not(.show-waiting) .item.is-waiting:not(.is-target) { display: none; }
/* Отложить пункт (Q-51): кнопка «Отложить» с выбором периода и возврат в очередь досрочно. */
.snooze { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
.snooze-more summary { display: inline-block; font-size: 13px; color: var(--muted); cursor: pointer; padding: 3px 9px; border: 1px solid var(--line); border-radius: 6px; list-style: none; }
.snooze-more summary::-webkit-details-marker { display: none; }
.snooze-opts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.snooze-set, .snooze-clear { font: inherit; font-size: 12px; padding: 4px 9px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--ink); cursor: pointer; }
.snooze-set:hover, .snooze-clear:hover { border-color: var(--accent); color: var(--accent); }
.snooze-until { font-size: 12px; color: var(--muted); }
body.hide-done .item.is-waiting.is-done:not(.is-melting):not(.is-target) { display: none; }
/* Таяние ответа (просьба владельца 15.11): пункт, на который владелец ответил на этой странице, 10 с остаётся на месте
   раскрытым — ответ можно поменять — и медленно тает. Курсор на карточке (или фокус клавиатуры в ней) — таяние стоит и
   карточка снова плотная; ушли — 10 с заново. Конец анимации убирает пункт (animationend → endMelt). «Показать
   выполненные» — пункт не тает (oq-melt-keep: та же длина, без смены вида) и после 10 с уходит к выполненным. */
@keyframes oq-melt { 0% { opacity: 1; filter: none; } 55% { opacity: .6; filter: saturate(.7); } 100% { opacity: 0; filter: saturate(0) blur(1.5px); } }
@keyframes oq-melt-flat { from { opacity: 1; } to { opacity: 0; } }
@keyframes oq-melt-keep { from { opacity: 1; } to { opacity: 1; } }
.item.is-melting { animation: oq-melt 10s cubic-bezier(.45, 0, .85, .55) forwards; }
body:not(.hide-done) .item.is-melting { animation-name: oq-melt-keep; }
/* !important — пауза сильнее правил вида выше и ниже (oq-melt-keep, oq-melt-flat): иначе их специфичность её перебьёт. */
.item.is-melting:has(:focus-visible) { animation: none !important; }
@media (hover: hover) { .item.is-melting:hover { animation: none !important; } }
/* Касание (наведения нет): тап по тающей карточке держит её, тап вне карточки отпускает — 10 с заново (линза coord #337). */
.item.is-melting.is-held { animation: none !important; }
@media (prefers-reduced-motion: reduce) { body.hide-done .item.is-melting { animation-name: oq-melt-flat; } }
/* Пока тает, высота карточки та же, что до ответа: ответ виден по нажатому варианту или галочке, строки «✓ …» и
   «Изменить ответ» появятся после таяния (правила .item.is-done:not(.is-melting) ниже). Подсказка — в строке «Сохранено»:
   её высота — строка и до ответа (min-height 1lh). Генерируемый текст не попадает в textContent, и бот очереди не
   перескажет подсказку в Telegram. */
body.hide-done .item.is-melting .saved:not(:empty)::after { content: " · уберётся — наведите курсор, чтобы поменять ответ"; }
body.hide-done .item.is-melting .saved:empty::after { content: "Уберётся — наведите курсор, чтобы поменять ответ"; }
.melt-left { font-size: 11.5px; font-variant-numeric: tabular-nums; padding: 3px 6px; border-radius: 4px; background: var(--deploy-soft); color: var(--deploy); white-space: nowrap; }
/* Переход по ссылке «#item=<id>» (колонка «Связь» на /deploys): пункт выделен и раскрыт, даже если выполнен. */
.item.is-target { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
/* Агент обновил пункт (version/updatedAt вырос с последнего просмотра владельцем): метка и рамка, пока не откроют. */
.item.is-updated { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
.chip-updated { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.mini-btn.hist-btn { text-decoration: none; }
.hist-ev { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; margin: 8px 0; background: var(--surface); }
.hist-ev > summary { cursor: pointer; display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: baseline; }
.hist-ev .hist-at { font-weight: 600; }
.hist-ev .hist-actor { color: var(--muted); font-size: 12px; }
.hist-ev .hist-keys { color: var(--muted); font-size: 12px; margin-top: 4px; }
.hist-ev .hist-snap { margin-top: 8px; display: grid; gap: 6px; }
.hist-ev .hist-snap .hist-title { font-weight: 600; }
.hist-ev .hist-snap pre { margin: 0; background: var(--code-bg); border-radius: 6px; padding: 8px 10px; overflow-x: auto; font-family: var(--font-mono); font-size: 12px; line-height: 1.45; white-space: pre-wrap; }
.hist-more { font: inherit; font-size: 13px; margin: 8px 0; padding: 6px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink); cursor: pointer; }
.hist-more:hover { border-color: var(--accent); }
.hist-note { margin: 0 0 8px; color: var(--muted); font-size: 13px; }
/* Мини-группа у карточки: id пункта и ссылки на него. */
.mini-group { display: inline-flex; align-items: center; flex: none; max-width: 100%; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; background: var(--surface); }
.mini-id { font-family: var(--font-mono); font-size: 11px; color: var(--muted); padding: 3px 6px; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: var(--code-bg); border-right: 1px solid var(--line); }
.mini-btn { font: inherit; font-size: 11px; color: var(--muted); background: none; border: 0; border-left: 1px solid var(--line); padding: 4px 7px; cursor: pointer; min-height: 26px; text-decoration: none; display: inline-flex; align-items: center; }
.mini-btn:first-of-type { border-left: 0; }
.mini-btn:hover, .mini-btn:focus-visible { color: var(--accent); background: var(--accent-soft); }
.mini-btn.ok { color: var(--done); }
/* Режим уточнения: задача остаётся открытой, сообщение уходит агенту. */
.done-line { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.clarify-toggle { font: inherit; font-size: 12px; display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--muted); cursor: pointer; }
.clarify-toggle::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--line); }
.clarify-toggle[aria-checked="true"] { border-color: var(--deploy); color: var(--deploy); background: var(--deploy-soft); font-weight: 600; }
.clarify-toggle[aria-checked="true"]::before { background: var(--deploy); }
.clarify-toggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.item.is-done .clarify-toggle { display: none; }
.item.is-clarify { border-color: var(--deploy); box-shadow: 0 0 0 2px var(--deploy-soft); }
.chip-clarify { background: var(--deploy-soft); color: var(--deploy); font-weight: 600; }
.clarify-status { display: none; font-size: 13px; color: var(--deploy); }
.clarify-status.on { display: block; }
.clarify-status.work { color: var(--accent); }
/* «Ознакомился»: агент ответил на уточнение — метка зелёная, клик закрывает текущее уточнение и кладёт его в историю. */
.clarify-toggle.is-ack { border-color: var(--done); color: var(--done); background: var(--done-soft); }
.clarify-toggle.is-ack::before { background: var(--done); }
.clarify-thread { display: grid; gap: 8px; }
.clarify-current { border-left: 3px solid var(--deploy); padding: 4px 0 4px 10px; display: grid; gap: 6px; }
.clarify-qa { display: grid; gap: 4px; }
.clarify-qa + .clarify-qa { border-left: 2px solid var(--line); padding-left: 10px; }
.clarify-qa.clarify-answer { border-left: 2px solid var(--done); padding-left: 10px; }
.clarify-who { font-size: 11px; font-weight: 700; letter-spacing: .02em; text-transform: uppercase; color: var(--muted); }
.clarify-qa.clarify-question .clarify-who { color: var(--deploy); }
.clarify-qa.clarify-answer .clarify-who { color: var(--done); }
.clarify-text { font-size: 13px; line-height: 1.45; overflow-wrap: anywhere; }
.clarify-text p { margin: 0; }
.clarify-text ul, .clarify-text ol { margin: 0; padding-left: 18px; display: grid; gap: 2px; }
.clarify-text pre { margin: 4px 0 0; padding: 6px 8px; border-radius: 6px; background: var(--code-bg); overflow-x: auto; font-family: var(--font-mono); font-size: 12px; white-space: pre-wrap; }
.clarify-wait { font-size: 12.5px; color: var(--deploy); }
.clarify-log { border: 1px solid var(--line); border-radius: 8px; padding: 6px 10px; background: var(--surface); }
.clarify-log > summary { cursor: pointer; font-size: 12.5px; color: var(--muted); }
.clarify-log-body { display: grid; gap: 8px; margin-top: 8px; }
.clarify-log-entry { border-top: 1px solid var(--line); padding-top: 8px; display: grid; gap: 6px; }
.clarify-log-entry:first-child { border-top: 0; padding-top: 0; }
/* Сохранение в памятки: кнопка в шапке раздела и окно выбора пунктов. */
.sec-memo { font: inherit; font-size: 12px; color: var(--accent); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 4px 9px; cursor: pointer; white-space: nowrap; }
.sec-memo:hover, .sec-memo:focus-visible { border-color: var(--accent); background: var(--accent-soft); }
.sec-head .sec-memo { margin-left: auto; }
.memo-pick-list { display: grid; gap: 6px; max-height: 220px; overflow: auto; }
.memo-pick { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; line-height: 1.35; cursor: pointer; }
.memo-pick input { margin-top: 2px; }
.memo-pick small { color: var(--muted); font-size: 11.5px; }
/* Тост о ответе/уточнении в очереди со ссылкой на карточку. */
.oq-toasts { position: fixed; right: 16px; bottom: calc(16px + env(safe-area-inset-bottom, 0px)); z-index: 40; display: grid; gap: 8px; max-width: min(360px, calc(100vw - 32px)); }
.oq-toast { background: var(--surface); border: 1px solid var(--accent); border-left: 3px solid var(--accent); border-radius: 10px; padding: 10px 12px; box-shadow: 0 8px 28px rgba(0,0,0,.18); font-size: 13px; display: grid; gap: 4px; }
.oq-toast a { color: var(--accent); font-weight: 600; }
.oq-toast button { justify-self: start; font: inherit; font-size: 12px; background: none; border: 0; color: var(--muted); cursor: pointer; padding: 0; }
body.hide-done .item.is-target.is-done { display: grid; }
.item.is-target.is-done .item-body { display: grid; }
.item-head { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.item-head-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; }
.item-head-top .chips { flex: 1 1 auto; min-width: 0; }
.item-head-top .mini-group { margin-left: auto; }
.item-head-bottom { justify-content: space-between; }
.item-meta-left { display: flex; align-items: center; gap: 6px; min-width: 0; }
.item-meta-left .item-product { margin-left: 0; }
.item-head-bottom .chips-source { margin-left: auto; }
/* Вид пункта — метка раздела в шапке карточки, всегда: «На сервере», «Проверить руками» и т.д. */
.item-kind { display: inline-block; flex: none; font-size: 12px; font-weight: 600; line-height: 1; padding: 3px 7px; border: 1px solid var(--line); border-radius: 4px; color: var(--muted); }
.item[data-kind="decision"] .item-kind { border-color: var(--accent); color: var(--accent); }
.chip-decision { display: none; }
.item-title { font-weight: 600; margin: 0; font-size: 15px; }
.item.is-done .item-title { color: var(--muted); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { font-size: 11.5px; line-height: 1; padding: 3px 6px; border-radius: 4px; background: var(--code-bg); color: var(--muted); white-space: nowrap; }
.chip-decision { background: var(--accent-soft); color: var(--accent); }
.chip-deploy { background: var(--deploy-soft); color: var(--deploy); }
.chip-ssh { background: var(--ssh-soft); color: var(--ssh); }
.chip-wait { background: transparent; border: 1px dashed var(--line); }
.chip-done { background: var(--done-soft); color: var(--done); }
.chip-dep { background: var(--deploy-soft); color: var(--deploy); font-weight: 600; text-decoration: none; }
.chip-dep:hover { text-decoration: underline; }
.deps { display: inline-flex; flex-wrap: wrap; gap: 6px; }
.item.is-blocked { opacity: .64; }
.item.is-blocked .answer { pointer-events: none; }
.item.is-blocked .answer .cb, .item.is-blocked .answer .field, .item.is-blocked .answer .opt, .item.is-blocked .answer .gopt, .item.is-blocked .answer .reopen, .item.is-blocked .answer .oq-merge { cursor: not-allowed; }
.item-body { display: grid; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.item-body p { margin: 0; max-width: 74ch; }
.item-body ol, .item-body ul { margin: 0; padding-left: 20px; display: grid; gap: 4px; }
/* Снимок состояния пункта (state) и шаги (steps): таблица «ключ → значение» и список с прогрессом. */
.state { border: 1px solid var(--line); border-radius: 10px; background: var(--surface); overflow: hidden; }
.state-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 6px 10px; font-size: 12px; color: var(--muted); border-bottom: 1px solid var(--line); } .state-head b { color: var(--ink); font-weight: 600; }
.state-row { display: grid; grid-template-columns: minmax(80px, 150px) minmax(0, 1fr); gap: 10px; padding: 7px 10px; border-top: 1px solid var(--line); } .state-row:first-child { border-top: 0; }
.state-k { font-size: 13px; color: var(--muted); } .state-v { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; min-width: 0; }
.state-val { font-weight: 600; } .state-val.ok { color: var(--done); } .state-val.warn { color: var(--deploy); } .state-val.bad { color: var(--warn); }
.state-hint { font-size: 12.5px; color: var(--muted); } .state.is-stale .state-rows { opacity: .55; }
.state-stale { color: var(--deploy); border: 1px solid var(--deploy); border-radius: 999px; padding: 0 6px; margin-left: 4px; font-size: 11.5px; } .steps { border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; display: grid; gap: 6px; }
.steps-head { display: flex; justify-content: space-between; gap: 10px; font-size: 12px; color: var(--muted); } .steps-head b { color: var(--ink); font-weight: 600; } .steps .bar { height: 4px; border-radius: 99px; background: var(--line); overflow: hidden; } .steps .bar i { display: block; height: 100%; background: var(--done); }
.steps ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 5px; } .steps li { display: grid; grid-template-columns: 18px minmax(0, 1fr); gap: 8px; align-items: start; font-size: 14px; }
.steps .box { width: 15px; height: 15px; margin-top: 3px; border: 1.5px solid var(--line); border-radius: 4px; display: grid; place-items: center; font-size: 11px; color: transparent; } .steps li.done .box { background: var(--done); border-color: var(--done); color: var(--surface); } .steps li.done .txt { color: var(--muted); text-decoration: line-through; }
@media (max-width: 520px) { .state-row { grid-template-columns: 1fr; gap: 2px; } }
.rec strong { color: var(--accent); }
a { color: var(--accent); }
a:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
code { font-family: var(--font-mono); font-size: 13px; background: var(--code-bg); padding: 1px 5px; border-radius: 4px; overflow-wrap: anywhere; }
.cmd { position: relative; min-width: 0; }
.cmd pre { margin: 0; background: var(--code-bg); border-radius: 6px; padding: 10px 12px; padding-right: 104px; overflow-x: auto; font-family: var(--font-mono); font-size: 12.5px; line-height: 1.5; }
.cmd pre code { background: none; padding: 0; font-size: inherit; overflow-wrap: normal; }
.copy { font: inherit; font-size: 12px; color: var(--accent); background: var(--surface); border: 1px solid var(--line); border-radius: 5px; padding: 3px 8px; cursor: pointer; }
.cmd .copy { position: absolute; top: 8px; right: 8px; }
.copy.ok { color: var(--done); border-color: var(--done); }
.answer { border-top: 1px dashed var(--line); padding-top: 10px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; }
.answer-label { font-size: 13px; font-weight: 600; color: var(--muted); }
.options { display: flex; flex-wrap: wrap; gap: 8px; }
.grill-form { display: grid; gap: 10px; }
.grill-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.grill-progress { font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
.gq { border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; display: grid; gap: 8px; transition: border-color .15s ease; }
.gq.is-answered { border-color: var(--line); }
.gq.is-missing { border-color: var(--warn); }
.gq.is-conflict { border-color: var(--deploy); }
.gq-head { display: flex; align-items: start; justify-content: space-between; gap: 8px; }
.gq-title { font-weight: 600; font-size: 14px; }
.gq-mark { flex: none; font-size: 12px; color: var(--muted); }
.gq.is-answered .gq-mark { color: var(--done); }
.gq-hint { font-size: 12.5px; color: var(--muted); }
.gq-custom { display: grid; gap: 4px; font-size: 12.5px; color: var(--muted); }
.gq-custom[hidden] { display: none; }
.gopts { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; }
.grill-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.grill-conflicts { border-left: 3px solid var(--deploy); padding: 6px 10px; font-size: 13px; background: var(--surface); border-radius: 0 8px 8px 0; }
.grill-conflicts ul { margin: 4px 0 0; padding-left: 18px; }
.grill-conflicts[hidden] { display: none; }
.gconfirm, .gdone { font: inherit; font-size: 13px; font-weight: 600; color: #fff; background: var(--accent); border: 0; border-radius: 8px; padding: 7px 12px; cursor: pointer; min-height: 44px; }
.gconfirm[disabled] { opacity: .45; cursor: not-allowed; }
.gedit { font: inherit; font-size: 13px; color: var(--accent); background: none; border: 0; padding: 8px 0; cursor: pointer; text-decoration: underline; min-height: 44px; }
.grill-copy { font: inherit; font-size: 13px; color: var(--accent); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 7px 12px; cursor: pointer; min-height: 44px; }
.grill-copy.ok { color: var(--done); border-color: var(--done); }
.grill-msg { font-size: 12.5px; color: var(--muted); }
.grill-result { display: grid; gap: 10px; }
.grill-summary { display: grid; gap: 6px; }
.grill-summary-title { font-weight: 600; font-size: 13px; color: var(--muted); }
.grill-list { margin: 0; padding-left: 18px; display: grid; gap: 4px; font-size: 13.5px; }
.gq-k { color: var(--muted); }
.gq-v { font-weight: 600; }
.gq-hint.gq-opt-hint { display: block; margin-top: 2px; }
.grill-assess { border-left: 3px solid var(--line); padding: 6px 10px; font-size: 13px; }
.grill-assess.grill-ok { border-left-color: var(--done); }
.grill-assess.grill-warn { border-left-color: var(--deploy); }
.grill-assess ul { margin: 6px 0 0; padding-left: 18px; }
.grill-assess-meta { margin-top: 4px; font-size: 12px; color: var(--muted); }
.grill-checking { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); }
.grill-spinner { width: 14px; height: 14px; border: 2px solid var(--line); border-top-color: var(--accent); border-radius: 50%; display: inline-block; animation: grill-spin .8s linear infinite; }
@keyframes grill-spin { to { transform: rotate(360deg); } }
.opt, .gopt { font: inherit; font-size: 14px; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 7px 12px; cursor: pointer; text-align: left; display: grid; gap: 2px; max-width: 100%; }
.opt small, .gopt small { color: var(--muted); font-size: 12px; }
.opt[aria-pressed="true"], .gopt[aria-pressed="true"], .gopt[aria-checked="true"] { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
.opt[aria-pressed="true"] small, .gopt[aria-pressed="true"] small, .gopt[aria-checked="true"] small { color: var(--accent); }
.gopt { width: 100%; min-height: 44px; }
.gopt-custom { border-style: dashed; }
.gopt-custom span { font-weight: 600; }
.done-row { display: flex; align-items: center; gap: 8px; font-size: 14px; cursor: pointer; width: fit-content; }
.done-row input { width: 18px; height: 18px; accent-color: var(--done); margin: 0; cursor: pointer; }
.field { font: inherit; font-size: 14px; width: 100%; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 7px 10px; }
textarea.field { min-height: 84px; font-family: var(--font-mono); font-size: 12.5px; resize: vertical; }
.field::placeholder { color: var(--muted); }
.dates { display: flex; flex-wrap: wrap; gap: 8px 14px; align-items: end; margin: 0; padding: 0; border: 0; min-width: 0; }
.dates legend { padding: 0; font-size: 13px; font-weight: 600; color: var(--muted); margin-bottom: 2px; }
.date-field { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--muted); }
.date-input { font: inherit; font-size: 14px; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 6px 8px; min-height: 44px; }
.date-presets { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.date-preset { font: inherit; font-size: 12px; color: var(--accent); background: transparent; border: 1px solid var(--line); border-radius: 6px; padding: 4px 8px; min-height: 32px; cursor: pointer; }
.date-preset:hover { border-color: var(--accent); }
.date-err { width: 100%; font-size: 12px; color: var(--warn); }
.date-err:empty { display: none; }
.protos { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.proto-btn { font: inherit; font-size: 13px; display: inline-flex; align-items: center; gap: 6px; color: var(--accent); background: var(--accent-soft); border: 1px solid var(--line); border-radius: 8px; padding: 7px 12px; cursor: pointer; text-align: left; max-width: 100%; text-decoration: none; }
.proto-btn:hover { border-color: var(--accent); }
.proto-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.proto-btn svg { flex: none; }
.proto-btn span { overflow-wrap: anywhere; }
dialog.proto-dlg { width: min(1100px, calc(100vw - 24px)); height: min(820px, calc(100dvh - 24px)); max-width: none; max-height: none; margin: auto; padding: 0; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); color: var(--ink); overflow: hidden; }
dialog.proto-dlg[open] { display: grid; grid-template-rows: auto minmax(0, 1fr); }
dialog.proto-dlg::backdrop { background: rgba(15, 19, 25, .55); }
.proto-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--line); }
.proto-head h3 { margin: 0; font-size: 15px; overflow-wrap: anywhere; }
.proto-head-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.proto-close, .proto-open { font: inherit; font-size: 13px; color: var(--accent); background: none; border: 1px solid var(--line); border-radius: 6px; padding: 4px 10px; cursor: pointer; text-decoration: none; min-height: 36px; display: inline-flex; align-items: center; }
.proto-open:hover, .proto-close:hover { border-color: var(--accent); }
.proto-frame { width: 100%; height: 100%; border: 0; background: #fff; }
@media (max-width: 600px) { dialog.proto-dlg { width: 100vw; height: 100dvh; border: 0; border-radius: 0; } }
@media (max-width: 600px) {
  .field, .date-input, .gcustom { font-size: 16px; }
  .grill-actions { position: sticky; bottom: 6px; z-index: 1; padding: 8px 0; background: var(--surface); }
  .gopts { grid-template-columns: 1fr; }
}
/* Форма «Поставить задачу» — окно из шапки, пишет во «Входящие» (тот же поток, что пересылка боту). */
.compose { display: grid; gap: 10px; padding: 14px 16px 18px; }
.compose textarea.field { font-family: var(--font-body); font-size: 15px; min-height: 120px; }
.compose-row { display: flex; flex-wrap: wrap; gap: 8px 14px; align-items: center; }
.compose-group { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; border: 0; margin: 0; padding: 0; min-width: 0; }
.compose-group legend { float: left; font-size: 12px; color: var(--muted); margin-right: 2px; padding: 0; }
.compose .opt { padding: 4px 10px; font-size: 13px; }
.compose-send { font: inherit; font-size: 14px; font-weight: 600; color: var(--bg); background: var(--accent); border: 0; border-radius: 8px; padding: 8px 16px; cursor: pointer; margin-left: auto; }
.compose-send:disabled { opacity: 0.5; cursor: default; }
.compose-send:focus-visible, .compose .opt:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.compose-status { margin: 0; font-size: 13px; color: var(--muted); min-height: 1em; }
.compose-status.ok { color: var(--done); }
.compose-status.err { color: var(--warn); }
.compose-status code { font-family: var(--font-mono); font-size: 12px; }
.compose-status .copy { margin-left: 6px; }
/* Итог прошлой задачи остаётся, пока пишется следующая (номер и «Копировать» не пропадают с первым символом). */
.compose-status.prev { opacity: .65; }
/* Горячие клавиши формы — подсказка под кнопками; на сенсорном экране без мыши клавиатуры нет — не показываем. */
.compose-keys { margin: 0; font-size: 12px; color: var(--muted); line-height: 1.7; }
.compose-keys kbd { font-family: var(--font-mono); font-size: 11px; padding: 1px 5px; border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 4px; background: var(--bg); color: var(--ink); }
@media (hover: none) and (pointer: coarse) { .compose-keys { display: none; } }
/* Вложения (page-files.ts): «📎» и чипы — сразу под полем. */
.oqf { display: grid; gap: 8px; }
.oqf-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.oqf-pick, .oqf-add, .oqf-more, .oqf-cancel, .oqf-del, .oqf-retry, .oqf-hide { font: inherit; font-size: 13px; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 0 12px; min-height: 44px; cursor: pointer; }
.oqf-del, .oqf-retry, .oqf-hide { min-height: 36px; padding: 0 10px; }
.oqf-pick:disabled, .oqf-add:disabled, .oqf-more:disabled, .oqf-del:disabled, .oqf-retry:disabled, .oqf-x:disabled { opacity: 0.5; cursor: default; }
.oqf-hint { font-size: 12px; color: var(--muted); }
.oqf-hint.oqf-warn { color: var(--warn); }
.oqf-chips, .oqf-left, .oqf-list, .oqf-failed, .oqf-errs { list-style: none; margin: 0; padding: 0; }
.oqf-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.oqf-chip { display: flex; flex-wrap: wrap; align-items: center; column-gap: 6px; max-width: 100%; min-width: 0; border: 1px solid var(--line); border-radius: 8px; padding-left: 10px; font-size: 13px; background: var(--surface); }
.oqf-chip.bad { border-color: var(--warn); }
.oqf-chip .oqf-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oqf-size { font-size: 12px; color: var(--muted); white-space: nowrap; }
/* Причина отказа — второй строкой чипа: на телефоне длинный текст иначе съедает имя файла. */
.oqf-bad { order: 3; flex-basis: 100%; padding: 0 10px 8px 0; font-size: 12px; color: var(--warn); }
.oqf-x { flex: none; order: 2; margin-left: auto; width: 44px; height: 44px; border: 0; background: none; color: var(--muted); font-size: 20px; line-height: 1; cursor: pointer; }
.oqf-run { display: flex; align-items: center; gap: 10px; }
.oqf-run progress { flex: 1; min-width: 0; height: 8px; accent-color: var(--accent); }
.oqf-left { display: grid; gap: 4px; font-size: 13px; }
.oqf-left li { overflow-wrap: anywhere; }
.oqf-left-head { color: var(--warn); }
#compose.oqf-drop { outline: 2px dashed var(--accent); outline-offset: -6px; }
.oqf-card { display: grid; gap: 6px; margin: 10px 0 0; font-size: 13px; }
.oqf-body { display: grid; gap: 6px; }
.oqf-body:empty, .oqf-run-slot:empty { display: none; }
.oqf-list, .oqf-failed, .oqf-errs { display: grid; gap: 4px; }
.oqf-list li, .oqf-errs li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.oqf-file { overflow-wrap: anywhere; color: var(--accent); }
.oqf-failed li, .oqf-errs li { overflow-wrap: anywhere; }
.oqf-errs { color: var(--warn); }
.oqf-note { margin: 0; color: var(--muted); }
.oqf-warn { color: var(--warn); }
.oqf-card .oqf-add, .oqf-card .oqf-more { justify-self: start; }
.item.is-done:not(.is-melting) .oqf-add { display: none; }
.oqf-usage { margin: 6px 0 0; font-size: 12px; color: var(--muted); }
.oqf-usage.warn { color: var(--warn); }
.oqf-vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.saved { font-size: 12px; color: var(--muted); min-height: 1.6em; min-height: 1lh; }
.saved.err { color: var(--warn); }
.item.is-done:not(.is-melting) .answer { border-top: 0; padding-top: 0; }
.item.is-done:not(.is-melting) .answer .field, .item.is-done:not(.is-melting) .answer .options, .item.is-done:not(.is-melting) .answer .dates { display: none; }
.summary-answer { font-size: 13px; color: var(--done); display: none; }
.item.is-done:not(.is-melting) .summary-answer { display: block; }
.reopen { font: inherit; font-size: 12px; color: var(--accent); background: none; border: 0; padding: 0; cursor: pointer; text-decoration: underline; width: fit-content; display: none; }
.item.is-done:not(.is-melting) .reopen { display: inline; }
.agent-status { font-size: 13px; display: none; gap: 6px; align-items: baseline; flex-wrap: wrap; min-width: 0; overflow-wrap: anywhere; }
.agent-status > span { min-width: 0; }
.agent-status.on { display: flex; }
.st { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; padding: 3px 6px; border-radius: 4px; background: var(--code-bg); color: var(--muted); white-space: nowrap; }
.st-taken { background: var(--accent-soft); color: var(--accent); }
.st-doing { background: var(--deploy-soft); color: var(--deploy); }
.st-done { background: var(--done-soft); color: var(--done); }
.st-blocked { background: transparent; border: 1px dashed var(--warn); color: var(--warn); }
.st-planned { background: transparent; border: 1px dashed var(--line); }
.agents { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.agents li { display: grid; grid-template-columns: 112px 1fr; gap: 10px; align-items: baseline; padding: 8px 0; border-bottom: 1px dashed var(--line); }
.agents li:last-child { border-bottom: 0; }
footer { font-size: 13px; color: var(--muted); }
`
