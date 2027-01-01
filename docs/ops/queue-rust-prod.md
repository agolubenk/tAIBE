# Включение Rust-ядра очереди на проде (queue-rust)

Спека — [`docs/specs/queue-rust.md`](../specs/queue-rust.md), хранилище — [`docs/specs/owner-queue-move.md`](../specs/owner-queue-move.md).
Файлы выкладки — `infra/queue-rust/deploy/` (overlay compose, env-дополнения, nginx, скрипт). Прод-сервер и compose —
в HR-репозитории (`/opt/hr-helper/infra/docker/docker-compose.contabo.yml`); этот документ — инструкция владельцу,
агент на прод ничего не выкатывает.

## Что включается

| Что | Где |
| --- | --- |
| Сервис `queue-rust` (образ из CI tAIBE) | overlay `docker-compose.queue-rust.yml` поверх compose HR |
| `OQ_STORE=pg`, `OQ_PG_URL` — та же Postgres досок (`oq.*`, роль `oq_console`) | env сервиса `queue-rust` |
| Токены/продукты — SQLite консоли `hr_helper_v2_ops_data:/app/data` | том в overlay |
| `QUEUE_RUST_URL`, `QUEUE_RUST_INTERNAL_TOKEN`, `OQ_RUST_PROXY` | env сервиса `ops-console` в `.env.contabo` + его `environment:` |
| Healthcheck | compose-оверлей проверяет живой TCP-порт `127.0.0.1:8798`; образный `queue-rust --healthcheck` → `GET /healthz` (проверяет БД) как liveness не годится — падает при недоступной базе |
| Прокси `/api/oq/v1/rpc`, `/api/oq/v1/ws` и перевод `/api/oq/v1/db/*` | код ops-console (`OQ_RUST_PROXY=off|rpc|read|all|full`); сам Rust отдаёт полный `/api/oq/v1/*` (db, changes, products, history, files, relay/team/sessions, merge/redeploy/prs, notify 2FA) |
| Сессия владельца консоли (cookie/CSRF) и расшифровка секретов | `OPS_SSO_PRODUCT_URL`, `OPS_SSO_API_URL`, `OPS_SSO_CLIENT_SECRET`, `OPS_ENCRYPTION_KEY` — те же, что у `ops-console` |

## 1. Образ

Push в `board-agents` с изменениями `infra/queue-rust/**` запускает `.github/workflows/queue-rust-image.yml`:
тесты `cargo test --locked`, публикация `ghcr.io/agolubenk/hr-helper-v2-queue-rust:sha-<12>` и дайджест в шаге «Итог».
Дайджест вписывается в `.env.contabo` как `QUEUE_RUST_IMAGE=ghcr.io/agolubenk/hr-helper-v2-queue-rust@sha256:…`.

Пакет ghcr приватный — на VPS `docker login ghcr.io` тем же способом, что уже настроен для образа ops-console.

## 2. `.env.contabo` (дополнения)

```dotenv
QUEUE_RUST_IMAGE=ghcr.io/agolubenk/hr-helper-v2-queue-rust@sha256:<digest>
QUEUE_RUST_INTERNAL_TOKEN=<openssl rand -hex 32>
QUEUE_RUST_URL=http://queue-rust:8798
OQ_RUST_PROXY=rpc
```

`OQ_STORE` и `OQ_PG_URL` уже есть в `.env.contabo` (переезд на Postgres, 25.12) — `queue-rust` читает их же;
`OQ_PG_URL` должен быть строкой подключения роли `oq_console` (триггер `oq.refuse_other_writers` пускает запись
только `session_user = oq_console`).

## 3. `ops-console` в compose HR

В сервисе `ops-console` (файл HR `infra/docker/docker-compose.contabo.yml`) в `environment:` добавить:

```yaml
      QUEUE_RUST_URL: ${QUEUE_RUST_URL:-}
      QUEUE_RUST_INTERNAL_TOKEN: ${QUEUE_RUST_INTERNAL_TOKEN:-}
      OQ_RUST_PROXY: ${OQ_RUST_PROXY:-off}
```

Без этого консоль не узнает адрес Rust (события живут только в процессе Node) и не включит прокси.

## 4. Сервис `queue-rust`

На VPS из `/opt/hr-helper/infra/docker`:

```bash
cp <tAIBE>/infra/queue-rust/deploy/docker-compose.queue-rust.yml .
C=/opt/hr-helper/infra/scripts/prod/contabo-compose.sh
$C -f docker-compose.contabo.yml -f docker-compose.queue-rust.yml config -q   # проверка конфигурации
$C -f docker-compose.contabo.yml -f docker-compose.queue-rust.yml up -d queue-rust
```

(или `bash infra/queue-rust/deploy/enable-prod.sh` — идемпотентная проверка env, копирование overlay, старт и смоук.)

## 5. Проверка

```bash
C=/opt/hr-helper/infra/scripts/prod/contabo-compose.sh
$C ps queue-rust                                   # healthy
$C exec -T queue-rust /usr/local/bin/queue-rust --healthcheck; echo $?   # HTTP /healthz с проверкой БД (healthcheck в compose — только TCP-порт)
$C logs --tail=20 queue-rust                      # [queue-rust] listening on 8798 store=pg
curl -sS -X POST http://127.0.0.1:8797/api/oq/v1/rpc \
  -H "Authorization: Bearer $OQ_TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"queue.ping"}'
# → {"jsonrpc":"2.0","id":1,"result":{"pong":true}}
curl -sS -X POST http://127.0.0.1:8797/api/oq/v1/rpc \
  -H "Authorization: Bearer $OQ_TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"queue.list","params":{"collection":"items"}}' | head -c 200
# → result.docs с теми же документами, что на /queue
```

