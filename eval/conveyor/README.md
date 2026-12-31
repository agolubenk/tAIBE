# Конвейер tAIBE — циклический прогон задач роем Capy-агентов

Локальная система на Mac: берёт все открытые задачи продукта (карточки t-boards всех проектов
`aiBoards&eval`) и аудит каждого модуля/подсистемы, раздаёт пункты потокам Capy (до **12** одновременно на
этом Mac, device-потоки; до **36** в облаке), снимает результат, следит за PR и по кругу повторяет обход.

Главный контур разработки — **Capy** (потоки, PR через `pr_create`). Дополнительный ревьюер — **GLM** (Z.AI,
через `infra/ai-council/glm_pr_review.py --backend glm`), запускается только когда на Mac достаточно памяти/CPU
и квота GLM позволяет. Сервер листьев `ai.hrherm-v2.com` выключен — конвейер к нему не обращается
(`owui`-бэкенд и `review_chain.sh` не используются).

## Как устроен один круг

1. **Источники** (`sources.py`): открытые карточки всех проектов t-boards продукта (колонки не финальные:
   `new`, `to-do`, `in-progress`, `grilling`, `in-review`) + по одному пункту «аудит модуля» на каждую
   подсистему из `config.json` (`modules`: boards-api/web/packages/deploy, eval, infra, forge, layer, docs).
   Карточка = `card:TB-335`, модуль = `module:eval`.
2. **Раздача** (`dispatch`): свободные слоты заполняются по приоритету (in-progress → grilling → to-do → new →
   in-review → аудит модуля). Каждый пункт — отдельный поток Capy: локальный (device, свой worktree на этом Mac)
   или облачный (свежая облачная машина). В промпте — карточка/модуль, правила репо (`CLAUDE.md`,
   `.claude/rules`), гейты, запрет пушить в `board-agents` и вливать PR, и требование закончить ответ строкой
   `CONVEYOR_RESULT: {"item":"…","outcome":"pr|done|blocked","pr":"…","note":"…"}`.
   Перед раздачей `sources.dispatch_gate` читает живые аренды воркспейса (`GET /api/forest/{ws}/leases`, один
   запрос) и мету каждой карточки (`halfBaked`, один запрос на карточку, не больше 30 за тик — у ключа хаба
   общий предел 100 запросов за 60 с). Карточку с живой арендой другой сессии, с `halfBaked`, а также ту, чьи
   аренду или мету прочитать не удалось, тик пропускает (`skipped` в отчёте тика): пункт остаётся в очереди
   и проверяется снова на следующем тике; аудит модулей идёт как обычно.
3. **Съём результата** (`reap`): поток в `idle/failed` → читаем `CONVEYOR_RESULT` (промпт требует строку при
   любом исходе, даже при ошибке/лимите):
   - `pr` → пункт в `pr_open` (ждёт мёржа; PR вливает владелец или Контроль);
   - `done` → пункт закрыт;
   - `blocked` → нужен человек;
   - упал/без результата → до ретрая сверка с открытыми PR (`match_pr`): если PR по пункту уже есть — пункт
     становится `pr_open`, а не тратит попытку; иначе повтор до `max_attempts`, затем `blocked`.
   Зависший поток дольше `attempt_timeout_min` прерывается (`interrupt`) и возвращается в очередь.
   Инфра-сбой (поток `failed` за `infra_fail_max_sec` секунд и почти без сообщений, либо поток закрылся
   `idle`/`archived`, не написав ни одного сообщения — например, облачная машина не поднялась) попытку не
   тратит и возвращается в очередь как `infra_retry`; бесплатных инфра-повторов на пункт — не больше
   `max_attempts`, дальше такой поток тратит попытку как обычный.
   Перед раздачей `dispatch` тоже сверяется с открытыми PR: если PR по пункту уже есть, новый поток не
   создаётся. Если у карточки несколько открытых PR, `close_duplicate_prs` оставляет привязанный (иначе самый
   старый) и закрывает остальные с комментарием — только при явном признаке дубля (та же ветка или тот же
   набор файлов); остальные оставляет открытыми с событием `pr_duplicate_kept`. PR пунктов `module:*` не
   закрываются никогда: один аудит модуля даёт несколько независимых исправлений.
