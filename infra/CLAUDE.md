# infra/ — роль: инженер ИИ-контура и контроля (DevOps слоя)

**Роль:** владелец сервисов, на которых держится процесс команды ИИ-сессий: консилиум-ревьюер, очередь задач,
MCP-хаб, шлюз моделей, сжатие контекста, ops-консоль. Бизнес-логики досок здесь нет (она в `boards/`), измерений и
демонов пайплайна — тоже (они в `eval/`). Сервисы самостоятельны: свой рантайм, свои тесты, общий только слой
`.claude/`.

| Папка | Что | Рантайм · гейт |
|---|---|---|
| `ai-council/` | ИИ-консилиум: линзы моделей (Ollama/GLM/OpenRouter) над карточками и PR, дневной план, ревью «на ревью», обучение калибровки, MCP `council_*`. Роль — `ai-council/CLAUDE.md`, спека — `docs/specs/ai-council.md` | python stdlib (+ `mcp<2` для stdio-сервера) · `cd infra/ai-council && python3 selftest.py` |
| `owner-queue-mcp/` | MCP `oq_*` — очередь задач для агентов (решения, мёржи, команды на сервере, ручные проверки, входящие) | node ≥ 20, без зависимостей · `node --test infra/owner-queue-mcp/test/*.test.mjs` |
| `owner-queue-bot/` | Telegram-бот очереди задач: пункты, ответы, входящие из Telegram, графики | node, без зависимостей · `cd infra/owner-queue-bot && node --test test/*.test.mjs` |
| `ops-console/` | Ops-консоль: страница `/queue`, мониторинг, алерты, перезапуски, отчёты консилиуму. Роль — `ops-console/CLAUDE.md` | свой `package-lock.json` · `npm ci && npm run typecheck && npm test` |
| `mcp-hub/` | Общий MCP-хаб (1mcp, `:3050`) для всех ИИ-клиентов: Serena, DAMS-RAG, консилиум, headroom, доски через туннель | bash + node · `npm run mcp-hub:status` |
| `llm-gateway/` | OpenAI-совместимый шлюз `:8789` — ротация ключей и моделей OpenRouter / GLM Z.AI / Ollama для Continue, роя и консилиума | node, без зависимостей · `npm run llm-gateway:test` |
| `glm-proxy/` | Рерайт-прокси GLM-сессий `:8792` (8790 — UI консилиума) — блоки `tool_reference` → `text` перед Z.AI (SE-233: валидатор Z.AI даёт 400 [1210]); подмена заменителя ключа на ключ (вариант А 16.12: GLM идёт через общий headroom `:8787`, ключ в headroom не входит); маршрут — `.claude/scripts/glm_route.py` | node, без зависимостей · `node --test infra/glm-proxy/test/*.test.mjs` |
| `headroom/` | Сжатие контекста на входе/handoff задачи (`headroom_compress`/`headroom_retrieve`), проверка контракта; общий прокси `:8787` под launchd (`developer/`), расширение `zai_window/` — панель квоты z.ai и маршрут GLM | python · `runtime/contract_check.py`, `python3 -I infra/headroom/developer/test_headroom_launchd.py`, `python3 -I infra/headroom/zai_window/test_zai_window.py` |
| `scripts/dev-ai/` | Запуск и обслуживание контура: хаб, секреты (`mcp-secret.sh`: env → Keychain), MCP досок (`mcp-t-boards.sh`), Ollama, Open WebUI | bash (macOS — хозяйская машина) |
| `scripts/split/` | Разделение HR / tAIBE на Mac владельца: шаги `1-preflight` … `6-verify`, `rollback`, снимок и перенос коммитов вложенных репозиториев. Инструкция — `docs/ops/split-hr-taibe.md` | bash 3.2 · `shellcheck -x` |
| `opencode/` | Агенты opencode слоя: `taibe-review` (линза ревью без инструментов) и `taibe-fix` (мелкая правка ≤ 20 строк), ставит `install.sh` ссылками в `~/.config/opencode/agents/`; цепочка ревью opencode → GLM → Claude — `ai-council/review_chain.sh`, предел правки — `scripts/dev-ai/fix_gate.sh` (решение владельца 13.11, `.claude/memory/chunks/process/executors.md`) | bash · `bash scripts/dev-ai/tests/fix-gate.test.sh` |
| `local-leaves/` | Диспетчер листьев: лист дерева задач → группа моделей ai.hrhrm-v2.com (автор пишет целые файлы, вызовы по одному через `owui.serial_call`) → экспорт `base_sha` + гейт в docker без сети → 2 линзы на одной модели (`gpt-oss:20b`) → приём Claude. Спека — `docs/specs/local-leaves.md`, контракты — docstring модулей, README рядом | python stdlib + curl + docker · `for t in infra/local-leaves/test_*.py; do python3 -I "$t"; done` |
| `sandbox-pool/` | Инструмент сайта ai.hrhrm-v2.com «Песочница»: свой контейнер Python у каждого пользователя (без сети, 3 ГБ, 36 мин простоя / 60 мин жизни, до 4, очередь с сообщением), установка через API. README рядом, карточка OPS-108 | python (Open WebUI) + docker хоста · `python3 -I infra/sandbox-pool/test_sandbox_tool.py` |
| `agent-bridge/` | Фаза 2 OPS-82: форки `ab-pty` (Go, darwin/tmux/history/permessage-deflate, только WireGuard), `ab-back` (FastAPI, вход по env, static `ab-front`), `ab-front` (холст, мобильный сокет только активного окна). README — `agent-bridge/README.md`, апстрим — `UPSTREAM.md` | Go 1.26, node, uv · `(cd infra/agent-bridge/ab-pty && go test ./...)`, `python3 -I infra/agent-bridge/ab-back/test_server.py`, `npm ci && npm run build && python3 -I check_bundle.py` |
| `agent-host/` | Фаза 3 OPS-82: установщик Debian/Ubuntu — tmux, пользователь `agents` без `docker.sock`, `agents.slice`, tmux в slice, `ab-pty` на `wg0` | bash · `python3 -I infra/agent-host/test_install.py` |
| `scripts/dev/wt-deps.sh` | Свои зависимости git worktree (pnpm досок / npm хоста) — для `make wt-*` и хука `PreToolUse` | bash |
| `checks/` | Детерминированные проверки репозитория без модели: секреты, гигиена, полнота данных (планы, журнал решений, журнал миграций drizzle), синтаксис; аудит зависимостей храповиком. Описание — `checks/README.md` | python stdlib · `make check-repo`, CI `checks-ci.yml` |
| `scripts/misc/done-index.py` | Таблица модулей `docs/plans/DONE.md` и проверка формата журнала закрытого | python stdlib |
| `scripts/prod/ops-deploy-event.py` | Событие деплоя → карточка «Деплои» ops-консоли (подпись агента хоста) | python stdlib |

