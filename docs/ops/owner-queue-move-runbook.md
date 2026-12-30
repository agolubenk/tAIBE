# Очередь задач — ранбук переезда хранилища (TB-28, карточка (c))

Спека — [`docs/specs/owner-queue-move.md`](../specs/owner-queue-move.md) v1.0 (утверждена владельцем 14.11).
Шаги на VPS выполняет владелец: у release нет shell на VPS (OPS-19). Каждый шаг, меняющий конфигурацию прода, —
пунктом владельцу и с «да»; каждый переход режима — по правилу ворот §7 спеки (≥ 48 ч, 0 расхождений сверки, 0 ответов
5xx на `/api/oq/v1`).

**Что уже есть (проверено):**
- Фаза 0: миграция досок `0085_t_boards_oq_schema.sql` — схема `oq`, роли `oq_owner`/`oq_console`, таблицы
  `oq.docs`, `oq.events`, `oq.files`, триггеры, пускающие запись только `session_user = oq_console`. Выкачено на d4dev
  (выкладка 15.11, 86 миграций).
- Код консоли (tAIBE): `OQ_STORE` (`sqlite` · `dual-sqlite` · `dual-pg` · `pg`), `OQ_PG_URL`, `OQ_STORE_FORCE`,
  advisory-блокировка, воркер зеркала, сверка (окно 15 мин / полная сутки), `oq-cli copy`/`verify`, смена продукта
  строки «Хода работ» (`POST /api/oq/v1/work/:id/product`). См. `infra/ops-console/README.md`, «Хранилище очереди в
  Postgres досок».
- Зеркало в прод **не включается до фазы 2 (раздел 5)**: по умолчанию `OQ_STORE=sqlite`, поведение прежнее.

**Что впереди:** шаги 1–4 готовят VPS и сеть; переходы фаз 2–4 — отдельными пунктами владельцу после «да» и ворот.

## 0. Фактический путь переезда (25.12)

Переезд завершён **прямым переходом**, без фаз с зеркалом: консоль остановлена, сделана копия `sqlite → pg` (одноразовый контейнер с `--memory 2g`: на штатных 512 МБ `copy` падает по OOM — в копии в память собирался весь журнал событий), затем в `.env.contabo` выставлен `OQ_STORE=pg`, консоль поднята и возвращена в `oq_net`; `pg_hba` сужен до `t_boards`/`oq_console` и `reject`. Фазы 2–4 ниже — плановый путь с зеркалом, оставлен для отката и справки.

Копия при остановленной консоли на VPS HR:
```bash
C=/opt/hr-helper/infra/scripts/prod/contabo-compose.sh
ENV=/opt/hr-helper/infra/docker/.env.contabo
$C stop ops-console
docker run --rm --memory 2g --memory-swap 2g --volume hr_helper_v2_ops_data:/app/data \
  --env-file "$ENV" --network oq_net -e NODE_OPTIONS=--max-old-space-size=1536 \
  hr-helper-v2-ops-console:local node server-dist/oq-cli.mjs copy sqlite pg
$C up -d ops-console
```

## 1. Сеть `oq_net` и доступ роли

Создать внутреннюю сеть (подсеть — любая свободная в VPS, ниже `OQ_NET_CIDR`; узнать после создания:
`docker network inspect oq_net --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'`):

```bash
docker network create --internal --subnet 10.79.0.0/28 oq_net
```

Подключить к сети:

- Postgres досок — сервис `postgres` в `/opt/t-boards/compose.yml`: внешняя сеть `oq_net` с адресом `10.79.0.2`
  объявлена в `boards/deploy/vps/compose.yml` (ветка `board-agents`); `install.sh` создаёт сеть, если её нет, и
  освобождает адрес, если его занял `queue-rust`. До выкладки с этим `compose.yml` — `docker network connect --ip
  10.79.0.2 oq_net t-boards-postgres-1` до ближайшего пересоздания.
- `ops-console` — сервис в `infra/docker/docker-compose.contabo.yml` (репозиторий HR): та же внешняя сеть `oq_net`;
  проброс `OQ_STORE`, `OQ_PG_URL`, `OQ_STORE_FORCE` в `environment` из `.env.contabo`.

