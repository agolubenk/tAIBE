# Банк идей tAIBE: разбор сырых идей 2026-12-24

> **Статус (2026-12-24):** разбор 44 открытых карточек проекта «Банк идей» (IDEA) по пункту плана `w-taibe-ideas`.
> Каждая карточка получает решение: в работу, в план (место и срок) или в архив. Разбор идёт по факту кода и журнала закрытого на `board-agents` 24.12.

## Итог

- Всего открытых карточек в банке: **44** (new 43, to-do 1); ещё 20 закрыты/готовы раньше.
- **В работу — 4**: IDEA-12, IDEA-17, IDEA-46, IDEA-63.
- **В план — 15** (место и срок в таблице ниже): IDEA-13, IDEA-20, IDEA-29, IDEA-32, IDEA-38, IDEA-50, IDEA-51, IDEA-52, IDEA-53, IDEA-54, IDEA-55, IDEA-56, IDEA-58, IDEA-59, IDEA-64.
- **В архив — 25**: IDEA-6, IDEA-8, IDEA-9, IDEA-11, IDEA-16, IDEA-18, IDEA-19, IDEA-23, IDEA-24, IDEA-27, IDEA-28, IDEA-30, IDEA-33, IDEA-34, IDEA-40, IDEA-42, IDEA-43, IDEA-44, IDEA-45, IDEA-47, IDEA-48, IDEA-49, IDEA-60, IDEA-61, IDEA-62.

Записи о закрытии — `docs/plans/done/boards.md` (2026-12-24). Карточки архива уходят одним запросом `close_task` (кроме `IDEA-8` и `IDEA-9`: у них флаг «сырая идея», его снимает владелец — без этого сервер закрыть не даёт).

## Как читать

- **в работу** — делать сейчас: карточка переведена в `to-do`, следующий шаг назван в комментарии.
- **в план** — делать позже: в таблице указано место работ и срок.
- **в архив** — не делать: уже сделано, дубликат, устарело или вне области tAIBE; причина и доказательство в таблице.

## Решения по карточкам

