# Документация tAIBE — карта по ролям

Сквозная документация продукта: процесс команды, контроль, ИИ-инструменты разработки. Документация самих частей —
рядом с кодом: доски — [`../boards/docs/`](../boards/docs/README.md), пайплайн — [`../eval/README.md`](../eval/README.md),
слой — [`../process/README.md`](../process/README.md). Стандарт документа и «куда что класть» — [`CLAUDE.md`](CLAUDE.md).

| Роль | Папка | Канон здесь |
|---|---|---|
| Продуктовый аналитик | [`specs/`](specs/) | `owner-queue.md` (очередь задач), `owner-queue-move.md` (переезд хранилища очереди в доски, TB-28), `ai-council.md` (ИИ-консилиум), `multi-product-m1-instances.md` и `multi-product-m2-state.md` (продукты и их состояние, фазы M1–M2), `r100-permanent-questions.md` (доски: перманентные вопросы R-100…R-105, TB-45), `merge-train.md` (поезд мёржей, SE-60), `mcp-hub-key-scope.md` (ключ хаба MCP к t-boards, TB-77), `r023-rollback-by-actor.md` (доски: откат всего, что сделал один ключ, TB-43), `code-mode.md` (вызовы инструментов в песочнице, SE-71), `local-leaves.md` (Claude разбивает задачи на листья, локальные модели ai.hrhrm-v2.com их делают; сервер выключен 28.12.2026), `model-harness-routing.md` (выбор модели и харнеса под задачу, фазы 0–5) и `card-outcome.md` (запись исхода карточки для него, SE-244), `sonnet-day-experiment.md` (эксперимент SE-39: день ролей Т3 на Sonnet), `task-queue-versions.md` (очередь задач и номер версии a.b.c.d, OPS-77), `queue-rust.md` (ядро очереди на Rust: JSON-RPC, WebSocket, HTTP), `phase-c-stage2.md` (короткие спеки TB-22…TB-24), `taibe-forge.md` / `taibe-forge-p1.md` / `taibe-forge-p2.md` / `taibe-forge-p3.md` / `taibe-forge-parity.md` / `taibe-forge-gh-shim.md` / `taibe-forge-cutover.md` (tAIBE Forge: стенд GitLab CE, агентский слой, политика и UX, миграция с GitHub, паритет, gh-шим и переключение); спека досок — `boards/docs/t-boards-spec.md` |
| Планировщик · менеджер | [`plans/`](plans/README.md) | `DONE.md` + `done/` (закрытое по модулям), `evolution-ideas.md` (идеи и вопросы развития), `ideas-bank-2026-12-24.md` (разбор банка идей), `queue-roadmap-2026-12-28.md` (фазы, циклы и контроль исполнения очереди), `notion-board.md` (архив связки с Notion) |
| DevOps / SRE | [`ops/`](ops/) | `owner-queue-cutover.md` — переезд очереди задач в ops-консоль; `owner-queue-move-runbook.md` — ранбук переезда хранилища очереди в Postgres досок (TB-28); `split-hr-taibe.md` — разделение HR и tAIBE на машине владельца (инструкция исполнителю); `taibe-extraction-runbook.md` — вывод tAIBE из HR до снятия ссылок: порядок, команды, откат; `queue-rust-prod.md` — включение Rust-ядра очереди на проде; `boards-restore-runbook.md` — восстановление бэкапа досок на чистой машине; `mitmproxy-local.md` — локальный прокси для ручной проверки досок |
| AI/ML-инженер | [`ai/`](ai/README.md) | Локальные модели (Ollama), дрейф консилиума, TOON-формат, принципы «свой ИИ» |
| Техписатель · все роли | [`guides/`](guides/README.md) | Описания и инструкции: развёртывание слоя, worktrees, ИИ-контур, доски, Нерв |
| Архитектор · аналитик | [`integrations/`](integrations/README.md) | Аналитика встраивания внешних решений: единый реестр с вариантами и предложениями + разбор каждого инструмента в своей папке |
| Технический писатель | этот файл + [`CLAUDE.md`](CLAUDE.md) | Структура `docs/`, стандарт документа, гигиена ссылок |

## Вне `docs/`

| Что | Где |
|---|---|
| Открытые задачи и баги | доски tAI-Boards «Задачи» / «Ошибки» — хард-стопы `.claude/rules/17-notion-board.md`; Notion — архив только для чтения |
| Законы для агента (Never/Always) | `.claude/rules/` — `paths:` в frontmatter грузит правило по месту работы |
| Роли по коду | `CLAUDE.md` в `boards/`, `infra/`, `infra/ai-council/`, `infra/ops-console/`, `process/model/` |
| Память агента (DAMS: чанки, RAG-индекс) | [`.claude/README.md`](../.claude/README.md) |
| Откуда что перенесено | [`process/TRANSFER.md`](../process/TRANSFER.md) |

## Поиск по документации

```bash
python3 .claude/scripts/rag_query.py "<запрос>" --type spec --full
python3 .claude/scripts/rag_query.py "<тема>" --type done_entry --full    # «делали ли уже»
python3 .claude/scripts/docs_linkcheck.py                                # висячие ссылки
python3 .claude/scripts/docs_standard.py                                 # баннеры статуса у спек
```
