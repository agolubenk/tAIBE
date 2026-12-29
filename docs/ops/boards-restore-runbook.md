# Восстановление бэкапа досок на чистой машине (AC-004, OPS-122)

> **Статус (2026-12-28):** проверено на чистой машине с синтетическим свежим дампом (93 миграции, полный проход
> `restore-check.sh`); прод-дамп и его возраст ≤ 2 ч проверяются на Mac, где лежит `~/t-boards-backups` (на облачной
> машине его нет). Карточка OPS-122 — `periodic`, 30 дней от закрытия (TB-62).

AC-004 (`boards/docs/t-boards-spec.md`): бэкап вне VPS восстанавливается на чистой машине; t-boards поднимается;
возраст последнего бэкапа в любой момент ≤ 2 ч.

## Откуда дамп

- VPS: `/opt/t-boards/backups/latest.dump` — `backup.sh` делает `pg_dump -Fc` каждые 2 ч, проверяет `pg_restore --list`,
  хранит 3 дня.
- Mac: `~/t-boards-backups/t-boards-*.dump` — LaunchAgent `space.hrhelper.t-boards-backup` раз в 2 ч забирает
  `latest.dump` по WireGuard (`boards/deploy/vps/mac/pull-backup.sh`), хранит 14 дней.

## 0. Свежесть (прод-бэкап, на Mac)

```bash
d="$(ls -t ~/t-boards-backups/t-boards-*.dump | head -1)"
ls -l "$d"; date -u
tail -3 ~/t-boards-backups/pull.log
```

AC-004 требует возраст ≤ 2 ч: `now − mtime(d) ≤ 2 h` и в `pull.log` нет `FAILED`. Если дамп старше — сначала разобрать
агента бэкапа, восстановление всё равно можно проверить, но AC-004 не выполнен.

## 1. Восстановление в чистый Postgres (AC-004)

```bash
sh boards/deploy/vps/mac/restore-check.sh [dump]      # по умолчанию — свежий из ~/t-boards-backups
```

Скрипт поднимает одноразовый `postgres:16-alpine`, создаёт роли `oq_owner`/`oq_console` (роли кластерные, в дамп не
входят — как в прод-восстановлении), делает `pg_restore --no-owner`, печатает счётчики и удаляет контейнер. Ждём:

```
migrations <N>
users <N>
workspaces <N>
projects <N>
tasks <N>
oq_guards 3
restore ok: <имя дампа>
```

`migrations` = числу записей `meta/_journal.json` текущей базы (на 28.12 — 93), `oq_guards = 3` — триггеры-защиты
схемы `oq` из миграции 0085. Если в дампе есть строки `oq.*` и триггеры не пускают восстановление — восстановление
`oq` идёт с `--disable-triggers` (см. `docs/ops/owner-queue-move-runbook.md`).

## 2. «t-boards поднимается» — приложение на восстановленной базе

Быстрый полный проход (чистая машина, нужен Docker):

```bash
boards/deploy/vps/selftest.sh <image-tag> <scratch-dir>
```

Гоняет реальный `compose.yml`: пустая база → миграции с нуля, health, сид, TLS, дамп `backup.sh` и восстановление
через `restore-check.sh`, уборка за собой. Это же — репетиция перед выкладкой.

Ручной вариант на восстановленном дампе: поднять `boards/deploy/vps/compose.yml` с нужным образом, но вместо пустой
базы загрузить в `postgres` дамп (роли → `pg_restore --disable-triggers`), затем `GET /api/health` и сверка числа
миграций с журналом (`install.sh` умеет эти проверки — смотреть его шаги health / migrations / seed).

## Прогон 28.12.2026 (чистая облачная машина, без доступа к VPS и Mac)

Прод-дампа на машине нет, поэтому для проверки процедуры и скрипта:

1. `postgres:16-alpine` → роли `oq_*` → 93 SQL-миграции `boards/apps/api/drizzle/` по порядку (0000…0092) → строка
   журнала `drizzle.__drizzle_migrations` по `meta/_journal.json` → одна синтетическая карточка (user/workspace/project/
   column/task).
2. `pg_dump -Fc` → `boards/deploy/vps/mac/restore-check.sh ac004.dump`.

Результат (за ~7 с):

```
migrations 93
users 1
workspaces 1
projects 1
tasks 1
oq_guards 3
restore ok: ac004.dump
```

**Вывод:** скрипт восстановления и цепочка миграций 0000…0092 на чистой машине работают; синтетический дамп
поднимается полностью. Для самой AC-004 остаётся шаг 0–1 на Mac: свежесть реального прод-дампа (≤ 2 ч) и счётчики
на живых данных — облачная машина к `~/t-boards-backups` доступа не имеет.
