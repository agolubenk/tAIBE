# queue-rust — ядро очереди на Rust (заготовка)

Первый этап миграции: JSON-RPC 2.0 и WebSocket поверх существующей SQLite-базы ops-консоли.
Сервис читает и пишет `oq_docs`/`oq_events`/`oq_tokens`; запись проверяется тестами, но ещё не переключена на прод-маршруты.

Запуск: `OQ_DB_PATH=../ops-console/data/ops.db QUEUE_RUST_PORT=8798 cargo run`

- `POST /rpc` — JSON-RPC 2.0, Bearer-токен `oq_…`: `queue.ping`, `queue.list`, `queue.get`, `queue.put`, `queue.patch`, `queue.delete`.
- `GET /ws` — WebSocket, `Authorization: Bearer …` или `?token=`; присылает `queue.ready` и `queue.changed`.
- `POST /notify` — временный вход для Node-консоли, пока она пишет в БД: `{collection,id}` → рассылка в WebSocket; `Authorization: Bearer <QUEUE_RUST_INTERNAL_TOKEN>` или owner-токен очереди.

Тесты: `cargo test`. Спека миграции — [`docs/specs/queue-rust.md`](../../docs/specs/queue-rust.md).