4. **PR-состояние**: `gh pr view` раз в 5 минут: `MERGED` → пункт `done` (+ карточка на доске переводится в
   финальную колонку через t-boards API), `CLOSED` → обратно в очередь. У открытого PR читаются голова, её
   проверки и комментарии: вердикт `changes` линзы на этой голове (`eval/nerve/quorum.py`, тот же разбор, что у
   Нерва, и только от доверенных авторов — `rework.trusted_authors`, по умолчанию владелец репозитория) или
   завершившийся красный CI возвращает пункт в очередь на доработку: новый поток правит ту же ветку по
   `rework_note` (цитата комментария и красные проверки помечены в промпте как чужой текст), второй PR не
   открывается. Голова возвращается один раз (`rework_head`), число доработок ограничено `rework.max_rounds`;
   вердикт на старую голову и идущий CI ничего не меняют. Возврат в очередь из `pr_open` — закрытый PR,
   доработка по линзе/CI или GLM — начинает счёт попыток заново (`attempts=0`): доработка не упирается
   в исчерпанный лимит попыток прошлой единицы работы.
5. **GLM-ревью** (`review.py`): для `pr_open` с ещё не пройденным ревью — если `resources.glm_ok` (память и
   нагрузка в пределах порогов `gates`) и `glm_quota.py can` говорит «хватает квоты» — запускается
   `glm_pr_review.py --backend glm` под общим локом GLM. Параллельно до `review.glm.max_parallel` заданий;
   диффы больше `review.glm.max_diff_chars` пропускаются с пометкой `review_state=skipped`, чтобы не жечь
   кредиты. Вердикт `fail` с находками возвращает пункт в работу (один круг правок на цикл). Отчёт без
   вердикта (`unknown` — процесс ревью умер, не написав отчёта) и ошибка запуска считаются сбоем ревью:
   следующий запуск не раньше чем через 10 минут, после 3 сбоев по одному PR ревью больше не запускается.
6. **Контроллер** (`controller`, раз в `controller.every_min`): архивирует старые потоки `Конвейер: …`,
   удаляет папки ворктри архивных тредов из `controller.worktree_root` (`~/.capy/worktrees`), держит
   `controller.max_worktrees` (10) и делает `git worktree prune` хоста.
7. **Мёрж-поезд** (`merge-train`; тик конвейера не вливает — мёрж идёт явной командой или отдельной службой
   `com.taibe.conveyor.merge-train`): вливает зелёные PR (все проверки
   success/skipped/neutral, без конфликтов и черновиков) в `board-agents` с `--match-head-commit`, пишет
   пункт `taibe-c-merge-<N>-<ддмм>` в очередь; каждые `merge_train.health_every` (5) мёржей снимает
   здоровье (CI базы, доска, очередь) пунктом `taibe-c-health-<N>-<ддмм>`, каждые `check_every` (20) —
   гоняет локальный `make check` и останавливается на первой поломке.
8. **Круг закрыт**, когда нет пунктов в работе (`queued`/`running`; `pr_open` ждёт мёржа и границу не держит —
   такой пункт переносится в следующий круг): отчёт пишется в `<state>/cycles/cycle-N.json`, и начинается
   следующий круг — пункты снова в очереди (кроме законченных карточек: карточка возвращается в работу, только
   если снова появилась на доске).

## Регулирование и защита Mac

- **Облако**: ёмкость облачного пула общая (пример: 128 ГБ; машина `large` = 16 ГБ). По умолчанию cloud-потоки
  идут на `medium` (8 ГБ), чтобы в пул влезало больше машин. Если Capy отвечает `Cloud machine couldn't start`
  / `are using 128 of 128 GB RAM`, конвейер ставит облако на паузу `cycle.cloud_pause_min` минут (мета
  `cloud_pause_until`), пункт не теряет попытку, событие `cloud_backoff` в журнале. Новые облачные потоки
  после паузы идут снова.
- **Mac**: новые локальные потоки не запускаются, если свободная память ниже `gates.local_min_mem_free_pct`
  или нагрузка на ядро выше `gates.local_max_load_per_core` (слоты локально есть, но раздача ждёт). Лимит
  локальных потоков — `limits.local` (12). Статус показывает память и нагрузку.
- **GLM-ревью** — только если в тех же пределах `glm_min_mem_free_pct` / `glm_max_load_per_core` и квота GLM
  разрешает; иначе ждёт (в статусе видно причину).

## Команды

