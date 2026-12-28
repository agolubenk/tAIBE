# Mac: что подтянуть, как начать, над чем работать

Команды сверяй с README.md и `make help`. При расхождении верь README.

## 1. Что должно стоять
Python ≥ 3.10 (eval — только stdlib), Node и pnpm по `boards/` (если трогаешь доски), Docker (локальный стек boards), git, make, Claude Code, tmux, Ollama (для яруса T1).

## 2. Что подтянуть
```bash
mkdir -p ~/Desktop/Development && cd ~/Desktop/Development
git clone https://github.com/agolubenk/tAIBE.git
cd tAIBE
git fetch origin
git checkout docs/model-harness-routing && git pull
```
Если пути на Mac другие, меняй их только в `instances/_shared.json` и `.claude/rules/*`, затем перерендери конфиги (`products.py render`, `build.py`, `--check`).

## 3. Секреты и состояние
`.env*` и `.secrets/` не коммитятся. Ключи провайдеров бери у владельца через очередь `oq_*`, не из чата. Рантайм-состояние (`eval/nerve/state/`, `eval/swarm/state/`, `.ai/task/`) создаётся локально и не коммитится.

## 4. Проверка среды
```bash
make help
make check
```
Доски: `make check-boards`. Если база красная до твоих правок — остановись и сообщи владельцу.

## 5. Рабочий worktree
Создай worktree под трек и тему по `.claude/rules/07-worktrees.md` (`make wt-help`), например `router/advisor`. Все правки и проверки — только там. Тяжёлые гейты — через `.claude/scripts/heavy-gate.sh <команда>`.

## 6. Запуск ролей команды
Только по просьбе владельца, по одной команде за раз (`eval/tools/spawn_session.sh`). Остановку решает владелец.

## 7. С чего начинать
1. Прочитай файлы из промпта исполнителя.
2. Фаза 0: опиши недостающие поля исхода карточки, собери эталонный набор 30–50 закрытых карточек из `docs/plans/done/`.
3. Фаза 1 параллельно: каркас `eval/router/` в режиме советника с тестами `unittest`.
4. Фаза 3: черновики обзоров `docs/integrations/<name>/` для ORCH, ruflo, DeerFlow по `_template.md` (документы, без запуска в боевом контуре).

Без владельца не трогай: миграции БД, деплой, новые зависимости eval, боевую конфигурацию роутера.

## 8. Как работать
Перед единицей возьми аренду на карточку. PR — в `board-agents`, мерж при зелёных проверках по затронутым путям. Закрытый пункт = статус карточки + строка в `docs/plans/done/<module>.md`.