Пароль и `LOGIN` роли `oq_console` (секрет — только в VPS, не в git):

```bash
docker exec -i t-boards-postgres-1 psql -U t_boards -d t_boards \
  -c "ALTER ROLE oq_console LOGIN PASSWORD '<секрет>';" \
  -c "ALTER ROLE oq_console SET lock_timeout = '5s', statement_timeout = '10s', idle_in_transaction_session_timeout = '10s';"
```

`pg_hba` (`$OQ_NET_CIDR` — подсеть `oq_net`, `10.78.0.0/28` — сеть `tb` досок). **Важно:** образ `postgres:16-alpine`
при заданном пароле сам добавляет в `pg_hba.conf` строку `host all all all scram-sha-256` — она пускает кого угодно
откуда угодно и, стоя выше, делает ограничения ниже инертными. Её нужно **заменить/закомментировать**, а не дописывать
правила после неё:

```
# существующие локальные (unix-socket) строки оставить
host t_boards t_boards 10.78.0.0/28 scram-sha-256
host t_boards oq_console $OQ_NET_CIDR scram-sha-256
host all all all reject
```

Применить: `docker exec t-boards-postgres-1 psql -U t_boards -c 'SELECT pg_reload_conf()'`. Проверить, что правила
разобраны и нет ошибок: `docker exec t-boards-postgres-1 psql -U t_boards -c 'SELECT line_number, type, database, user_name, address, auth_method, error FROM pg_hba_file_rules ORDER BY line_number'`.
Проверка подключения с консоли: `oq-cli verify sqlite pg` (шаг 2; на пустой схеме `oq` вернёт код 1 с расхождениями —
это ожидаемо, а вот отказ подключения или ошибка схемы нет) ролью
`postgres://oq_console:<секрет>@postgres:5432/t_boards` (имя хоста — как в `oq_net` для контейнера досок; при
отдельной сети — IP контейнера). Снаружи `oq_net` подключение `oq_console` должно получать отказ.

## 2. Дамп схемы `oq` каждые 15 минут

В `/opt/t-boards/backup.sh` сейчас один интервал (`TB_BACKUP_EVERY`, хранение 3 дня). Нужен второй цикл: `pg_dump -n oq
-Fc` каждые 15 минут, хранение 24 часа, в тот же каталог бэкапов (имя `oq-<время>.dump`). Если дамп дольше минуты —
архив WAL (замер в карточке). Восстановление `oq` — с `--disable-triggers` (триггеры откажут всем, кроме
`oq_console`), затем шаг выдачи `LOGIN`/пароля роли роли выше.

Проверка восстановления (свой контейнер, не прод): `docker run --rm postgres:16` → создать роли `oq_owner`,
`oq_console` (как в `boards/deploy/vps/mac/restore-check.sh`) → `pg_restore --disable-triggers` → сверить число
документов и событий. Для репетиции — синтетическая база того же размера (прод-`ops.db` содержит личные заметки
владельца).

## 3. Замеры до фазы 1

- Базовый p95 `GET /api/oq/v1/db/items` и `PUT` — до деплоя консоли с `OQ_STORE` (иначе «до» измерит новый путь
  записи).
- Пик RSS Postgres досок под опросом очереди (лимит 256m; выше 70 % — поднять до 512m после проверки RAM VPS).
- Размер и длительность дампа `oq`; время перезапуска контейнера и восстановления.

## 4. Фаза 1 — деплой консоли в `sqlite`

1. Мёрж PR консоли (tAIBE → близнец HR) и выкатка (`m-` пункт владельцу, проба `/queue` и бота).
2. В `.env.contabo`: `OQ_STORE=sqlite` (или пусто), `OQ_PG_URL` можно уже вписать — в `sqlite` не читается.
3. Дымовой прогон контракта в режиме `sqlite`:

```bash
# из checkout репозитория на VPS или Mac (скрипт не входит в образ консоли — Dockerfile собирает только сервер и oq-cli)
OQ_SMOKE_URL=http://127.0.0.1:8797 OQ_SMOKE_AGENT_TOKEN=<agent> OQ_SMOKE_OWNER_TOKEN=<owner> \
  node infra/ops-console/scripts/oq-smoke.mjs
```

