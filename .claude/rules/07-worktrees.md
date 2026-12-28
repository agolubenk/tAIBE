---
paths:
  - worktrees/**
  - Makefile
---

# Git worktrees + Claude Code

> **Sync:** `Makefile`, `worktrees/README.md`, прямые формы целей — `.claude/hooks/merge_guard_make.py` (`_direct`)

## Схема путей

```
worktrees/<track>/<topic>/
```

**Треки:** `feature` · `fix` · `refactor` · `spike` · `review`

**Ветка** = `<track>/<topic>` (например `refactor/vacancy-save-split`)

**База по умолчанию:** ветка по умолчанию репозитория (`WT_BASE` в `Makefile`: `board-agents` в доме слоя, `main` у host-проекта)

## Рекомендуемые дорожки

Дорожки по умолчанию для текущего репозитория — в `worktrees/README.md` (у инстанса над host-проектом — свои).
Не смешивать тяжёлый refactor, багфиксы и spike в одном checkout.

## Испытательный контур (владелец, 01.11)

Эволюция слоя (скиллы, правила, промпты, геномы, хуки) и решения в продукте разрабатываются и проверяются в отдельном
worktree: `spike` — эксперимент, `feature`/`fix` — кандидат в работу. Порядок: гейты в worktree → поведенческие проверки
на версии ветки (`eval/evolve/ab.py --b <ветка>`) → PR → CI → мёрж. Живые сессии берут новую ревизию на границе
единицы работы, не посреди шага. Неудачный кандидат — удалённые worktree и ветка, живой контур не менялся. Подробно —
`docs/plans/evolution-ideas.md` §8.7.

## Команды

```bash
make wt-refactor NAME=vacancy-save-split            # создаёт worktree и ставит свои зависимости
make wt-fix NAME=candidate-merge-n-plus-one WT_DEPS=0   # без зависимостей: документы, чтение
make wt-deps TRACK=fix NAME=candidate-merge-n-plus-one  # поставить позже
make wt-check TRACK=fix NAME=candidate-merge-n-plus-one # свои и свежие?
make wt-list
make wt-rm TRACK=fix NAME=candidate-merge-n-plus-one
```

Или slash-команды Claude: `/init-worktree`, `/init-parallel-worktrees`

### Агентская сессия — прямые формы (SE-105)

`make` с этим Makefile у агентской сессии (не Контроль) останавливает merge-guard: в Makefile есть путь
`.claude/hooks/` (цель `check-layer`), а make хук разбирает по всему тексту Makefile. Агент запускает те же команды
рецептов напрямую: их хук разбирает как любые команды, Makefile при них не читается. Отказ на `make <цель>` печатает
эти команды с подставленными `TRACK`/`NAME` (без них — чего не хватает). Подсказки нет при опции кроме `-s`/`-k`/`-j`:
`-C`/`-f` меняют папку и Makefile, `-n`/`-q`/`-t` рецепт не выполняют. Переменные окружения перед `make` подсказка не
видит.

Тесты слоя (SE-127): `python3 [-I] [-B] [-u] .claude/hooks/test_*.py`, `bash .claude/hooks/test_*.sh` и то же в
`.claude/scripts` хук пускает без разбора их текста, если `.claude/hooks`, `.claude/scripts` и `eval/tools` (их код тесты
запускают) — ровно их деревья на основной ветке origin (ни правки, ни лишнего файла, ни ссылки, `__pycache__` — только
обычные файлы), а команда — простой запуск теста или цикл по ним. В worktree с правкой этих папок и в инстансе без
`eval/tools` (HR: тест взял бы код по `$TAIBE_ROOT`) — отказ, гейт — CI. `make check`/`make check-layer` при Makefile с основной ветки хук
разбирает по командам рецептов; пока тесты `eval/tools` с признаками (SE-138) их останавливают — команды напрямую.

```bash
mkdir -p worktrees/fix                                                    # make wt-fix NAME=<topic>
git worktree add "worktrees/fix/<topic>" -b "fix/<topic>" board-agents    # ветка есть: git worktree add "worktrees/fix/<topic>" "fix/<topic>"
infra/scripts/dev/wt-deps.sh install "worktrees/fix/<topic>"              # зависимости (make wt-deps); WT_DEPS=0 — пропустить
infra/scripts/dev/wt-deps.sh check "worktrees/fix/<topic>/boards"         # make wt-check
git worktree list                                                         # make wt-list
git worktree remove "worktrees/fix/<topic>"                               # make wt-rm — только с «да» владельца
python3 -I infra/checks/test_checks.py && python3 -I infra/checks/run.py  # make check-repo
python3 -I -m unittest discover -s eval/nerve -p 'test_*.py'              # make check-eval: ещё eval/pipeline,
# eval/pipeline/reflex, eval/pipeline/genome, eval/swarm, eval/evolve — каждая папка своей командой
```

Другой трек — свой каталог и ветка (`worktrees/spike/<topic>`, `spike/<topic>`); база — `WT_BASE` из `Makefile`.

## .worktreeinclude

При создании worktree Claude Code копирует локальные файлы из списка (`.env` и т.д.) — не коммитятся, но нужны для dev.

## После создания worktree

1. `cd worktrees/<track>/<topic>`
2. Хуки — общие на клон (`git config core.hooksPath .githooks`, IDEA-59): `make wt-add` ставит сам; в уже существующем
   клоне — `make hooks` (или `git config core.hooksPath .githooks`) один раз. `.githooks/commit-msg` проверяет
   сообщение коммита (`infra/checks/commitlint.py`, заголовок ≤ 100).
3. Зависимости — свои. `make wt-add` ставит их сам; worktree, созданный иначе (`git worktree add`, `/init-worktree`,
   Claude Code): `infra/scripts/dev/wt-deps.sh install <путь>`. В доме слоя (pnpm-workspace `boards/`) скрипт
   делает `pnpm install --frozen-lockfile` в `boards/`; в npm-монорепо хоста — `npm ci` с заглушкой `DATABASE_URL`:
   postinstall бэкенда (`prisma generate`) без неё падает, и `npm ci` откатывает **весь** `node_modules`. Код возврата
   берётся у самого `npm ci`. Потом `build:packages` и `check`: свой `node_modules`, установка не старее
   `package-lock.json`, `@hr-helper/*` ведут внутрь worktree.
   Зачем: worktree лежит внутри основного checkout, и без своего `node_modules` Node молча поднимается к
   `node_modules` основного checkout. Там чужой WIP пакетов и другая версия TypeScript, отсюда ложные ошибки
   typecheck и сборки (2026-10-08; 30.10 — «EXTENSION_AUTH_CODES is not iterable»). Гейт (`npm run …`, `npx …`) в
   worktree без своих зависимостей останавливает хук `.claude/hooks/pre-tool-use-wt-deps.sh` с командой починки.
   Обход для команды, которой зависимости не нужны, — `WT_DEPS_CHECK=0` в её начале; для всей сессии —
   `WT_DEPS_CHECK=0` в окружении, с которым запущен `claude` (хук и проверка Stop-typecheck молчат). Установку
   (`pnpm install|i|ci`) хук пропускает: это и есть починка (SE-124).
4. Проверить локальные `.env` из `.worktreeinclude` (у досок — `boards/.env`)
5. Один worktree — одна полоса работы: связанные задачи одного сектора (общие файлы, связанные ветки) — в одном
   worktree, а не в новом на каждую карточку. Отдельный PR на задачу — по-прежнему.

## Предел и уборка (владелец, 13.11, OPS-52)

- Не больше **10** worktree на продукт. Перед новым — найди открытый worktree своего сектора. `make wt-add` и
  `git worktree add` на пределе останавливает `eval/tools/wt_gc.py check-limit` (хук
  `.claude/hooks/pre-tool-use-wt-limit.sh`); исключение — только по слову владельца, `WT_LIMIT_CHECK=0`.
  До 20.11 (владелец 14.11, `d-taibe-ops52-limit-1311` = B) продукт выше предела получает только предупреждение —
  своди работу в существующие worktree. Остановка включается сама 20.11 или когда продукт впервые опустится до 10.
- Работа влита — worktree удаляется сам: Нерв видит мёрж PR в основную ветку и вызывает `wt_gc.py branch`
  (`eval/nerve/sources.py`). Удаляется только копия, чей HEAD — голова влитого PR, без правок, без неотслеживаемых
  файлов, без игнорируемого состояния сессии (`.ai/task/`, `.claude/memory/session/`, `CLAUDE.local.md`, правленый
  `.env`), в которой нет процесса, не работали последний час и на которую не ссылаются ссылки и задачи launchd. Ветка
  остаётся. Что осталось и почему — событие `wt.gc` координатору. Пропущенные мёржи — `wt_gc.py sweep <repo>`.
- Продолжаешь связанную задачу в том же worktree после мёржа — сделай коммит или `git worktree lock`: уборка не тронет
  копию, чей HEAD ушёл от головы PR, и запертую копию.
- В пределе считаются и worktree, которые создаёт сам Claude Code (`.claude/worktrees/agent-*`, `EnterWorktree`):
  хук их не видит (не Bash), а уборка — только если у их ветки влитой PR. Закончил с таким worktree — удали его.
  `review/*` в detached HEAD уборка не трогает: удаляет тот, кто ревьюил.

## Чужой незакоммиченный WIP

Принимая WIP закончившейся сессии: сохрани его патчем; заново сформулируй баг от видимого пользователю симптома;
перечисли все пути кода, которые к нему ведут (включая resize и переходы, а не только загрузку); найди дубли
затронутой логики (ключи хранилища, константы) и вынеси общее в один протестированный модуль, а не латай каждую
копию. В PR — что принято и что изменено против унаследованного.

## Удаление

```bash
git worktree remove worktrees/<track>/<topic>
git branch -d <track>/<topic>   # после merge
```
