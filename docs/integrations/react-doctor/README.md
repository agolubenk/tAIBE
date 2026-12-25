# react-doctor — разбор встраивания

> **Статус (2026-12-25):** вторая выборка (S23-2, 19.12) разобрана — настоящих 5 из 20, ложных 6, шум 7;
> шесть правил выключены в `scripts/react-doctor.mjs`, переход к блоку «high» отложен (ниже §«Вторая выборка»).
> **Статус (2026-12-11):** ✅ встроен — шаг `boards-ci` (задача `lint`), только отчёт, TB-168 (S23-2):
> `boards/scripts/react-doctor.mjs`, 426 правил (ошибки 368, доступность 57, `use-lazy-motion`), на `board-agents`
> 11.12 — 326 находок по 27 правилам за 3 с. Вторая выборка 20 — через неделю отчёта.
> **Статус (2026-11-14):** ✅ берём (вариант A, узкий набор правил) — замер release на `board-agents` (прогон
> [43601268170](https://github.com/agolubenk/tAIBE/actions/runs/43601268170)) прошёл порог, разметка выборки — §«Замер».
> Источник — [millionco/react-doctor](https://github.com/millionco/react-doctor),
> `react-doctor` и `oxlint-plugin-react-doctor` 0.9.23 (2026-11-13). Карточка — TB-167 (S23-1), спека
> [`phase-c-stage2.md`](../../specs/phase-c-stage2.md) §3. Индекс и правила — [`../README.md`](../README.md).

## Что это

- Статический анализ React: 287 правил (архитектура, производительность, корректность, безопасность, доступность,
  размер бандла). Правила живут в плагине **oxlint** `oxlint-plugin-react-doctor`; 100 из них — перенесённые правила
  oxlint `react/*` и `jsx-a11y/*` (README плагина).
- Три формы: CLI `react-doctor` (`npx react-doctor`), GitHub Action (`action.yml`: комментарий в PR, inline-замечания,
  порог `none|warning|error`), плагин oxlint для своего конфига.
- **Телеметрия:** CLI по умолчанию шлёт отчёты о сбоях и анонимную статистику (`@sentry/node` в зависимостях CLI);
  выключение — `--no-telemetry`. У плагина Sentry в зависимостях нет (`package.json` плагина, 14.11).
- **Лицензия — Modified MIT:** без письменного разрешения нельзя (1) использовать как данные или вход конвейера,
  который обучает или улучшает модель или ИИ-систему; (2) продавать как сервис. У нас это закрыто N-005 и R-072.
- Зрелость: 15,1 тыс. звёзд, релиз 2026-11-13.

## На что ложится в tAIBE

- Доски уже гоняют oxlint: `pnpm lint` = `vp check`, плагины `react` и `jsx-a11y`, `react/no-danger`,
  `react/rules-of-hooks`, `react/exhaustive-deps` — `error` (`boards/vite.config.ts:41-90`). Значит, около 100 правил
  react-doctor уже частично есть; новая ценность — около 187 своих правил (производительность, бандл, архитектура).
- Часть продукта — `boards/apps/web/` (frontend). Метрика — качество ревью: число настоящих находок на PR при
  доле ложных не выше порога.

## Варианты встраивания

| Вариант | Что берём | Куда | Цена | Эффект |
|---|---|---|---|---|
| A — плагин oxlint, отдельный шаг CI | `oxlint-plugin-react-doctor` (закреплённая версия) + свой конфиг только с его правилами; `oxlint --format json` | job `boards-ci` после `pnpm install`, отчётом (S23-2) | 1 devDependency; секунды oxlint (замер); без телеметрии | находки с префиксом `react-doctor/` — метка источника есть сама (N-005) |
| B — CLI или Action | `react-doctor` CLI / `action.yml` | своя задача CI | своя установка, Sentry, `playwright-core` в зависимостях CLI, комментарии в PR | то же плюс комментарий в PR |
| C — правила в общий `pnpm lint` | плагин в `boards/vite.config.ts` | локальный lint каждой сессии | сотни предупреждений в выводе каждой сессии — токены (замер) | агент чинит сразу |

## Проверка «усиливает, а не заменяет»

- [x] Дополняет oxlint досок: новые правила, старые не трогаем.
- [x] Замер «до»: 540 находок своих правил, в выборке 6 настоящих из 20 (ниже). «После» — вторая выборка через неделю
  отчёта.
- [x] Инвариант «снаружи ничего не меняется»: первую неделю только отчёт, PR не падает (S23-2).
- [x] Лицензия: используем как линтер, на улучшение ИИ результаты не идут (N-005, AC-015).
- [x] Ресурсы: раннер GitHub; у сессий в варианте A вывод `pnpm lint` не растёт.
- [x] Данные: вариант A ничего не отправляет наружу.

## Замер (release, раннер GitHub)

Прогон release 14.11 — [43601268170](https://github.com/agolubenk/tAIBE/actions/runs/43601268170), отчёт —
комментарий 6878251322 в tAIBE #312 (PR закрыт без мёржа). 0.9.23, oxlint 1.85.0, `boards/apps/web`.

1. **Объём.** Включено 762 правила, 11 897 находок. Из них 11 357 дают 117 перенесённых правил `react/*` и
   `jsx-a11y/*` — в основном стиль, который доски сознательно не включали (`react-in-jsx-scope` — 7626). **Свои
   правила плагина — 540 находок по 50 правилам:** доступность 233, сопровождение 151, ошибки 80, производительность 76.
2. **Время:** шаг oxlint — 14 с; вся задача с `pnpm install` — 57 с.
3. **Выборка 20** (по одной находке на правило, по убыванию частоты; разметка plan по коду `board-agents`, 14.11):

   | Итог | Число | Номера и правила |
   |---|---|---|
   | настоящая — стоит правки | 6 | 1 `no-arbitrary-px-font-size`, 3 `no-ungated-tailwind-animation` (глобальный `prefers-reduced-motion` в `index.css` закрывает только всплывающие окна, не `animate-pulse`), 4 `no-tiny-text` (10px), 7 `no-ref-current-in-render`, 12 `use-lazy-motion` (полный `motion` из framer-motion), 17 `no-small-form-control-text` (13px в поле на мобильном — iOS увеличивает страницу при фокусе) |
   | ложная — утверждение неверно для нашего кода | 2 | 11 `no-loading-flag-reset-outside-finally` (`flushPendingSave` не бросает: `saveProject` ловит ошибку сам), 15 `no-non-null-assertion-on-maybe-undefined-result` (поиск по статичному списку команд, id есть) |
   | шум — верно, но правка не меняет поведение | 12 | 2, 16 `design-no-redundant-*-axes`; 5 `js-combine-iterations`; 6 `no-high-complexity-react-function`; 8 `no-deprecated-tailwind-class` (в Tailwind 4.3.3 `flex-shrink-0` работает); 9 `no-giant-component` (порог 300 строк, у нас — 500); 10 `js-set-map-lookups`; 13 `prefer-module-scope-pure-function`; 14 `prefer-use-effect-event`; 18 `no-generic-handler-names`; 19 `no-hairline-border-wide-shadow`; 20 `rerender-state-only-in-handlers` |

   По категориям: доступность — 4 из 4 настоящие; ошибки — 1 настоящая, 2 ложные, 1 шум; производительность — 1
   настоящая, 3 шума; сопровождение — 8 из 8 шум.
4. **«Дубли» правил досок — 42 находки:** 35 из них (`no-autofocus` 26, `prefer-tag-over-role` 6,
   `control-has-associated-label` 3) — правила, которые доски выключили явно (`boards/vite.config.ts:79-82`). Это не
   дубли, а решения досок: конфиг react-doctor наследует их «off».

## Вторая выборка (S23-2, 19.12)

Прогоны за неделю после отчёта (артефакты `react-doctor` шага `boards-ci`, хранятся 14 дней):
[48956980743](https://github.com/agolubenk/tAIBE/actions/runs/48956980743) (12.12, `61f995538a`),
[49791847318](https://github.com/agolubenk/tAIBE/actions/runs/49791847318) (16.12, `297ec57409`),
[50510436118](https://github.com/agolubenk/tAIBE/actions/runs/50510436118) (19.12, `90e4ba912d`). Все три дают одно и то же:
**326 находок по 27 правилам**, счётчики по правилам совпадают до единицы — базовая линия узкого набора (426 правил
включено) за неделю не сдвинулась. Других прогонов с `apps/web` за 12–19.12 с артефактами нет.

**Выборка 20** (по одной находке на правило среди 19 правил, которых не было в первой выборке, и одна вторая находка
`no-loading-flag-reset-outside-finally`; разметка по коду `90e4ba912d`, 25.12):

| # | Правило | Где | Итог |
|---|---|---|---|
| 1 | `no-ungated-tailwind-animation` | `kanban-board/index.tsx:258` | настоящая — `animate-pulse` скелета не закрыт глобальным блоком `prefers-reduced-motion` в `index.css` (там только `transition-property` у `data-slot`); нужен `motion-safe:` или правило для animation |
| 2 | `no-unguarded-browser-global-in-render-or-hook-init` | `passkey-alert-page.tsx:55` | ложная — приложение клиентское (SPA, `index.html` + `@tanstack/react-router`), серверного рендера нет |
| 3 | `effect-needs-cleanup` | `create-workspace-modal.tsx:40` | шум — таймер 100 мс не гасится, но колбэк только фокусирует `inputRef` (после размонтирования там null), поведение не меняется |
| 4 | `no-hover-only-reveal` | `property-value.tsx:27` | шум — подсказка клавиши декоративная и `aria-hidden`, обязательного контента не скрывает |
| 5 | `no-enter-submit-without-ime-composition-guard` | `label-rule-editor.tsx:169` | настоящая — Enter добавляет метку без проверки `isComposing` (в `create-task-modal` такая проверка есть): CJK-ввод подтвердит кандидата и отправит недописанную метку |
| 6 | `no-prop-callback-in-render` | `gitlab-project-picker.tsx:79` | ложная — вызов в обычном обработчике `use(project)`, правило приняло имя `use` за хук; с именем `pick` находка исчезает |
| 7 | `no-floating-then-in-jsx-handler` | `reauth-passkey.test.tsx:55` | шум — тестовый харнесс, не продуктовый код; правилу стоит пропускать `*.test.tsx` |
| 8 | `no-impure-state-updater` | `task-description.tsx:1117` | шум — `setIsCodeCopied(false)` внутри апдейтера идемпотентен, двойной вызов в StrictMode ничего не ломает |
| 9 | `no-side-effect-in-state-updater-function` | `task-description.tsx:1119` | шум — то же место, что № 8 |
| 10 | `no-locale-format-in-render` | `version-row.tsx:123` | ложная — SSR не рендерит страницу, hydration mismatch невозможен |
| 11 | `no-prop-callback-in-effect` | `invite-step.tsx:38` | шум — `onEmailsChange` это `setInviteEmails` (стабильный сеттер), синхронизация намеренная |
| 12 | `motion-animate-presence-must-outlive-child` | `list-column-section.tsx:122` | настоящая — `AnimatePresence` внутри `{isExpanded && …}`, при сворачивании колонки уходит вместе с детьми и exit-анимация не играет |
| 13 | `no-derived-useState` | `gitlab-change-token.tsx:24` | спорная — `tokenType` копируется из `integration.tokenType`; компонент монтируется под уже загруженную интеграцию и проп под ним не меняется |
| 14 | `no-transitioned-focus-ring` | `theme-picker.tsx:37` | настоящая — `transition-shadow` анимирует и `focus-visible:ring-2` (кольцо на `box-shadow`), фокус появляется с задержкой |
| 15 | `prefer-useReducer` | `create-task-modal.tsx:149` | шум — предложение по стилю, поведение не меняет |
| 16 | `form-control-requires-name` | `create-task-modal.tsx:778` | ложная — форма отправляется через React `onSubmit`, `FormData` и нативная отправка не используются |
| 17 | `no-nonresizable-textarea` | `create-task-modal.tsx:778` | ложная — поле однострочное по замыслу (`stripLineBreaks`, Enter отправляет), resize не нужен |
| 18 | `no-array-index-as-key` | `invite-step.tsx:128` | спорная — значения контролируются родителем, но ключи производные от индекса: при удалении поля React переиспользует узлы по сдвинутым индексам, возможна потеря фокуса (не данных) |
| 19 | `no-unguarded-browser-global-at-module-scope` | `constants/urls.ts:1` | ложная — клиентский SPA, модуль не идёт в серверную сборку |
| 20 | `no-loading-flag-reset-outside-finally` | `reauth-steps.tsx:31` | настоящая — если `send()` отклонит промис, `busy` останется `true` (нет `try/finally`) |

**Итог выборки:** настоящих 5 из 20 (25 %), ложных 6, спорных 2, шум 7. По категориям: доступность — 2 настоящие
(`no-ungated-tailwind-animation`, `no-transitioned-focus-ring`); ошибки — 3 настоящие (`no-enter-submit-…`,
`motion-animate-presence-…`, `no-loading-flag-…`); ложные — все три SSR-правила плюс `form-control-requires-name`,
`no-nonresizable-textarea` и одно срабатывание `no-prop-callback-in-render` на имени `use`.

**Решение по правилам:** выключить в `boards/scripts/react-doctor.mjs` (`OFF`, с причиной) правила, которые дали
ложные находки на нашем SPA: `no-unguarded-browser-global-in-render-or-hook-init`,
`no-unguarded-browser-global-at-module-scope`, `no-locale-format-in-render`, `form-control-requires-name`,
`no-nonresizable-textarea`, `prefer-useReducer`. Пять настоящих — в отдельные карточки-правки; после них выборка
повторяется на тех же правилах.

**Решение по блоку «high»:** пока рано. Ложных и спорных 8 из 20 (40 %) при пороге ≤ 30 %, шум — 7 из 20, а настоящих
всего 5, и все — мелкие правки доступности/поведения. Сначала фикс настоящих и выключение ложных правил, затем
отдельный PR с тремя линзами.

**Попутно:** пустой stdout `oxlint` (процесс упал или не увидел файлов) больше не даёт молча «0 находок» и
`error: null` — шаг пишет `::warning` и `error` в `react-doctor.json` (`boards/scripts/react-doctor.mjs`).

## Риски и открытые вопросы

- **N-005 и транскрипты.** Находки, которые агент увидел в выводе, попадают в транскрипт. Инструменты eval, которые
  читают транскрипты для улучшения агентов (антигены, геномы, S22-3), не должны брать строки `react-doctor/`. Проверка
  — в приёмке S23-4 (AC-015) и S22-3.
- Вариант C отвергнут заранее: шум в каждой сессии стоит токенов без замера пользы.

## Вердикт и рекомендация

**Берём вариант A** — плагин oxlint, отдельный шаг в `boards-ci`, только отчёт первую неделю (S23-2). Порог пройден:
настоящих 6 (порог ≥ 5), ложных 2 из 20 — 10 % (порог ≤ 30 %). Но шум — 12 из 20, поэтому набор правил узкий:

- **включить:** свои правила плагина категорий «доступность» и «ошибки», из «производительности» — `use-lazy-motion`;
- **выключить:** 117 перенесённых правил `react/*` и `jsx-a11y/*` (их ведёт `pnpm lint` досок), категорию
  «сопровождение», остальные правила производительности;
- **наследовать** «off» досок: `no-autofocus`, `prefer-tag-over-role`, `control-has-associated-label` и другие из
  `boards/vite.config.ts`;
- **через неделю отчёта** — вторая выборка 20 из новых находок; правило с ложными находками выключается в конфиге с
  причиной (кандидаты — 11 и 15 из выборки).

Существующие находки узкого набора (по замеру — около 300: доступность 233, ошибки 80, часть производительности) —
базовая линия; карточками становятся только новые (S23-4).

**Атрибуция:** плагин `oxlint-plugin-react-doctor` (Modified MIT) — строка в корневом `README.md` (Origins) и в
описании шага `boards-ci` вносит PR S23-2.

**Адверсариальная проверка (возражения по линзам и ответы автора; независимые линзы — в PR):**

| Участник (линза) | Возражение | Ответ |
|---|---|---|
| корректность | 100 правил дублируют oxlint — двойные находки | замер п. 4; дубли выключаются в конфиге плагина |
| ресурсы | CLI тянет Sentry и Playwright | A — только плагин: без Sentry и Playwright |
| продукт | Action даёт комментарии в PR — удобнее | комментарии — шум на 140+ открытых PR; находки уходят в карточки (S23-4) |