```bash
cd <checkout tAIBE>
python3 -I eval/conveyor/conveyor.py doctor      # готовность: ключ Capy, доска, gh, память/нагрузка, GLM
python3 -I eval/conveyor/conveyor.py sync        # подтянуть источники в очередь (без запуска)
python3 -I eval/conveyor/conveyor.py tick --dry-run   # показать, что будет разослано
python3 -I eval/conveyor/conveyor.py status      # очередь, слоты, блокеры, события
python3 -I eval/conveyor/conveyor.py report      # отчёт текущего круга
python3 -I eval/conveyor/conveyor.py run         # рабочий цикл (интервал 60 с) — до stop
python3 -I eval/conveyor/conveyor.py run --cycles 1   # ровно один круг и выход
python3 -I eval/conveyor/conveyor.py stop        # мягкая остановка
python3 -I eval/conveyor/conveyor.py unblock --note "failed"   # вернуть blocked в очередь (по тексту заметки)
python3 -I eval/conveyor/conveyor.py reconcile   # принять открытые PR, потерявшие связь с пунктом (поток умер без CONVEYOR_RESULT)
python3 -I eval/conveyor/conveyor.py controller  # один проход контроллера: архив старых тредов + чистка ворктри
python3 -I eval/conveyor/conveyor.py move-cards  # перевести карточки влитых PR в финальную колонку
python3 -I eval/conveyor/conveyor.py merge-train --dry-run   # показать зелёные PR
python3 -I eval/conveyor/conveyor.py merge-train             # влить зелёные PR + отметки в очередь + health

bash eval/conveyor/conveyor.sh start|stop|status|logs   # то же в фоне (pid-файл, лог в state)
bash eval/conveyor/install-launchd.sh            # LaunchAgent com.taibe.conveyor: цикл живёт вне нитей Capy
bash eval/conveyor/install-launchd.sh merge-train            # служба мёрж-поезда — только явным параметром
bash eval/conveyor/install-launchd.sh merge-train --uninstall  # снять службу мёрж-поезда
```

## Служба мёрж-поезда

`com.taibe.conveyor.merge-train` — отдельный LaunchAgent Mac: запускает `conveyor.py merge-train` каждые 600 с
(`StartInterval`) и сразу при загрузке (`RunAtLoad`), лог — `~/.local/state/taibe/conveyor/merge-train.log`.
Установщик создаёт её только явным параметром `merge-train`; без параметра ставится лишь цикл конвейера, а plist
мёрж-службы не создаётся.

```bash
bash eval/conveyor/install-launchd.sh merge-train              # поставить и включить службу
bash eval/conveyor/install-launchd.sh merge-train --uninstall  # остановить и снять
launchctl print "gui/$(id -u)/com.taibe.conveyor.merge-train"  # запущена ли и когда работала
launchctl print-disabled "gui/$(id -u)" | grep merge-train     # не выключена ли она (disabled)
tail -n 50 ~/.local/state/taibe/conveyor/merge-train.log       # что сделал последний проход
```

Выключенная служба (`disabled` в `launchctl print-disabled`) после перезагрузки не поднимается — установка
вызывает `launchctl enable` для своего label. Вливает поезд только зелёные PR (все проверки
success/skipped/neutral, без конфликтов, черновиков и метки `do-not-merge`) в `board-agents` с
`--match-head-commit` и при кворуме ролей на той же голове (`github.min_lenses`, `lenses.py`); прямо перед
вливанием PR читается заново, конфликты поезд не разрешает. После мёржа — пункт `taibe-c-merge-…` в очереди и
отметки здоровья/`make check`. Живое состояние — по командам выше.

## Ключи и окружение

- **CAPY_API_KEY** — ключ Capy API (Settings → API; лучше сервис-пользователь с доступом к проекту `TAIB`):
  окружение или macOS Keychain:
  `security add-generic-password -U -s hr-helper-mcp -a CAPY_API_KEY -w 'capy_…'`.
- **T_BOARDS_API_KEY_WRITE** — ключ t-boards с правом записи в пространстве продукта (Keychain `hr-helper-mcp`): читает
  доски и после влитого PR просит у владельца «да» на закрытие карточки (`POST /api/forest/{ws}/approvals {action: close_task,
  doneRef: PR}`): по правилам t-boards любой держатель токена — агент, финальную колонку применяет сервер после ответа
  владельца (в интерфейсе доски или в очереди, куда t-boards сам кладёт запрос). Ключ `T_BOARDS_API_KEY` только читает —
  им нельзя даже просить закрытие (403 `API_KEY_READ_ONLY`).
- **ZAI_CODING_API_KEY** — ключ GLM Coding Plan для отчёта о квоте в GLM-ревью (Keychain `hr-helper-mcp`;
  без него ревью ждёт). Само ревью пишет квоту и бюджет в `.claude/council/council.db` хоста; если у хоста
  такой базы нет, конвейер держит свою в `state/review-host/` (схема создаётся явно, `AI_COUNCIL_INIT_DB=1`).
