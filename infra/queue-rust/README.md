# queue-rust — ядро очереди на Rust (заготовка)

Первый этап миграции: JSON-RPC 2.0 и WebSocket поверх существующей SQLite-базы ops-консоли.
Пока сервис читает `oq_docs`/`oq_tokens`, не подключён к прод-маршрутам.

Запуск: `OQ_DB_PATH=../ops-console/data/ops.db QUEUE_RUST_PORT=8798 cargo run`

- `POST /rpc` — JSON-RPC 2.0, Bearer-токен `oq_…`: `queue.ping`, `queue.list`, `queue.get`.
- `GET /ws` — WebSocket, `Authorization: Bearer …` или `?token=`; присылает `queue.ready` и `queue.changed`.
- `POST /notify` — временный вход для Node-консоли, пока она пишет в БД: `{collection,id}` → рассылка в WebSocket; `Authorization: Bearer <QUEUE_RUST_INTERNAL_TOKEN>` или owner-токен очереди.

Тесты: `cargo test`. Спека миграции — [`docs/specs/queue-rust.md`](../../docs/specs/queue-rust.md).