| Карточка | Идея | Решение | Обоснование | Где / срок | Доказательство |
|---|---|---|---|---|---|
| IDEA-12 | Идея п. 3: заметки work_state не длиннее 300 символов | **в работу** | В работу: короткое правило слоя и правка подсказки work_state_write — ≤300 символов, подробности ссылкой. | Правило слоя — .claude/skills/successor-handoff и описание work_state_write | .claude/hooks/context-threshold.py:71 (сейчас length limit не задан); поиск «300» по слою пуст |
| IDEA-17 | Идея п. 8: лимит в 3 круга ревью, дальше — корпус приёмки | **в работу** | В работу: короткая правка канона линз — лимит 3 круга, далее корпус приёмки и отдельные карточки на находки вне корпуса. | Канон линз — .claude/memory/chunks/process/adversarial-review.md | в каноне лимита кругов нет (поиск по .claude/memory и eval/prompts пуст) |
| IDEA-46 | Worktree: генераторы и baseline не должны менять рабочее дерево | **в работу** | В работу: make wt-add не делает git fetch и создаёт ветку от локального WT_BASE вместо origin/<WT_BASE>. | Makefile (wt-add) и .claude/rules/07-worktrees.md | Makefile:34-43 (WT_BASE, без fetch); grep origin/main по Makefile пуст |
| IDEA-63 | Шаблоны секретов ai-memory в @kaneo/redact (интеграции №2) | **в работу** | В работу: вендорить шаблоны секретов ai-memory (MIT, с атрибуцией) в boards/packages/redact, замер до/после. | boards/packages/redact | boards/packages/redact: шаблонов ai-memory нет; docs/integrations/ai-memory/README.md |
| IDEA-13 | Идея п. 4: подписка на простой — только под ожидаемый результат | **в план** | Подписка на простой только под ожидаемый результат — процессное правило (Monitor/peer_gate), сейчас не зафиксировано. | Правила процесса (.claude/rules, eval/pipeline/reflex/peer_gate.py) · до 2027-01-20 | eval/pipeline/reflex/peer_gate.py:9; правил в .claude/rules нет |
| IDEA-20 | Идея п. 13: sha и статусы не писать в текстовые файлы | **в план** | Не писать sha и статусы в текстовые файлы — правило слоя и чеклист handoff. | Правило слоя — .claude/rules/00-agent-comms.md, .claude/skills/successor-handoff · до 2027-01-20 | поиск по правилам подтверждений не нашёл |
| IDEA-29 | work_state_read: сворачивать устаревшие ключи в архивный список | **в план** | Сворачивать устаревшие ключи work_state_read — это плагин claude-mem (вне этого репозитория), нужна правка у него. | claude-mem MCP (вне репозитория) / описание work_state_read · до 2027-02-01 | work_state_read — инструмент плагина claude-mem; в tAIBE исходников нет |
| IDEA-32 | Порог передачи 80%: хук молчит при СТОПе, роль не берёт новую работу | **в план** | Хук порога не читает общий СТОП и не даёт снизить порог для ролей с фоновой сборкой. | eval/tools/ctx_budget.py, .claude/hooks/context-threshold.py · до 2027-01-25 | .claude/hooks/context-threshold.py:1-25 (СТОП и 75% не упомянуты) |
| IDEA-38 | Смена колонок доски: событие Нерва и проверка финальности при запросе | **в план** | Событие Нерва при смене колонок доски и проверка финальности при запросе одобрения — нет в текущем коде. | Доски (boards/apps/api) + Нерв (eval/nerve) · до 2027-02-01 | в boards/apps/api/src/forest и eval/nerve событий смены колонок не найдено |
| IDEA-50 | MCP-хаб :3050: лимит сессий на клиента и проба initialize в Нерве | **в план** | Проба initialize уже есть (probe_hub.py, hub_tools.py закрывает сессию DELETE); остался лимит сессий на клиента. | infra/mcp-hub (хаб 1mcp), probe_hub.py · до 2027-01-31 | infra/mcp-hub/probe_hub.py:60; infra/mcp-hub/hub_tools.py:124 |
| IDEA-51 | t-boards и очередь: идемпотентность, понятные ошибки, лимит частоты | **в план** | Идемпотентность записи, понятные 403 и перечисление допустимых slug/workspace — не сделано; лимит 100/мин уже есть. | infra/owner-queue-mcp + boards/apps/api · до 2027-02-01 | поиск идемпотентности по boards/apps/api/src и infra/owner-queue-mcp пуст; лимит 100/мин подтверждён HTTP 429 |
| IDEA-52 | Аренда карточки: показывать держателя, короткий TTL, «отпусти на минуту» | **в план** | Аренда: TTL 300 с уже по умолчанию (30–1800); осталось показать держателя и сделать «отпусти на минуту». | boards/apps/api/src/forest/lease · до 2027-01-25 | boards/apps/api/src/forest/lease/acquire-lease.ts:11-32 |
| IDEA-53 | Приём задачи и план: сверка экранов, путей данных и прошлых решений | **в план** | Приём задачи: сверка экранов, путей данных и прошлых решений — правило не зафиксировано в grill-task. | Скилл grill-task (.claude/skills/grill-task/SKILL.md) · до 2027-01-25 | поиск «экраны/путь данных» по скиллу пуст; есть только ask_once |
| IDEA-54 | Положительный контроль: падение именно целевого теста, не ошибка импорта | **в план** | Положительный контроль (падение целевого теста, не импорта) — правило не зафиксировано. | Правила тестов (.claude/rules/06-testing.md) и шаблон PR · до 2027-01-25 | поиск «положительный контроль» по .claude/rules и .claude/skills пуст |
| IDEA-55 | Цифры плана и ревью — только из замера | **в план** | Цифры плана и ревью — только из замера: правило «замер: команда → число» в канон не добавлено. | Канон линз (.claude/memory/chunks/process/adversarial-review.md) · до 2027-01-25 | поиск «замер: команда» по правилам/канону пуст |
| IDEA-56 | Публичный tAIBE: линза «репозиторий публичный» и вердикты без локальных путей | **в план** | Публичный tAIBE: линза «репозиторий публичный» и вердикты без локальных путей — не зафиксировано. | Линза безопасности (.claude/rules/05-security.md) + чеклист PR · до 2027-01-31 | поиск «репозиторий публичный» по правилам/скиллам пуст |
| IDEA-58 | Тесты и зонды Контроля: ложные красные, лимит 500 строк, перенос кода | **в план** | test_nerve.py вырос до 1937 строк; разделение и пропуск при отсутствии eval/tools не сделаны. | eval/nerve/test_nerve.py · до 2027-01-31 | wc -l eval/nerve/test_nerve.py = 1937; guard по eval/tools в тесте не найден |
| IDEA-59 | Проверки до push: дубли ключей JSON, commitlint, минимальные диффы конфигов | **в план** | Дубли ключей JSON в общем линтере и commitlint в корне tAIBE не сделаны (commitlint есть только в boards). | infra/checks (общий линтер JSON) + .husky/commit-msg · до 2027-02-01 | boards/.husky/commit-msg:1; object_pairs_hook в infra/checks не найден |
| IDEA-64 | Пункты очереди владельца: действие первым, один следующий шаг, без пересказа (интеграции №8) | **в план** | Действие первым, один следующий шаг, без пересказа — принципы для PROTOCOL очереди и successor-handoff не внедрены. | infra/owner-queue-mcp/server.mjs (PROTOCOL) + .claude/skills/successor-handoff · до 2027-01-31 | docs/integrations/i-have-adhd/README.md:7 («Не сделано: принципы для очереди»); docs/integrations/README.md:79 |
| IDEA-6 | «Колония» как продукт через t-boards | **в архив** | Реализовано в досках: отдельного продукта «Колония» нет — журнал Нерва в agent_journal, капсула в card_meta.context_pack, capsule_get/put — MCP forest_*. | — | boards/apps/api/src/database/forest-schema.ts:260; boards/apps/api/src/forest/routes/card-schema.ts:26; eval/ALL-TASKS-2026-10-29.md §7 |
| IDEA-8 | Внешний CLI (GLM) для разовых ролей на чтение | **в архив** | Заменено: GLM уже работает в консилиуме и local-leaves — отдельная тень внешним CLI не нужна. Флаг halfBaked снимает владелец, поэтому закрытие ждёт его. | — | docs/specs/ai-council.md; infra/local-leaves/; infra/glm-proxy/ |
| IDEA-9 | Ядро команды — не больше 5 сессий | **в архив** | Устарело: решение d-team-split разделило команду 6+6 (hr-helper 6, taibe 6), ограничение «ядро ≤ 5» не действует. | — | instances/_shared.json:29 (system.team.split, split_item d-team-split) |
| IDEA-11 | Идея п. 2: большие ответы MCP не пускать в контекст | **в архив** | Сделано: oq_list ограничен 20/30 и отдаёт brief, лес — по полям; это снимает основной рост ответов MCP. | — | infra/owner-queue-mcp/list.mjs:75; docs/plans/done/ops-control.md:19 (SE-45) |
| IDEA-16 | Идея п. 7: дельта-линза — на новом коммите PR только разница | **в архив** | Сделано в процессе: перенос вердикта по дельте («дельта = принятая находка X», только X смотрит новую голову). | — | eval/prompts/taibe/COMMON.md:20-24 |
| IDEA-18 | Идея п. 9: первая волна линз — консилиум GLM, роли Claude — только в сложном случае | **в архив** | Сделано: канон уже требует сначала 3 линзы GLM, субагенты Claude — только по критериям «сложного случая». | — | .claude/memory/chunks/process/adversarial-review.md:58-84 |
| IDEA-19 | Идея п. 10: поезд мёржей — одно окно деплоя на PR с пройденными линзами | **в архив** | Сделано: поезд мёржей — спека v1.3 и код Ф1–Ф3 (train.py, release*.py, deploy.py). | — | docs/specs/merge-train.md; eval/nerve/train.py; eval/nerve/deploy.py |
| IDEA-23 | Уникальное имя сессии при spawn: нет двух живых с одним именем | **в архив** | Сделано: spawn_session даёт сессии имя «продукт-роль-хвост линии» (--name), линия уникальна; тест покрывает имя. | — | eval/tools/spawn_session.sh:54; eval/tools/test_spawn_session.py:466 |
| IDEA-24 | Лимит 50 агентов t-boards: освобождать слот при отставке сессии | **в архив** | Сделано: TB-100 — потолок агентов поднят до 200, простой 5 ч — в архив; слот освобождается сам. | — | docs/plans/done/boards.md:79; boards/apps/api/src/agent-identity/agent-limits.ts:10-21 |
| IDEA-27 | Ревью: перенос ACCEPT по дельте и число линз по риску | **в архив** | Сделано: таблица «факторы риска → x» и перенос вердикта по дельте закреплены в каноне линз. | — | .claude/memory/chunks/process/adversarial-review.md:105; eval/prompts/taibe/COMMON.md:20-24 |
| IDEA-28 | oq_list unread: отдавать только свои и свежие пункты | **в архив** | Сделано: фильтр unread/session/since в oq_list и окно 20–30 с brief — чужие старые пункты не приходят. | — | infra/owner-queue-mcp/list.mjs:49-65; docs/plans/done/ops-control.md:19 (SE-45) |
| IDEA-30 | Нерв: ложные тревоги «НЕРВ МОЛЧИТ» при сне Mac и устойчивость демона | **в архив** | Сделано: awake-часы и порог тишины по бодрствованию (sleep gap), as_obj для битых state — демон не падает на мусоре. | — | eval/nerve/heartbeat.py:12-80; eval/nerve/nerve.py:318 |
| IDEA-33 | Бюджет окна: мерить командой, при превышении квоты писать handoff и спать | **в архив** | Сделано: бюджет окна читается командой — eval/nerve/budget.py и eval/tools/ctx_budget.py (SE-9, SE-66). | — | eval/nerve/budget.py; eval/tools/ctx_budget.py; docs/plans/done/eval.md (SE-9) |
| IDEA-34 | Смена роли — дорогая операция: дельта-handoff и учёт в бюджете | **в архив** | Сделано: handoff — только дельта, норма ≤150 строк (SE-14). | — | .claude/skills/successor-handoff/SKILL.md:54-58 |
| IDEA-40 | Пункты очереди и кнопка «Влить»: исполнитель, метод мёржа, второй репо | **в архив** | Сделано: пункт мёржа принимает mergeMethod/subject, [skip ci] из поля/команды; поля base/sha есть в пунктах. | — | infra/ops-console/server/queue/github.ts:86-89,149-156 |
| IDEA-42 | spawn_session.sh: ненулевой код при отказе Terminal.app (-1712) | **в архив** | Сделано: spawn_session ждёт старт пускового скрипта, при отказе Terminal возвращает код 4 и --terminal print. | — | eval/tools/spawn_session.sh:35-36,362-371,398 |
| IDEA-43 | Нагрузка Mac: reap завершённых сессий и отказ spawn при высоком свопе | **в архив** | Сделано: lineage_reap.py и reap_sessions.sh убирают висящие сессии, своп показывается в отчётах, gate учитывает память. | — | eval/tools/lineage_reap.py; eval/tools/reap_sessions.sh; eval/tools/lineage.py:308 |
| IDEA-44 | Ловушки zsh: шаблоны в антигены генома и проверка в PreToolUse | **в архив** | Сделано: zsh-ловушки в antigens.json (zsh-colon, zsh-glob, zsh-equals, zsh-jq-glob). | — | eval/pipeline/genome/antigens.json:12,28 |
| IDEA-45 | Хуки и классификатор авто-режима: ложные блокировки безопасных команд | **в архив** | Сделано: merge-guard раскрывает ${VAR:-default} и пропускает прямые команды make; wt-deps проверяет node_modules отдельно. | — | .claude/hooks/merge_guard_vars.py:37; .claude/hooks/merge_guard_make.py:113-116; infra/scripts/dev/wt-deps.sh |
| IDEA-47 | docs-PR: done-index --check и проверка ссылок file:line в гейте | **в архив** | Сделано: done-index.py --check в infra CI (docs/** в триггерах) и в make check-repo. | — | .github/workflows/infra-ci.yml:68; Makefile:109 |
| IDEA-48 | CI: комментарии и rerun не должны запускать полный цикл | **в архив** | Вне tAIBE: относится к деплой-конвейеру HR_Helper-v2 (build-plan.py, Dockerfile.frontend.prod); в этом репозитории такого конвейера нет. | — | карточка помечена «Продукт: HR_Helper-v2» |
| IDEA-49 | Фронтовый гейт: узкая область, цифры из CI, общий renderWorkflow() | **в архив** | Вне tAIBE: фронтовый гейт (fe-gate.sh) — HR_Helper-v2; в tAIBE его нет. | — | карточка помечена «Продукт: HR_Helper-v2»; поиск fe-gate.sh в tAIBE пуст |
| IDEA-60 | Скрипты ops: тихие остановки и коды возврата | **в архив** | Дубликат SE-95 (закрыта, коммит 038a19596): та же проблема и те же исправления. | — | docs/plans/done/boards.md:104 (SE-95 — дубль IDEA-60) |
| IDEA-61 | SDK-вызовы: явные timeout, maxRetries:0 и signal | **в архив** | Вне tAIBE: правило SDK-вызовов относится к HR_Helper-v2 (один источник в разборе). | — | карточка помечена «Продукт: HR_Helper-v2», источник hr-3c |
| IDEA-62 | Роль, ждущая владельца, сдаёт пункт, а не держит окно | **в архив** | Вне tAIBE: поведение роли при ожидании владельца — HR_Helper-v2; в tAIBE роли сдают пункт через Нерв/handoff. | — | карточка помечена «Продукт: HR_Helper-v2» |

## Уже закрытые карточки банка (для сверки)

20 карточек IDEA закрыты или готовы до разбора: IDEA-1, 2, 3, 4, 5, 7, 10, 14, 15, 21, 22, 25, 26, 31, 35, 36, 37, 39, 41, 57. Это сделано другими карточками/решениями (см. `docs/plans/done/eval.md`, `boards.md`, `ops-control.md`), в разбор не входят.

## Что осталось на владельце

- Снять флаг «сырая идея» с IDEA-8 и IDEA-9 (или закрыть их своей рукой), иначе они остаются в банке.
- Подтвердить одним «да» запрос `close_task` на 23 карточки архива (IDEA-6, 11, 16, 18, 19, 23, 24, 27, 28, 30, 33, 34, 40, 42, 43, 44, 45, 47, 48, 49, 60, 61, 62).
- Подтвердить перевод IDEA-12, IDEA-17, IDEA-46, IDEA-63 в работу (статус `to-do` ставится агентом без «да»).
