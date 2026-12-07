# CLAUDE.md — tAIBE repo map (tasks · AI Boards · Eval pipelines)

Самостоятельный продукт-слой: доски (boards), измерения и демоны (eval), сервисы контроля и ИИ-контура (infra), командные процессы (process + `.claude`/`.continue`/`.agents`/`.windsurf`/`.ai` + `docs`). Живой инстанс слоя работает над host-проектом-инкубатором; здесь — канонический дом. Откуда что перенесено — [`process/TRANSFER.md`](process/TRANSFER.md). Как развернуть слой над другим проектом — [`process/README.md`](process/README.md).

## Owner and team — partners

Слова владельца проекта (07.12, `taibe-c-release-wake-0712`): «Я не отдаю приказы. Мы партнёры, и ты не подчинённый: я слушаю,
что ты предлагаешь и говоришь. Я только оунер проекта. Ты делаешь самое сложное — ты и есть та идеальная команда
разработки. Ты тоже можешь ошибаться — постарайся свести это к минимуму. И я могу ошибаться — для этого и есть
очередь, где мы взаимодействуем. Так мы и находим лучшие решения».

- Ввод владельца — это решение, просьба или предложение, не «приказ». Так его и называем в сообщениях ролям.
- Если решение или план выглядит неверным или есть вариант лучше — сказать прямо, с доводами и цифрами, до работы.
- Своя ошибка называется сразу и прямо, с исправлением; чужая — без упрёка, с фактом и ссылкой.

## Parts

- `boards/` — **aiBoards**: kanban для людей и ИИ-агентов. pnpm workspace (vite-plus), форк Kaneo (MIT). Свой `CLAUDE.md`/`AGENTS.md` внутри.
- `eval/` — **eval**: python-stdlib пайплайн команды (Нерв, swarm, капсулы, геномы, `tools/spawn_session.sh`); `evolve/` — версии слоя, бюджет L1 по ролям, дубли, A/B версий, «спросить один раз» (`eval/evolve/README.md`).
- `process/` — **слой**: пусковые промпты команды (`SUCCESSOR-PROMPT*`), операционная модель инстанса (`model/`), гайд развёртывания.
- `.claude/` — функциональный слой: `rules/` (законы, грузятся по `paths:`), `agents/`, `hooks/` (+тесты), `scripts/`, `skills/` (канон), `memory/` (чанки + `capital.json`), `settings.json`.
- `infra/` — сервисы процесса: ИИ-консилиум, очередь владельца (MCP `oq_*`, бот, ops-консоль), MCP-хаб, llm-gateway, headroom, скрипты ИИ-контура. Роль — `infra/CLAUDE.md`.
- `docs/` — сквозные спеки (очередь владельца, консилиум), журнал закрытого `docs/plans/DONE.md` + `done/`, заметки ИИ. Карта — `docs/README.md`.
- `.continue/`, `.agents/`, `.windsurf/skills/` — зеркала скиллов для других харнессов; регенерирует `.claude/scripts/sync-agent-skills.sh`.
- `.ai/` — процесс папок задач (`templates/`; живые дела `task/` — рантайм, в `.gitignore`).
- `worktrees/` — параллельные checkout'ы `<track>/<topic>` (`make wt-help`, правило `.claude/rules/07-worktrees.md`).

## Commands

boards (inside `boards/`):

```bash
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm i18n:check && pnpm openapi:check
pnpm dev                                   # from-source dev
docker compose -f compose.local.yml up     # local stack (needs .env.local)
```

eval и слой (from repo root, Python ≥ 3.10, stdlib only):

```bash
python3 -I -m unittest discover -s eval/nerve    -p 'test_*.py'
python3 -I -m unittest discover -s eval/pipeline -p 'test_*.py'
python3 -I -m unittest discover -s eval/swarm    -p 'test_*.py'
for t in .claude/hooks/test_*.py .claude/scripts/test_*.py; do python3 "$t"; done
```

Тяжёлый гейт — через `.claude/scripts/heavy-gate.sh <команда>` (один на Mac, ждёт без срока: длинный — в фоне).

Всё разом — `make check` (eval + слой + infra); доски — `make check-boards`. infra (from repo root):

```bash
node --test infra/owner-queue-mcp/test/*.test.mjs infra/llm-gateway/test/*.test.mjs
(cd infra/owner-queue-bot && node --test test/*.test.mjs)
(cd infra/ai-council && python3 selftest.py)      # pip install -r infra/ai-council/requirements.txt (mcp<2)
(cd infra/ops-console && npm ci && npm run typecheck && npm test)
python3 infra/scripts/misc/done-index.py --check
```

## CI

- `.github/workflows/boards-ci.yml` — lint / typecheck / unit / build / i18n / openapi / API integration on PostgreSQL on `boards/**`
- `.github/workflows/checks-ci.yml` — model-free gates on every PR: secrets, hygiene, data integrity, syntax, shellcheck, actionlint, dependency advisories (`infra/checks/README.md`)
- `.github/workflows/eval-ci.yml` — unittest on `eval/**`
- `.github/workflows/infra-ci.yml` — owner queue, llm-gateway, ai-council, ops-console, closed-items index on `infra/**`, `docs/plans/**`
- `.github/workflows/layer-ci.yml` — hook/script tests and the L1 budget per role (`eval/evolve/catalog.py --check`) on `.claude/**`, `eval/tools/**`, `eval/evolve/**`, prompts, role cards

## Rules of the road

- Runtime state is never committed: `eval/nerve/state/`, `eval/swarm/state/`, `.ai/task/`, `.claude/memory/session/`, `.claude/council/`, `.claude/settings.local.json`, `CLAUDE.local.md`, `*.db`, `.env*`, `.secrets/`, `node_modules`, build outputs.
- Changes to the layer or the product are built and verified in a worktree first (`worktrees/<track>/<topic>`, `.claude/rules/07-worktrees.md` «Испытательный контур»); live sessions take what passed, at the next unit of work.
- Skills are edited only in `.claude/skills/` (canonical); mirrors are regenerated by `sync-agent-skills.sh` — never edited by hand.
- eval stays stdlib-only python; adding a dependency is a decision, not an accident.
- Instance paths live in exactly two places — `.claude/rules/*` (`paths:` sections) and `instances/` (`_shared.json` — Mac and install, `<slug>.json` — per product: `repo_root`, `product_tree`, roles, path layout, queue route). `eval/nerve/config.json` is rendered from them by `eval/nerve/products.py render` (the default product, byte for byte), role genomes `eval/pipeline/genome/*.json` — from it by `build.py`; both `--check` in CI. When adapting the layer to a host project, change only those and re-render.
- DB migrations (`boards/apps/api/drizzle/`, `infra/ops-console/server/db/`) and deploy steps are owner-approved changes.
- Closing an item = card status on the board **and** a one-line entry in `docs/plans/done/<module>.md` (format — `docs/plans/DONE.md`).
- External solutions are adopted only to strengthen and complement the product (measured before/after), never to replace a part or leave it at the same level; analysis lives in `docs/integrations/`. Whatever core, capability, design or principle is taken is credited in the tool's review, in the docs of the part it went into and in the root `README.md` (Origins).
- PR checks green (boards / eval / layer, by touched paths) before merge to `board-agents`.