Ворота фазы 2: ≥ 48 ч в `sqlite`, 0 расхождений (сверки ещё нет — она включается в фазе 2), 0 ответов 5xx.

## 5. Фаза 2 — перекос продукта, копия, `dual-sqlite`

1. **Перекос продукта** (22 строки `w-taibe-*` с продуктом hr-helper) — до копии, через консоль владельца:
   `POST /api/oq/v1/work/<id>/product` с `{ "to": "taibe", "reason": "перекос продукта TB-28" }` (или страница
   `/queue` → выбор продукта на строке, когда он появится в UI). Список — `GET /db/work` с токеном, видящим оба
   продукта; проверить, что у `w-taibe-*` `product = taibe`.
2. **Копия** SQLite → Postgres с отчётом (запускать в контейнере консоли, где есть оба адреса):

```bash
docker compose … exec ops-console node server-dist/oq-cli.mjs copy sqlite pg
docker compose … exec ops-console node server-dist/oq-cli.mjs verify sqlite pg   # 0 расхождений, код 0
```

3. Включить зеркало: `OQ_STORE=dual-sqlite` в `.env.contabo`, перезапуск консоли. Консоль остаётся на SQLite;
   зеркало догоняет журнал, сверка — окно 15 мин, полная раз в сутки. `oq_mirror_fail` в журнале — 0.
4. Ворота фазы 3: ≥ 48 ч с 0 расхождений и 0 ответов 5xx, «да» владельца.

## 6. Фаза 3 — `dual-pg`

1. Остановить консоль; дождаться, что зеркало догнало: `verify` показывает 0 расхождений (при необходимости
   `copy sqlite pg` — повтор безопасен).
2. `OQ_STORE=dual-pg` в `.env.contabo`, старт. При старте консоль сама делает `setval` последовательности событий и
   откажется стартовать, если Postgres отстаёт от SQLite по `max(id)`; принудительный старт — `OQ_STORE_FORCE=1`
   (только шаг ранбука, снять после восстановления; пишется в журнал при каждом старте).
3. Первичное — Postgres, зеркало — SQLite. Прогнать `oq-smoke.mjs` (включая запись и 409) и `verify`.
4. Ворота фазы 4: ≥ 48 ч, 0 расхождений, 0 ответов 5xx, решение по байтам вложений (S3 досок или том консоли —
   по замеру; до решения фаза 4 не включается), дамп `oq` каждые 15 мин, восстановление проверено, «да» владельца.

## 7. Фаза 4 — `pg`

1. `OQ_STORE=pg`, перезапуск. SQLite-файл — архив только для чтения 30 дней (решение Q-3); удаление — только с
   разрешения владельца.
2. Финальный `oq-smoke.mjs`, `queue_focus.py` до/после — diff пустой, Нерв доставляет `owner.answer`.

## Откат

- Из `dual-pg` в `dual-sqlite`: стоп → догнать зеркало → `verify sqlite pg` 0 → `OQ_STORE=dual-sqlite` → старт.
  Проверка отставания и `setval` при старте работают только при Postgres-первичном — перед откатом догон и `verify`
  обязательны вручную (потерять хвост иначе можно).
- Из `pg` в `dual-pg`: `copy pg sqlite` (та же команда, обратное направление) → `verify` → `dual-pg`.
- Откат сети не нужен: пустая `oq_net` безвредна.
- В любом режиме `sqlite` консоль к Postgres не подключается; сбой Postgres в `dual-sqlite` выключает зеркало,
  очередь отвечает из SQLite.

## Пробы после каждого шага

- `/queue` и бот отвечают; `GET /api/oq/v1/db/items` — 200.
- `oq-cli verify sqlite pg` — 0 расхождений.
- Журнал консоли: нет `[oq-mirror]` ошибок, `oq_mirror_fail` — 0 (или докопировано за час).
- Дымовой прогон `infra/ops-console/scripts/oq-smoke.mjs` — зелёный.