`/api/health` консоли остаётся `{ok:true}`; `/healthz` Rust отвечает `{"ok":true,"store":"pg"}` (проверяет доступ к базе).
Rust отдаёт полный `/api/oq/v1/*` (db, changes, products, history, files, relay/team/sessions, merge/redeploy/prs,
notify 2FA, ws). В режиме `OQ_RUST_PROXY=full` ops-console проксирует весь этот префикс и WebSocket в Rust, включая
сессионную cookie/CSRF; для SSO-перепроверки и расшифровки секретов контейнеру `queue-rust` нужны те же
`OPS_SSO_*` и `OPS_ENCRYPTION_KEY`, что у `ops-console` (см. overlay compose).

## 6. Постепенный перевод `/api/oq/v1` на Rust

Флаг `OQ_RUST_PROXY` у ops-console (перечитать после рестарта консоли):

| Значение | Что идёт в Rust |
| --- | --- |
| `off` (по умолчанию) | ничего; Node — как раньше (события в Rust всё равно уходят через `/notify`, если задан `QUEUE_RUST_URL`) |
| `rpc` | новые пути прокси: `POST /api/oq/v1/rpc`, `GET /api/oq/v1/ws` (по `oq_`-токену) |
| `read` | + `GET /api/oq/v1/db/:col` и `GET /api/oq/v1/db/:col/:id` для токен-клиентов через `queue.list`/`queue.get` |
| `all` | + записи `PUT/PATCH/DELETE /api/oq/v1/db/:col/:id` через `queue.put`/`queue.patch`/`queue.delete` (только токены; сессии консоли пока в Node) |
| `full` | Весь `/api/oq/v1/*` (включая файлы, merge/redeploy, notify 2FA, cookie/CSRF сессии владельца) и `GET /api/oq/v1/ws` с сессией идут в Rust; Node остаётся только страницей `/queue` и `/queue/assets` |

Переключение: поднять `OQ_RUST_PROXY` на `rpc` → смоук выше → `read` → сравнить ответы с Node (двойной прогон) → `all` → после пересборки контейнера с `OPS_SSO_*` и `OPS_ENCRYPTION_KEY` → `full`.
Откат: вернуть `off` и перезапустить `ops-console`; либо `OQ_RUST_PROXY=off` в `.env.contabo`.
Эти пути (`/files`, relay/team/sessions, merge/redeploy, `/notify` 2FA) уже есть в Rust; до `full` их продолжает обслуживать Node.

Прямая маршрутизация nginx (вместо прокси консоли): `infra/queue-rust/deploy/nginx-queue-rust.conf`
(`/rpc`, `/ws`, `/notify` с ограничением по сети) — опционально, вставляется в `server{}` очереди.

## 7. Откат и риски

- Выключить сервис: `$C -f docker-compose.contabo.yml -f docker-compose.queue-rust.yml rm -sf queue-rust`
  и убрать `QUEUE_RUST_URL`/`OQ_RUST_PROXY` (или поставить `off`) у ops-console.
- Rust пишет в ту же Postgres под `oq_console` и в ту же таблицу `oq.events`; запись сериализуется advisory-блокировкой
  `OQ_LOCK_KEY` (как в Node), поэтому одновременная запись Node и Rust не теряет версии. Всё же до `OQ_RUST_PROXY=full`
  запись браузерной сессией держит Node; Rust получает только чтения и RPC.
- Токены/продукты Rust читает из SQLite консоли; при переезде консоли на другую БД без тома
  `hr_helper_v2_ops_data` Rust не увидит токены — проверка `/healthz` и смоук `queue.ping` это поймают.
- Сессия владельца консоли (cookie/CSRF) в Rust есть; для SSO-перепроверки контейнеру нужны `OPS_SSO_*`, иначе сессия владельца с платформой получит 401 — проверь env перед `full`.
- `?token=` в WebSocket попадает в логи доступа; для страницы / бота предпочтителен `Authorization: Bearer`.

## 8. Состояние на 30.12 (что осталось)

- Весь API `/api/oq/v1/*`, включая WebSocket, в режиме `full` обслуживает Rust (прод переключён).
- Бот очереди переведён на RPC/WebSocket по умолчанию (`OQB_CHANNEL=rpc`): постоянного Chromium нет (CPU ~0.1%,
  память ~80 МиБ). Страница `/queue/classic` в Chromium запускается одноразово только для скриншотов «Хода работ» и
  его отчёта — `RpcMirror._withPage` (свободный профиль в `/tmp`, таймауты 90/120 с).
- Рендер страницы `/queue` и `/queue/assets` пока отдаёт Node — спека допускает «оставить Node только как статический
  сервер страницы»; перенос рендера и публичных прототипов в Rust — опционально.
- Удаление мёртвого fallback-кода очереди из ops-console (`OQ_RUST_PROXY=off` больше не нужен) — следующий шаг,
  после наблюдения за ботом на RPC.