Команды — корневой `package.json` (`npm run mcp-hub:*`, `llm-gateway:*`, `ai-council:*`, `ai-pipeline:*`, `done:index`)
и `Makefile` (`make check-infra`). CI — `.github/workflows/infra-ci.yml`; хаб — `mcp-hub-ci.yml` (macOS, только при
правке кода хаба).

## Логика решений

- **Сервис контроля не ломает поставку.** Очередь, консилиум и хаб — совещательные: их отказ не блокирует PR и
  мёрж, а молча не теряет пункт владельца (идемпотентность `ifVersion`, повтор — 409, а не дубль).
- **Хаб MCP ведёт эта роль** (OPS-44): перезапуск — только окном (`mcp-hub/README.md`, «Окно перезапуска хаба»),
  тревоги Нерва `sys.hub` приходят release и coord. Пока у tAIBE нет своей команды (OPS-25), пейджер — очередь задач.
- **Секреты — только по цепочке env → Keychain** (`scripts/dev-ai/mcp-secret.sh`, service `hr-helper-mcp`); в git —
  только `*.env.example`. MCP- и API-ключи наружу — хэшем, ключ показывается один раз.
- **Локальные модели — строго последовательно** (машинный flock `~/.local/state/taibe/council/ollama-local.lock`:
  консилиум — `ollama.local_inference_slot`, шлюз моделей — `llm-gateway/src/machine-lock.mjs`, скрипты — `scripts/dev-ai/ollama-locked.py`;
  chat/edit/apply Continue — через шлюз; мимо замка — только список «Мимо замка» в `llm-gateway/README.md`, OPS-33),
  облачные полосы — по квоте 5-часового окна, а не по числу потоков.
- **Инстанс-зависимое — в конфиге, не в коде:** адрес очереди и роли — `eval/nerve/config.json`, модели и источники
  консилиума — `ai-council/config.toml`, домены и туннель досок — `scripts/dev-ai/mcp-t-boards.sh` (`T_BOARDS_URL`).
- **Рантайм-состояние не коммитится:** `.claude/council/` (SQLite консилиума), `llm-gateway/.state/`,
  `ops-console/data/`, `*.db`, `.env`.

## Адверсариальная проверка — ≥ 3 участника (обязательно)

x ≥ 3 независимых участника; базовые линзы, x по риску и формат результата — `.claude/memory/chunks/process/adversarial-review.md`. Линзы роли:

1. **Отказ и откат** — что при падении сервиса: работа команды продолжается, пункт владельца не теряется.
2. **Стоимость** — токены и квоты моделей, RAM машины владельца (Serena ~2 ГБ на копию), бесплатные тарифы хостинга.
3. **Безопасность** — секреты, открытые порты (только `127.0.0.1` или туннель), подписи вебхуков и агентов.

**Связи:** ↓ `ai-council/CLAUDE.md` · `ops-console/CLAUDE.md` · ↔ `eval/nerve/` (источник `queue`) · `boards/` (MCP досок) · знания — `docs/specs/`, `docs/ops/`, `docs/ai/`
