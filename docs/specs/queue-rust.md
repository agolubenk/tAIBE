# Очередь на Rust: JSON-RPC 2.0, WebSocket и полный перенос бэкенда

## Зачем

Веб-страница `/queue` опрашивает `/api/oq/v1/db/<коллекция>` каждые 4 секунды, а Telegram-бот держит headless
Chromium и читает DOM. Цель — один сервис на Rust поверх той же базы: быстрый JSON-RPC для агентов и бота,
WebSocket для страницы и бота, без Node-прослойки для очереди.

## Что уже в Rust

- `POST /rpc` — JSON-RPC 2.0: `queue.ping`, `queue.list`, `queue.get`, `queue.put`, `queue.patch`, `queue.delete`.
- `GET /ws` — `queue.ready`, `queue.changed`; авторизация Bearer/`?token=`.
- `POST /notify` — внутренний вход для Node на время перехода.
- SQLite-хранилище `oq_docs`/`oq_events`/`oq_tokens`, продуктовые права, версии, базовая валидация, grilling-оценка.
- Тесты: токены, видимость продуктов, put/patch/version conflict, поля владельца, grilling.

## Что ещё в Node и должно переехать

| Блок | Node-файлы | Логика, которую нужно сохранить | Rust-модуль |
| --- | --- | --- | --- |
| Правила `checks` | `check-stamps.ts`, `open-rule.ts`, `grilling.ts` | поля владельца/агента, `agentAt`/`ownerAt`/`blockedAt`, «ждёт вас снова», grilling-оценка | `write/checks.rs` |
| Захват входящих | `store.ts` (`authorize`, `WriteContext`) | `session`, `agentBy`, 12ч TTL, `takeover`, `release`, наследники линии | `write/claim.rs` |
| Команды пункта | `item-cmd.ts`, `store.ts` (`packB64`, `unpackB64`, `cmdFingerprint`) | идемпотентный `systemd-run` (stop/reset-failed), общая Base64-строка `b64`, пересчёт `answerCmdHash` при смене команд | `write/item_cmd.rs` |
| Сроки плана | `plan-end.ts` | агент не сдвигает `planEnd` без ответа `d-…-due…`; `dueRef`/`dueRefs`/`basePlanEnd` ведёт сервер | `write/plan_end.rs` |
| Смена продукта | `product-change.ts` | перенос items/checks/work одной транзакцией, события в двух продуктах, запрет merge с вердиктом | `write/product.rs` |
| Списки и дельта | `list.ts`, `changes.ts`, `changes-pages.ts`, `list-gzip.ts`, `etag.ts` | потолки 10k/16МБ, `?open=1`, `?product=`, ETag, курсор `<epoch>.<eventId>`, 410/resync | `query/lists.rs`, `query/changes.rs` |
| История | `store.ts` (`docHistory`), `history-view.ts` | снимки before/after, пагинация, `fields=meta` | `query/history.rs` |
| Вложения | `files/*.ts`, `routes/queue-files.ts` | лимиты на пункт и общий, дедупликация sha256, sniff типа, хранение на диске, срок, удаление | `files/*.rs` |
| Автопередача | `relay.ts` | настройка `oq-relay`, сессии по продуктам, `relayed`, живость 3 мин | `state/relay.rs` |
| Команда ролей | `team.ts` | настройка `oq-team-mac`, последняя отметка сторожа | `state/team.rs` |
| Сессии Mac | `sessions.ts` | настройка `oq-sessions-mac`, строгая схема, срез по продуктам, 7 дней | `state/sessions.rs` |
| Мёрж/деплой | `github.ts`, `merge-cmd.ts`, `prs.ts` | вердикт «Контроля» (`sha`, `base`), `--match-head-commit`, `[skip ci]`, репозиторий пункта, пауза 30 с, очередь деплоя | `github/*.rs` |
| 2FA-события | `notify.ts` | токен `notify`, дедупликация, лимит 30/ч, Telegram-доставка | `notify/*.rs` |
| Авторизация | `auth.ts` | Bearer-токены + сессия владельца консоли (cookie/CSRF), область `notify` отдельно | `auth.rs` |
| Хранилище | `qstore.ts`, `oq-mirror.ts`, `oq-raw.ts`, `oq-write.ts` | режимы `sqlite`/`dual-sqlite`/`dual-pg`/`pg`, advisory lock, зеркало, настройки в SQLite | `store/*.rs` |
| Страница `/queue` | `page*.ts`, `page.html` | HTML/CSS/JS страницы, ассеты с хешем, CSP, прототипы | `page/*.rs` или статика |
| Прототипы | `prototypes.ts`, `routes/prototype.ts` | публичная раздача `/api/public/prototypes/<name>` | `page/prototypes.rs` |

## Архитектура Rust-сервиса

- `main.rs` — HTTP: `/rpc`, `/ws`, `/healthz`, внутренние входы, позже `/api/oq/v1/*` и `/queue`.
- `rpc/` — JSON-RPC методы по домену: `queue.*`, `files.*`, `github.*`, `state.*`.
- `write/` — правила записи: `checks`, `claim`, `item_cmd`, `plan_end`, `product`, `store`.
- `query/` — списки, дельта, история, ETag/сжатие.
- `store/` — SQLite/Postgres адаптер, транзакции, зеркало, события.
- `auth/` — токены, сессии консоли, CSRF, продуктовые права.
- `ws/` — Broadway-рассылка `queue.changed` и подписки по коллекциям/продуктам.
- `files/` — метаданные, sniff, диск, лимиты.
- `github/` — GitHub API, разбор `gh pr merge`, мёрж/деплой.
- `state/` — relay, team, sessions, notify.

## Порядок переноса

1. **Фундамент** — сделано: чтение, запись без сложных правил, WebSocket, JSON-RPC, тесты.
2. **Паритет записи** — захват входящих, `plan_end`, нормализация команд, `answerCmdHash`, `product-change`, `history`.
3. **Чтение и дельта** — `?open=1`, `?product=`, ETag, `/changes`, пагинация.
4. **Файлы и настройки** — вложения, relay/team/sessions, notify.
5. **GitHub** — merge/redeploy/prs с теми же отказами.
6. **Веб** — страница `/queue` через WebSocket, без 4-секундного опроса; Node остаётся только как прокси на время.
7. **Бот** — убрать Playwright/Chromium: JSON-RPC-снимки и WebSocket-обновления.
8. **Хранилище** — Postgres, зеркало, advisory lock; переключение режимов `OQ_STORE`.
9. **Отключение Node** — удалить очередь из ops-console, оставить только редирект/маршрут на Rust.

## Проверка

- `cargo test` (модульные тесты каждого правила).
- Контрактные тесты против тех же фикстур, что Node-тесты очереди.
- Двойной прогон: одинаковые запросы к Node и Rust дают одинаковые документы, версии, события и отказы.
- Нагрузочный смоук: `/ws` держит подписку, `queue.list` на 10k документах отвечает без 4-секундного опроса.
- Переключение прода после зелёных тестов и сравнения метрик; откат — маршрут обратно на Node.

## Открытые риски

- Postgres-режим: Rust пока читает только SQLite; до переключения нужно знать фактический `OQ_STORE` прода.
- Сессия владельца консоли и CSRF: без них веб-страница не пойдёт в Rust напрямую.
- Токен в `?token=` для WebSocket попадает в логи доступа — лучше первый кадр аутентификации или короткий ticket.
- Нормализация `systemd-run` и идемпотентность команд — самая рискованная часть паритета; нужен перенос тестами.