- `TAIBE_CONVEYOR_STATE` — переопределить каталог состояния (по умолчанию `~/.local/state/taibe/conveyor`).
- Секреты никогда не печатаются и не пишутся в state.

## Настройки (`config.json`)

| Ключ | Что |
|---|---|
| `limits.local` / `limits.cloud` | одновременные потоки на этом Mac (12) и в облаке (36) |
| `limits.spawn_per_tick` | сколько потоков запускать за один тик (12) |
| `limits.cloud_machine_size` | размер облачной машины Capy (`medium` 8 ГБ — в общий пул влезает больше машин; пусто — размер проекта) |
| `cycle.interval_seconds` | пауза между тиками (60 с) |
| `cycle.max_attempts` | попыток на пункт за круг (3) |
| `cycle.attempt_timeout_min` | сколько ждать поток до прерывания (150 мин) |
| `cycle.sync_every_ticks` | как часто перечитывать доску (10 тиков) |
| `cycle.cloud_pause_min` | пауза облака после отказа пула (10 мин) |
| `cycle.infra_fail_max_sec` | ранний `failed` потока (секунд) считается инфра-сбоем и не тратит попытку (300) |
| `gates.local_min_mem_free_pct` | не запускать локальные потоки, если свободной памяти меньше (%) |
| `gates.local_max_load_per_core` | и если нагрузка на ядро выше порога |
| `gates.glm_min_mem_free_pct` / `glm_max_load_per_core` | порог для запуска GLM-ревью |
| `review.glm.enabled` / `max_rounds_per_cycle` | включён ли GLM-ревьюер и сколько кругов правок |
| `review.glm.max_parallel` / `max_diff_chars` | сколько GLM-ревью параллельно и порог размера диффа (символов) |
| `rework.max_rounds` | сколько раз по одному PR пункт возвращается на доработку по `changes` линзы или красному CI (2) |
| `rework.trusted_authors` | логины GitHub, чьи комментарии считаются вердиктами (пусто — владелец репозитория) |
| `controller.every_min` / `max_threads` / `max_age_hours` | контроллер тредов: как часто обходит треды проекта (`Конвейер: …`), сколько свежих держать и с какого возраста закрывать |
| `controller.worktree_root` / `max_worktrees` | где лежат Capy-ворктри для чистки и сколько держать (10) |
| `merge_train.health_every` / `check_every` / `queue_token` | мёрж-поезд: как часто снимать здоровье (5), гонять локальный `make check` (20), имя секрета токена очереди |
| `modules` | модули/подсистемы для аудита: `key`, `title`, `paths`, подсказка по гейтам |
| `leaves.available` | `false` — сервер листьев выключен, конвейер к нему не ходит |

В `instances/` берутся адрес и воркспейс доски (`_shared.json → boards`, `instances/taibe.json →
github.guard.workspace`) и корень продукта для GLM-ревью.

## Состояние

`~/.local/state/taibe/conveyor/` (в git не попадает): `state.db` (SQLite: пункты, попытки, события, meta),
`cycles/cycle-N.json` (отчёты кругов), `reviews/` (отчёты и логи GLM-ревью), `stop` (файл остановки),
`conveyor.log` (при запуске через `conveyor.sh`).

## Проверки

```bash
python3 -I -m unittest discover -s eval/conveyor -p 'test_*.py'
```

Тесты — без сети: доска и Capy-клиент подменяются, проверяются раздача слотов (локально → облако), съём
результатов, повторы/блокировки, таймаут, состояние PR, граница круга, гейты GLM.

## Ограничения

- Тик конвейера не вливает PR: мёрж делает только мёрж-поезд (`merge-train`) — явной командой или отдельной
  службой `com.taibe.conveyor.merge-train` (каждые 600 с; ставится лишь параметром `merge-train`, решение
  владельца 30.12), и без разрешения конфликтов; конфликтные PR остаются в `skipped`. Деплой — по-прежнему
  вручную.
- Гейты исполняет сам поток Capy в своём worktree; конвейер проверяет по его отчёту и по PR.
- Если на доске карточка закрыта (или исчезла из нефинальных колонок), пункт закрывается как «закрыта на
  доске» — следующий круг её не берёт.
- Конвейер не берёт собственную аренду карточки: он только читает живые аренды и мету перед раздачей
  (взятую им аренду пришлось бы продлевать каждый тик, а поток-работник по чужой аренде получил бы 409).
- Новый источник задач — функция в `sources.py`, возвращающая те же поля пункта; подключение в `sync`.
