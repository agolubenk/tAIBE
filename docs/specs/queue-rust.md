# Очередь на Rust: JSON-RPC 2.0, WebSocket и HTTP API

> **Статус (2027-01-02):** ✅ код `infra/queue-rust` и прод-включение (`OQ_RUST_PROXY=full`, 29.12) сверены со
> спекой; тесты — 91 `#[test]` в `infra/queue-rust` (`rg -c '#\[test\]' infra/queue-rust`) и 227 проверок в четырёх
> файлах vitest ops-консоли (`infra/ops-console/tests/queue*.test.ts`, `rg -c '^\s*(it|test)\('`). Страница
> `/queue` пока на Node.

## Что уже в Rust

`infra/queue-rust` — рабочий сервис очереди, который читает и пишет ту же базу, что Node-консоль.

- `POST /rpc` — JSON-RPC 2.0: `queue.ping`, `queue.list`, `queue.get`, `queue.put`, `queue.patch`, `queue.delete`, `queue.filesSweep` (итог последней уборки вложений; только по `QUEUE_RUST_INTERNAL_TOKEN` или владельцу, остальные методы внутренний секрет не открывает).
- `GET /ws` и `GET /api/oq/v1/ws` — `queue.ready`, `queue.changed`; Bearer-токен, `?token=` или cookie сессии владельца.
- `POST /notify` — внутренний вход Node → Rust (и публичный `/api/oq/v1/notify` 2FA).
- `GET /api/oq/v1/*` — полный HTTP API: `db`, `changes`, `products`, `history`, `items|work/:id/product`, `prs`,
  `merge`, `redeploy`, `files`, `relay`, `team`, `sessions`, `ws`.
- Правила записи: поля владельца/агента в `checks`, серверные отметки `agentAt`/`ownerAt`/`blockedAt`, захват входящих
  (12ч TTL, `takeover`/`release`, наследники линии), `answerCmdHash`/`cmdChangedAt`, идемпотентный `systemd-run`,
  `b64`, grilling-оценка, `planEnd` (`dueRef`/`dueRefs`/`basePlanEnd`), смена продукта, `?open=1`.
- Вложения: `oq_files` + файлы на диске, лимиты, дедупликация sha256, sniff типа, срок хранения.
  Уборка (при старте и раз в сутки) сначала читает и планирует, потом удаляет: ошибка чтения базы или каталога и
  неправдоподобно массовый план останавливают её без удалений, файл удаляется только после записи в базу (OPS-166).
- 2FA-notify с дедупликацией и Telegram-доставкой; GitHub merge/redeploy/prs.
- Авторизация: токены `oq_…`, cookie `ops_session` владельца консоли (SSO-перепроверка), CSRF.
- Хранилище: SQLite (`OQ_DB_PATH`) или Postgres схемы `oq` (`OQ_STORE=pg` + `OQ_PG_URL`).
- Прод: `queue-rust` запущен в compose и отвечает `{"ok":true,"store":"pg"}`; прод-консоль использует его как
  прокси в режиме `OQ_RUST_PROXY=full` (весь `/api/oq/v1/*` и WebSocket, включая сессию владельца).

## Как включён прод

- Образ `queue-rust` собирает CI tAIBE (`.github/workflows/queue-rust-image.yml`).
- Compose-overlay, env и nginx — `infra/queue-rust/deploy/`; ранбук — `docs/ops/queue-rust-prod.md`.
- `OQ_RUST_PROXY=full` переводит весь `/api/oq/v1/*` и WebSocket (включая сессию владельца) в Rust; Node остаётся
  страницей `/queue` и её ассетами. Для `full` контейнеру `queue-rust` нужны `OPS_SSO_*` и `OPS_ENCRYPTION_KEY`.

## Что осталось

1. Прод уже на `OQ_RUST_PROXY=full` (проверено 29.12: сессии владельца, WS и файлы идут в Rust).
2. Страница `/queue` (Пульт) и `/queue/classic` с ассетами пока отдаёт Node; этот вариант спека допускает
   («оставить Node только как статический сервер страницы»). Перенос рендера и публичных прототипов в Rust —
   опционально, отдельной задачей.
3. Telegram-бот переведён на RPC/WebSocket по умолчанию (`OQB_CHANNEL=rpc` в Dockerfile): постоянного Chromium
   нет; страница `/queue/classic` поднимается одноразово только для скриншотов «Хода работ» и его отчёта (dash).
   Удаление fallback-кода очереди из ops-console — после выкатки бота на RPC и наблюдения.
4. `dual-sqlite`/`dual-pg` в Rust не переносим: прод с 25.12 на `OQ_STORE=pg`, вторая копия хранилища не нужна.

## Проверка

- `cargo test --locked` в `infra/queue-rust` — 91 тест (`rg -c '#\[test\]' infra/queue-rust`): правила записи,
  claim, plan-end, item-cmd, product-change, files, state, github, auth.
- `npx vitest run tests/queue-rust-proxy.test.ts` — 4 теста (rpc, read, full, off).
- `npm test -- tests/queue.test.ts tests/queue-page.test.ts tests/queue-events.test.ts tests/queue-rust-proxy.test.ts` — 227 тестов.
- Двойной прогон Node/Rust на одинаковых фикстурах в тестах Rust.
