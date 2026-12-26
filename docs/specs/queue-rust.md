# Очередь на Rust: JSON-RPC 2.0 и WebSocket

## Зачем

Веб-страница `/queue` сейчас опрашивает `/api/oq/v1/db/<коллекция>` каждые 4 секунды (30 в фоне), а Telegram-бот
запускает headless Chromium и читает DOM той же страницы. Оба клиента получают данные через HTTP-опрос и
рендеринг, поэтому изменение на сервере доходит до них с задержкой, а бот занимает сотни мегабайт памяти.

Цель миграции: один быстрый сервис на Rust поверх существующего хранилища очереди, который отдаёт данные по
JSON-RPC 2.0 (агенты, бот, скрипты) и держит WebSocket-подписку (веб-страница, бот), без промежуточного DOM
и без периодического опроса.

## Архитектура

```
веб /queue ──WebSocket──┐
агенты, бот ─JSON-RPC───┼── queue-rust ── SQLite oq_docs / oq_tokens
внутренние события ─────┘        │
                         broadcast-канал
```

- `queue-rust` читает и (после следующих фаз) пишет ту же базу, что и Node-консоль.
- Авторизация — существующие токены `oq_…` из `oq_tokens` (sha256 в базе), продуктовые права как в
  `infra/ops-console/server/queue/products.ts`.
- Событие об изменении коллекции уходит всем подписчикам WebSocket; клиент сам решает, перечитать ли коллекцию.

## Протокол

### JSON-RPC 2.0 (`POST /rpc`)

Заголовок `Authorization: Bearer oq_…`.

| метод | параметры | ответ |
| --- | --- | --- |
| `queue.ping` | — | `{ "pong": true }` |
| `queue.list` | `{ collection: "items" \| "checks" \| "work" }` | `{ collection, docs: Doc[] }` |
| `queue.get` | `{ collection, id }` | `Doc \| null` |

`Doc` = `{ id, data, version, updatedAt, createdAt, product }`. Чужой продукт неотличим от отсутствующего
документа: `queue.get` возвращает `null`, `queue.list` его не включает.

Ошибки — стандартный объект JSON-RPC: `-32601` неизвестный метод, `-32602` неверные параметры,
`-32003` нет области чтения. Отсутствующий или просроченный токен — HTTP 401 и код `-32001`.

Запись (фаза 2, в работе): `queue.put` — заменить документ, `queue.patch` — слить поля, `queue.delete` — удалить. Параметры: `{ collection, id, data, ifVersion?, ifAnswerAt? }`. Проверяются права областей `agent`/`owner`, поля владельца в `checks`, версия, продукт, grilling-оценка; изменения пишутся в `oq_events` и рассылаются в WebSocket. Ещё не перенесены: захват входящих (`takeover`/`release`), `guardPlanEnd`, пересчёт `answerCmdHash` и идемпотентная нормализация команд.

### WebSocket (`GET /ws`)

Подключение с `Authorization: Bearer oq_…` или `?token=oq_…`. Сразу после upgrade сервис присылает:

```json
{ "jsonrpc": "2.0", "method": "queue.ready", "params": { "actor": "token:…", "products": ["hr-helper"] } }
```

При изменении коллекции — уведомление:

```json
{ "jsonrpc": "2.0", "method": "queue.changed", "params": { "collection": "items", "id": "…" } }
```

Клиент в ответ сам решает, нужен ли ему свежий снимок (обычно — `queue.list` или страница сама вызывает
`__oqRefresh`). Пока веб-страница подключается к Node-консоли, Node отправляет события в `POST /notify`
Rust-сервиса.

### Внутренний вход (`POST /notify`)

До перевода записи в Rust Node-консоль после успешной записи в БД уведомляет сервис:

```http
POST /notify
Authorization: Bearer <QUEUE_RUST_INTERNAL_TOKEN>
Content-Type: application/json

{ "collection": "items", "id": "taibe-m-93" }
```

Если `QUEUE_RUST_INTERNAL_TOKEN` не задан, принимается owner-токен очереди. Эндпоинт не публикуется наружу.

## Фазы миграции

1. **Фундамент (сделано, PR #886).** Сервис, чтение `items/checks/work`, JSON-RPC и WebSocket, продуктовые
   права, юнит-тесты. Прод-трафик ещё идёт через Node.
2. **Запись и события (частично).** `queue.put/patch/delete`, ответы владельца и grilling-оценка, запись в `oq_events`,
   вызов `POST /notify` из Node на каждое изменение. Переключение страницы `/queue` на WebSocket-подписку
   (через прокси Node на первом этапе или напрямую).
3. **Бот без Chromium.** `infra/owner-queue-bot` читает очередь через JSON-RPC и подписывается на WebSocket,
   формирует карточки из данных, а не из DOM; Playwright/Chromium удаляются из образа.
4. **Прод-переключение.** Проксирование `/api/oq/v1/rpc` и `/api/oq/v1/ws` на Rust, затем отключение
   Node-реализации очереди и удаление дублирующего кода.

## Проверка

- `cargo test` в `infra/queue-rust`: токены, видимость продуктов, отказ чужим токенам.
- `cargo build`.
- Смоук на тестовой SQLite: `queue.list/get`, 401 без токена, `queue.ready` по WebSocket.
- Целевые метрики после фаз 2–3: страница получает изменения без 4-секундного опроса; бот отвечает без
  запуска Chromium и без чтения DOM.
