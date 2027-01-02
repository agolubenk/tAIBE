# queue-rust — ядро очереди на Rust

JSON-RPC 2.0, WebSocket и HTTP API `/api/oq/v1` поверх базы очереди: SQLite (как раньше) или Postgres схемы `oq`
(`OQ_STORE=pg` / `dual-pg` + `OQ_PG_URL`; токены и справочник продуктов всегда из SQLite `OQ_DB_PATH`).
В режиме `dual-*` зеркалирование второго хранилища пока не реализовано.

Запуск: `OQ_DB_PATH=../ops-console/data/ops.db QUEUE_RUST_PORT=8798 cargo run`

- `POST /rpc` — JSON-RPC 2.0, Bearer-токен `oq_…` (внутренние вызовы консоли — по `QUEUE_RUST_INTERNAL_TOKEN`): `queue.ping`, `queue.list`, `queue.get`, `queue.put`, `queue.patch`, `queue.delete`, `queue.filesSweep` (итог последней уборки вложений: время, отказ, причина, счётчики; только по `QUEUE_RUST_INTERNAL_TOKEN` или владельцу).
- `GET /ws` (и `/api/oq/v1/ws`) — WebSocket, `Authorization: Bearer …` или `?token=`; присылает `queue.ready` и `queue.changed`.
- `POST /notify` — внутренний вход для Node: `Authorization: Bearer <QUEUE_RUST_INTERNAL_TOKEN>` или owner-токен.
- `GET /api/oq/v1/db/{col}` — список (`?open=1`, `?product=<slug>`), ETag/304; `GET|PUT|PATCH|DELETE /db/{col}/{id}`.
- `GET /api/oq/v1/changes` — полные списки с курсором (`full: true`) и дельта (`?since=<epoch>.<id>`, 410 при resync);
  `?col=`, `?product=`.
- `GET /api/oq/v1/products`, `GET /history/{col}/{id}` (`?limit=`, `?before=`, `?fields=meta`),
  `POST /items/{id}/product`, `POST /work/{id}/product`, `GET /prs` (нужен `OQ_GITHUB_TOKEN` + `OQ_GITHUB_REPO`).
- Правила записи: поля владельца/агента, серверные отметки `agentAt`/`ownerAt`/`blockedAt`, захват входящих
  (12ч TTL, `takeover`/`release`, наследники линии), `answerCmdHash`/`cmdChangedAt`, идемпотентный `systemd-run`,
  `b64`, grilling-оценка, правило `planEnd` (`dueRef`/`dueRefs`/`basePlanEnd`), смена продукта, `?open=1` (open-rule).

Тесты: `cargo test`. Спека миграции — [`docs/specs/queue-rust.md`](../../docs/specs/queue-rust.md).

## Прод-включение

- `OQ_STORE=pg` + `OQ_PG_URL` (роль `oq_console`) — документы и журнал в Postgres досок (`oq.docs`/`oq.events`);
  токены и справочник продуктов — из SQLite консоли (`OQ_DB_PATH`, том `hr_helper_v2_ops_data`).
- `QUEUE_RUST_INTERNAL_TOKEN` — общий секрет Node → Rust; `GET /healthz` проверяет доступ к базе,
  `queue-rust --healthcheck` — для Docker HEALTHCHECK образа (`Dockerfile`).
- Образ публикует CI `.github/workflows/queue-rust-image.yml` (ghcr). Compose, env, nginx, скрипт и пошаговая
  инструкция — [`docs/ops/queue-rust-prod.md`](../../docs/ops/queue-rust-prod.md) и `infra/queue-rust/deploy/`.
