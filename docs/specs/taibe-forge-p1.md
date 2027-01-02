# tAIBE Forge P1 — агентский слой (FORGE-4): план и срезы

> **Статус (2026-12-28):** v2 — синтез круга 1 и правки круга 2 (4 линзы на план, 4 линзы на гибрид с кодом S1:
> корректность, безопасность, ресурсы/цена, продукт/простота). Родительская спека — [`taibe-forge.md`](taibe-forge.md) (решения v1, 27.12).
> Стенд GitLab CE — P0, FORGE-3 (влит). Здесь — P1: боты и токены, вебхук-шина, журнал аудита, MCP-фасад, квоты,
> бюджеты моделей.

## Цель P1

Агент и модель — первоклассные акторы Forge: у каждой роли свой бот-аккаунт, у каждой сессии — свой короткоживущий
ключ с минимальными правами; события GitLab приходят в нашу шину; каждое действие агента попадает в аудит;
перерасход запросов, CI-минут или параллельных сессий получает отказ; модели — только через llm-gateway с бюджетом.

## Пятёрка вариантов архитектуры P1

| Ярлык | Суть | Механика | Цена | Риск | Чего не делает |
|---|---|---|---|---|---|
| **D** — девиантный | Без своего брокера: идентичность нативными средствами GitLab (бот-пользователь + project/group access token с `expires_at`), наш слой — только прокси с аудитом и квотами | CLI создаёт бота и токен через GitLab API; сессия ходит через прокси | 2–3 файла, нет своего состояния | Нет пер-сессионной гранулярности (один access token на бота/проект), ротация/отзыв только через GitLab API с админ-токеном, квоты и аудит всё равно требуют прокси | Свой журнал ключей, офлайн-тесты без GitLab |
| **G** — дивергентный | Отдельные процессы с раздельными хранилищами: `forge-identity`, `forge-bus`, фасад; связь через файловый spool | У каждого свой sqlite, обмен файлами-сообщениями | Средняя; два-три деплоя и бэкапа | Дрейф схем, порядок и ретраи на файлах, дублирование аутентификации | Единого пункта «аутентификация → scope → квота → аудит → вызов» |
| **S** — стандартный (как в репо) | Как `forge/gate`: маленькие stdlib-Python модули под `forge/<срез>/`, состояние в sqlite, HTTP на `ThreadingHTTPServer`, конфиг через env | Срезы независимы и стыкуются позже фасадом | Низкая, привычно репо | Дублирование HTTP-обвязки и хранилищ при вызовах срезов друг из друга; нет общей транзакции аудита и ключа | Общего контрольного пункта и единой схемы состояния |
| **C** — классический | Один контрольный пункт: один процесс, одна sqlite, модули identity / bus / audit / quotas за одним роутером; opaque bearer-ключ, в базе только SHA-256 хэш, TTL, rotate = новый + отзыв старого; конвейер: аутентификация → scope → квота → аудит → адаптер | Классический policy enforcement point | Средняя; один процесс, одна БД, один журнал | Монолит обрастает; один процесс — точка отказа (для одного закрытого инстанса приемлемо) | Бизнес-логики GitLab, апрувов (P2) |
| **SS** — супер-сеньорский | Контрольный пункт с явными слоями: чистое ядро политики (без I/O) + порт хранилища (sqlite) + адаптеры (GitLab REST, HTTP); аудит — источник истины в той же транзакции; идемпотентность по ключу; один state-каталог с бэкапом через sqlite backup | Домены/порты/адаптеры | Выше: слои надо поддерживать | Переусложнение, если слои не нужны сегодняшнему потребителю | Ничего сверх P1 |

### Синтез (гибрид, принят к работе)

**S по раскладке + C по контрольному пункту + SS по согласованности состояния**:

- Код — модули по конвенции репо (`forge/<срез>/`, stdlib, json-конфиг, unittest); но контракт — одного контрольного
  пункта: **одна sqlite (`forge.db`) в одном state-каталоге (`FORGE_STATE_DIR`)**, ключи и аудит пишутся в **одной
  транзакции** (`BEGIN IMMEDIATE`), `audit.jsonl` — зеркало таблицы `audit`, досинхронизируется после записи и при
  старте. Бэкап — копия state-каталога после `sqlite3` backup/checkpoint; JSONL — экспорт для чтения.
- Ядро (`TokenService`) — чистый Python без HTTP: S4 (фасад) и S5 (квоты) зовут его **в процессе**, без HTTP-петли;
  HTTP-вход (`make_server`) — тонкая обёртка для диспетчера/оператора. Общий HTTP-процесс `forge-gate` (шина + identity
  + фасад) складывается на S2/S4; сейчас identity поднимается своим тонким входом на том же state-каталоге.
- **Ключ сессии `frg_<id>.<secret>` — ключ наших агентских ворот**, а не GitLab PAT: агент ходит в GitLab только через
  фасад, поэтому ключ проверяется у нас (быстро, офлайн). **Fine-grained PAT GitLab** для git push и прямых вызовов
  GitLab API выдаёт и отзывает GitLab-адаптер (S7) по команде брокера и привязывает к той же записи (`gitlab_token_id`
  без секрета); PAT отдаётся сессии один раз через credential-эндпоинт и в нашей базе не хранится. Пока адаптера нет,
  `frg_`-ключ работает только на нашем слое (тесты — без GitLab).
- GitLab-native не дублируем: штатный GitLab MCP-сервер остаётся, наш фасад — гейт/прокси перед ним и тонкие
  инструменты только для того, чего в штатном нет (ветка/MR/комментарий/пайплайн/issue закрывает штатный MCP).

## Срезы P1 (порядок и оценки)

| # | Срез | Артефакт | Зависит от | Оценка |
|---|---|---|---|---|
| S1 | Боты-роли + сессионные ключи (TTL, ротация, отзыв, идемпотентность, аудит выдачи) | `forge/identity/` + тесты | — | 0.5 дня (этот PR) |
| S2 | Вебхук-шина: нормализация issue/MR/pipeline/comment/push, дедуп по delivery-id, маршрутизация подписчикам по виду/проекту, доставка HTTP с HMAC-подписью, ретраи/backoff, DLQ; `forge/gate` (webhook) публикует в шину; событие → аудит; лимиты тела/таймаут/счётчик health без скана файла | `forge/bus/` (+ правка `forge/gate/gate.py`) | S1, S3 | 0.5–1 день |
| S3 | Журнал аудита: запись действий агента (бот, модель, сессия, хэш промпта, ветка/коммит, задача, источник), запрос/выгрузка, ротация зеркала по размеру (50 МБ → `.1`), retention `prune --days`; общая sqlite и `audit`-таблица с S1 | `forge/audit/` + CLI | S1 | 0.5 дня |
| S4 | MCP-фасад: гейт/прокси перед штатным GitLab MCP (сервисный токен из окружения, клиентский `Authorization` вверх не уходит) + `GET /me`; конвейер ключ (S1) → scope (проект/действие) → квота (S5) → аудит `mcp.call` (S3) → upstream | `forge/mcp/` | S1, S3, S5 | 1–1.5 дня |
| S5 | Квоты: запросы на ключ (минута/сутки, скользящее окно), параллельные сессии на бота (активные ключи роли в `tokens` S1 + один слот на сессию), CI-минуты проекта/сутки (счётчик `ci_add`/`ci_status`, лимит на проект; наполнение из API GitLab — S7); `QuotaExceeded(scope, retry_after)`, счётчики в sqlite с prune | `forge/quota/` | S1 | 0.5 дня |
| S6 | Бюджеты моделей: `session_id` + `bot` в запросе к llm-gateway, gateway пишет `sha256(промпт)` и событие `model.call` в аудит, отказ при исчерпании бюджета | правки `infra/llm-gateway/` + конфиг | S1, S3 | 0.5 дня |
| S7 | GitLab-адаптер: провижининг бот-пользователей, выдача/отзыв fine-grained PAT по команде брокера, вебхуки, credential-эндпоинт; только с «да» владельца на реальный GitLab | `forge/identity/gitlab_adapter.py` | S1, стенд P0 | 0.5–1 день |

Порядок: **S1 → S3 → S2 → S5 → S4 → S6 → S7**. S1 даёт ключи и аудит выдачи; без фасада/адаптера сквозной цикл
«ветка→MR» замыкается на S4+S7, поэтому S7 держим сразу после фасада.

Статус: S1 — влит (`forge/identity`); S3 — влит (`forge/audit`); S2 — влит (`forge/bus` + вход `forge/gate`);
S5 — влит (`forge/quota`); S4 — влит (`forge/mcp`); S6 — влит (`forge/model`); S7 — адаптер готов
(`forge/identity/gitlab_adapter.py`, тесты против фейкового GitLab); боевой GitLab — после «да» владельца.

## Вне объёма P1

- Правки ядра GitLab, лицензия Premium, gh-шим; политика апрувов, очередь слияния, экраны (P2 / FORGE-5); импорт
  с GitHub (P3 / FORGE-6).
- Реальный GitLab и любые секреты в репо: только примеры без значений.
- Мультиарендность, HA, горизонтальное масштабирование: один закрытый инстанс, один state-каталог, один процесс.

## Контракт среза S1 (identity)

- **Роль** (`roles.json`, только владелец пишет; дубликаты ключей и неизвестные поля отклоняются): `username` бота,
  `projects` (`group/project`), `actions` (закрытый перечень на роль). Роль-бот один на роль.
- **Ключ**: `frg_<id>.<secret>`; `id` = 16 hex (`secrets.token_hex(8)`), `secret` = 256 бит
  (`secrets.token_urlsafe(32)`); SHA-256 (без соли — секрет ≥128 бит) в базе, сравнение `hmac.compare_digest`.
  Сырой ключ возвращается один раз в ответе выдачи, в метаданных/аудите/логах его нет.
- **Поля записи**: `id`, `role`, `session`, `projects`, `actions`, `issued_at`, `expires_at`, `revoked_at`,
  `rotated_from`, `rotated_to`. TTL по умолчанию 8 ч, допустимо целое 1..86400 с; 0/отрицательный/>24ч/не-int — 400.
- **Scope**: проекты и действия по умолчанию = права роли; запрос может их только сузить (точное членство, пустой
  список — 400, вне роли — 400). Неизвестная роль (или не строка) — 400; сессия — непустая строка ≤200 символов (400).
- **Операции** (ядро `TokenService`, HTTP-вход loopback): `issue(role, session, projects?, actions?, ttl?, idempotency_key?)`,
  `rotate(token_id, ttl?)`, `revoke(token_id)`, `validate(token, project?, action?)`, `get(token_id)`.
  - `rotate` атомарен (одна транзакция `BEGIN IMMEDIATE`): новый ключ + старому `revoked_at=now`, `rotated_to=new`;
    старый сразу 401; **срок сессии не продлевается** — без `ttl` новый ключ живёт до прежнего `expires_at`,
    с `ttl` — до `min(old, now+ttl)`; отозванный/истёкший — 409; неизвестный id — 404. `revoke` идемпотентен
    (200 и без второй записи аудита). Таймаут ответа после коммита `rotate` — сессия перевыпускается через `issue`
    (ключ `rotate` не идемпотентен, как и выдача секрета).
  - `validate` возвращает метаданные записи (для квоты/аудита фасада): невалидный/истёкший/отозванный — 401; scope
    не покрывает проект/действие — 403.
  - `issue` с `Idempotency-Key` (заголовок; ≤200 символов) при повторе с тем же телом возвращает 200 и ту же запись
    без нового секрета; тот же ключ с другим телом (роль, сессия, scope, ttl) — 409.
- **HTTP**: `POST /tokens` (201), `POST /tokens/{id}/rotate` (201), `POST /tokens/{id}/revoke` (200), `POST /validate`
  (200), `GET /tokens/{id}` (200, метаданные), `GET /health`. Мутации требуют `Authorization: Bearer
  <FORGE_IDENTITY_ADMIN_TOKEN>` (`hmac.compare_digest`); без переменной сервер — только на чтение (мутации 401).
  Админ-проверка — до чтения тела; тело ≤64 КБ (413 + `Connection: close`), битый/отрицательный `Content-Length` или
  не-UTF-8/не JSON — 400; socket-таймаут 10 с, очередь 16, `daemon_threads`; неизвестный метод — 405 JSON; ошибка
  sqlite busy — 503 JSON, прочие — 500 JSON (клиент не получает обрыв). `GET /health` — `{ok, tokens, audit}` без пути к
  state.
- **Права/файлы**: state-каталог 0700, `forge.db` (+`-wal`/`-shm`) и `audit.jsonl` — 0600 (POSIX; на Windows права
  задаёт ACL отдельного пользователя).
- **Аудит**: таблица `audit(seq, at, action, record)` в той же sqlite (источник истины), запись в **одной
  транзакции** с изменением ключа (`token.issued|rotated|revoked`, поля `actor`, `token_id`, `role`, `session`,
  `projects`, `actions`, `expires_at`, для ротации `old_id`); `audit.jsonl` — зеркало с `seq`, досинхронизируется
  после записи и при старте по курсору `meta.last_exported_seq`; неполный хвост файла обрезается, пропавший файл
  переэкспортируется; сбой записи зеркала после коммита не отменяет выдачу (best-effort, ошибка в stderr,
  лечится на следующем синке/старте).
- **Ошибки** (JSON `{ok:false, error}`): 400 — роль/scope/TTL/сессия/ключ идемпотентности; 401 — `/validate`
  (invalid|expired|revoked) и админ-токен; 403 — scope; 404 — неизвестный id в `GET`/`rotate`/`revoke`; 409 — rotate
  отозванного/истёкшего; 413 — тело; 400 — битый JSON.
- **Потребитель (сессия)**: диспетчер/оператор выпускает ключ через `POST /tokens` (админ-токен) и кладёт его в env
  сессии как `FORGE_TOKEN` вместе с `FORGE_IDENTITY_URL`; сессия предъявляет `Authorization: Bearer $FORGE_TOKEN`
  фасаду (S4). GitLab PAT для git push сессия получает у адаптера (S7) по тому же ключу.

## Контракт среза S3 (audit)

- **Журнал** — таблица `audit(seq, at, action, record)` общей sqlite `FORGE_STATE_DIR/forge.db` (та же схема, что
  пишет S1; индексы `audit(action, seq)` и `audit(at)`): один журнал для событий токенов и действий агента; запись в
  транзакции, `audit.jsonl` — зеркало с курсорами `meta.last_exported_seq` / `meta.mirror_base_seq`. Синк (чистка
  неполного хвоста, ротация, дозапись) идёт **внутри** `BEGIN IMMEDIATE`-транзакции писателя — параллельные писатели
  (S1, S3, S6) дают одну строку на событие без дублей; файл впереди курсора (краш после записи) принимается как есть;
  пропавший/потерянный файл переэкспортируется; сбой зеркала **best-effort** (любое исключение — в stderr, запись не
  отменяется).
- **Ротация зеркала** (50 МБ): `audit.jsonl` → `audit.jsonl.1` (перезапись), новый файл начинается с seq после
  последнего экспортированного в старый файл (без полного переэкспорта). Ротация есть у обоих писателей (S1 и S3).
- **Запись** (`AuditLog.record(action, ...)` / `audit.py append '<json>'` или `append -` из stdin): `action` —
  `[A-Za-z0-9_.-]{1,100}`; поля `actor`, `bot`, `model`, `session` (≤200), `prompt` **или** `prompt_hash` (в журнал
  попадает только `sha256(prompt)`, сырой промпт не хранится), `branch`, `commit`, `task`, `project`, `source`,
  `outcome` — непустые строки в пределах лимита; неизвестные поля, пустые строки и нестроки — ошибка до INSERT
  (fail-closed). CLI-пример — без сырого промпта в argv (stdin или `prompt_hash`).
- **Запрос/выгрузка**: `query(action?, session?, bot?, actor?, source?, since_seq?, limit 1..1000)` — фильтры по
  JSON-полям после SQL-выборки по `seq`/`action`; `export_jsonl(path)` — потоково, атомарно (temp+rename), файл 0600;
  `prune(older_than_epoch)` / `audit.py prune --days N` — retention: удаляет старые строки sqlite, **пересобирает
  зеркало из оставшихся строк и удаляет `.1`** (рекомендация — 90 дней, запуск по расписанию оператора).
- **Кто пишет**: S1 (`token.issued|rotated|revoked`), S4 фасад (`mcp.call` со scope/итогом), S6 llm-gateway
  (`model.call` с `prompt_hash`), S2 шина (`event.…`), S7 адаптер (`gitlab.bot_provisioned|pat_issued|pat_revoked|webhooks_synced|ci_synced`).

## Контракт среза S2 (bus)

- **Вход**: `forge/gate` `POST /webhook` (Secret Token = `FORGE_WEBHOOK_SECRET`; без секрета сервер не стартует и
  отвечает 503 — fail-closed) сверяет токен, валидирует вид/проект (иначе 400), отдаёт событие в журнал JSONL и,
  если заданы `FORGE_BUS_SUBSCRIBERS` (и `FORGE_STATE_DIR`), публикует в шину; дедуп по заголовку
  `X-Gitlab-Event-UUID` (иначе — sha256 канонического payload). Тело ≤1 МБ (413), без `Content-Length` — 411,
  таймаут 10 с, ошибки sqlite — 503 JSON; `/health` считает события без скана файла и показывает `bus.stats()`.
- **Событие**: `kind` ∈ `issue`, `merge_request`, `pipeline`, `comment` (GitLab `note`), `push`; `action` (для
  pipeline — `status`), `project` (`path_with_namespace`), `iid`, `user`; неизвестный вид/нет проекта — 400.
- **Состояние** — общая sqlite `FORGE_STATE_DIR/forge.db`: `bus_events` (уникальный `delivery_id`) и
  `bus_deliveries` (событие × подписчик, `status` pending|delivered|dead, `attempts`, `next_attempt_at`,
  `last_error`); индексы `(status, next_attempt_at)`.
- **Подписчики** — `subscribers.json` (`subscribers.example.json`): `name` (уникальный `[A-Za-z0-9_.-]{1,64}`),
  `url` (http/https), `kinds`, `project` (`group/project` или `*`), опционально `secret_env` — имя переменной с
  HMAC-секретом и `auth_env` — имя переменной с Bearer-токеном для `Authorization` (не задана — загрузка
  отклоняется). Секреты — только в окружении.
- **Доставка** (`Bus.run_due`, CLI `run [--once] [--interval]`): пачка due-доставок захватывается в одной
  `BEGIN IMMEDIATE`-транзакции (`status='inflight'`, `claimed_at`, `attempts+1`) — два воркера/процесса не шлют
  одно событие дважды; зависшие `inflight` старше `stale_lease` (300 с) возвращаются в очередь. POST JSON
  `{delivery_id, event, payload}` с заголовками `X-Forge-Event`, `X-Forge-Kind`, `X-Forge-Subscriber`,
  `X-Forge-Attempt`, `X-Forge-Timestamp` и `X-Forge-Signature: sha256=<hmac(secret, "<ts>." + body)>`; доставка
  пачки — пулом потоков (`workers`, 4), любой сбой подписчика (включая битый HTTP-ответ) = попытка не удалась;
  2xx — `delivered`; иначе повтор через `min(retry_base·2^(attempts-1), 3600)`; после `max_attempts` (по умолчанию
  5) — `dead` (DLQ, `retry-dead` возвращает в очередь). Редиректы не выполняются, из ответа читается ≤256 Б.
  `stats()` считает `pending` вместе с `inflight`.
- **Retention**: `Bus.prune(cutoff)` / `bus.py prune --days N` удаляет события с доставками старше cutoff.
- **Аудит**: `Bus.publish` пишет `event.received` (`source=bus`, `task=<project>#<iid>` ≤255, `actor=user`,
  `outcome=<kind>:<action>`) через `forge/audit` (best-effort, сбой аудита не отменяет событие).
- **CLI**: `bus.py publish '<json>' | -`, `events`, `stats`, `retry-dead`, `run`.

## Контракт среза S5 (quota)

- **Правила** — `quotas.json` (`quotas.example.json`): `defaults` (обязательны все четыре ключа: `requests_per_minute`,
  `requests_per_day`, `parallel_sessions`, `ci_minutes_per_day`), переопределения по `roles` (`requests_per_minute`,
  `requests_per_day`, `parallel_sessions`; имя роли непустое) и `projects` (`group/project`, только
  `ci_minutes_per_day`); счётчики запросов/сессий — целые ≥1, CI-минуты — конечное число ≥0; неизвестные
  секции/ключи, NaN/Infinity, дубликаты ключей, булевы значения, плохие имена проектов — ошибка загрузки.
- **Счётчики** — общая sqlite `FORGE_STATE_DIR/forge.db`: `quota_hits(key, at)` (окно минуты и суток на ключ;
  индекс `(key, at)`) и `quota_ci(project, day, minutes)` (сутки UTC).
- **Запросы на ключ** (`consume_request(token_id, role, now?)`): скользящее окно — не больше
  `requests_per_minute` за 60 с и `requests_per_day` за 86400 с; при превышении — `QuotaExceeded(scope,
  retry_after)` (секунды до освобождения окна — фасад отдаёт 429 + `Retry-After`); успешный вызов записывает
  обращение и возвращает `remaining_minute`/`remaining_day`.
- **Параллельные сессии** (`parallel_sessions(role)`, `admit_session(role, session)`): активные сессии роли —
  записи `tokens` S1 с `revoked_at IS NULL AND expires_at > now` (различные `session`) плюс резервации
  `quota_sessions` (TTL 120 с). `admit_session` в `BEGIN IMMEDIATE` проверяет лимит, разрешает повтор для уже
  активной сессии и **резервирует слот** (резервация перекрывает гонку двух диспетчеров до выдачи ключа S1; истёкшая
  резервация удаляется; сессия в `tokens` и резервация считаются одним слотом); при `active >= parallel_sessions` —
  `QuotaExceeded` с `retry_after` до ближайшего срока. Нет таблицы `tokens` — активных только резервации.
- **CI-минуты** (`ci_add(project, minutes)`, `ci_status(project)`): суточный счётчик проекта против лимита
  (проект или `defaults`); превышение — `QuotaExceeded(..., retry_after)` до полуночи UTC. Наполнение счётчика из
  GitLab API (длительности джобов) — в адаптере S7; до раннера учёт ручной/фасадный.
- **Prune** (`prune(keep_days=7)`): удаляет `quota_hits` старше суток, `quota_ci` старше `keep_days` суток (включая
  текущие) и истёкшие резервации `quota_sessions`.
- **CLI**: `quota.py check-request --token-id --role`, `parallel --role [--session]`, `ci --project [--add N]`,
  `prune --keep-days N`; превышение — JSON `{ok:false, scope, retry_after}` и exit 3, ошибка правил — exit 2.
- **Кто зовёт**: фасад S4 в процессе (до вызова инструмента); диспетчер/оператор — `admit_session` перед выдачей
  ключа S1.

## Контракт среза S4 (mcp)

- **Конвейер** на `POST /mcp` (прокси в штатный GitLab MCP-сервер): `Authorization: Bearer $FORGE_TOKEN` → ключ
  S1 (`validate`) → разбор JSON-RPC тела → scope → квота запросов S5 (`consume_request`; превышение → 429 +
  `Retry-After`) → аудит (S3, fail-closed) → upstream. Заголовки читаются регистронезависимо; `X-Forge-Project` /
  `X-Forge-Action`, если заданы, сужают доступ и обязаны совпадать с телом (иначе 403).
- **Scope из тела**: метод `tools/call` → инструмент `params.name` по таблице «инструмент → действие» (встроенная
  + `FORGE_TOOL_ACTIONS` / `tool_actions.example.json`; неизвестный инструмент — 403) и проект
  `params.arguments.project` (алиасы `project_path`/`projectPath`/`path_with_namespace` допустимы, но при
  нескольких должны совпадать — иначе 403; без проекта — 403). Простые методы MCP (`initialize`,
  `notifications/initialized`, `ping`, `tools/list`, `resources/list`, `prompts/list`) требуют действие `api`.
  Прочие методы — 403. Невалидное тело/JSON-RPC — 400.
- **Аудит**: `mcp.call` (`source=mcp`, `bot` из роли, `session`, `project`, `model/branch/commit/task` из
  `X-Forge-*`, `outcome=<метод|tools/call:инструмент>`) пишется **до** вызова upstream; сбой записи аудита — 503
  без вызова upstream. Отказы scope — `mcp.denied` (`outcome=<код>:…`).
- **Прокси**: тело (≤4 МБ, ровно один `Content-Length` — иначе 400/411, chunked запрещён, общий дедлайн чтения 15 с)
  уходит на `FORGE_UPSTREAM_URL` POST с `Content-Type`/`Accept` клиента и сервисным токеном `FORGE_UPSTREAM_TOKEN`
  в заголовке `FORGE_UPSTREAM_AUTH_HEADER` (по умолчанию `PRIVATE-TOKEN`); клиентский `Authorization` вверх не
  уходит, редиректы не выполняются, ответ upstream ≤4 МБ возвращается как есть (больше — 502 JSON), недоступный
  upstream — 502 JSON.
- **`GET /me`** — метаданные ключа (без секрета) и имя бота роли; `GET /health` — `{ok, upstream_configured}`;
  прочие методы — 405 JSON, пути — 404 JSON, ошибки sqlite — 503 JSON.
- **Запуск** (loopback): `FORGE_STATE_DIR`, `FORGE_ROLES`, `FORGE_QUOTA_RULES`, `FORGE_TOOL_ACTIONS` (опционально),
  `FORGE_UPSTREAM_URL`, `FORGE_UPSTREAM_TOKEN` (секрет только в окружении), `FORGE_UPSTREAM_AUTH_HEADER`; порт
  `FORGE_MCP_PORT` (8090).
- **Свои инструменты** — только то, чего нет в штатном MCP: `/me`; инструменты GitLab (ветка, MR, комментарий,
  пайплайн, issue) остаются у штатного MCP, фасад — гейт/прокси перед ним.

## Контракт среза S6 (model)

- **Прокси перед llm-gateway** (`forge/model/budget.py`, loopback): OpenAI-совместимые пути
  `POST /v1/chat/completions` и `POST /v1/completions` (прочие — 404). Конвейер: ключ сессии S1
  (`Authorization: Bearer $FORGE_TOKEN`) → разбор тела (`model` — непустая строка, `messages` — список или
  `prompt` — строка; иначе 400) → резерв бюджета дня роли → аудит `model.call` **до** вызова (fail-closed: сбой
  записи — резерв откатывается, 503 без вызова шлюза) → проксирование в `FORGE_GATEWAY_URL` с сервисным токеном
  `FORGE_GATEWAY_TOKEN` (`FORGE_GATEWAY_AUTH_HEADER`, по умолчанию `Authorization: Bearer`); клиентский ключ
  вверх не уходит, редиректы не выполняются. Тело ≤8 МБ, ровно один `Content-Length` (`^[0-9]{1,10}$`), chunked
  запрещён; ответ шлюза ≤16 МБ возвращается как есть; недоступный шлюз — 502 JSON. В лог — только тип ошибки,
  не тело/промпт.
- **Бюджеты** — `budget.json` (`budget.example.json`): `defaults` (`requests_per_day` — целое ≥1, `tokens_per_day` —
  конечное число ≥0) и переопределения по `roles`; дубликаты/NaN/неизвестные ключи — ошибка. Счётчики — общая
  sqlite `FORGE_STATE_DIR/forge.db`, таблица `model_usage(day, role, session, requests, tokens)` (сутки UTC); лимит
  действует на роль в сутки (сумма по сессиям). На запрос **резервируется** оценка токенов (`max_tokens` /
  `max_completion_tokens` тела, иначе `--token-estimate`, по умолчанию 1000) — параллельные запросы не превышают
  `tokens_per_day`; после ответа резерв заменяется фактическими токенами (`usage.total_tokens` из JSON или из
  SSE-чанка `data: {...usage...}`, целое или целозначное float; если использования нет — резерв снимается).
  Превышение запросов/токенов — 429 + `Retry-After` до полуночи UTC. `--prune-days N` чистит старые сутки,
  `--usage-role R` — расход роли за сегодня.
- **Аудит**: `model.call` (`source=model`, `bot` из роли, `model`, `session`,
  `prompt_hash = sha256` канонического JSON `{"messages": …}` и/или `{"prompt": …}` с `ensure_ascii=True`,
  `outcome=chat|completions`); сырой промпт нигде не хранится.
- **Запуск**: `FORGE_STATE_DIR`, `FORGE_ROLES`, `FORGE_BUDGET_RULES`, `FORGE_GATEWAY_URL`, `FORGE_GATEWAY_TOKEN`
  (секрет только в окружении), `FORGE_MODEL_PORT` (8091).

## Контракт среза S7 (gitlab_adapter)

- **Вход** — `forge/identity/gitlab_adapter.py` (сервис и CLI), общая sqlite контрольного пункта
  (`FORGE_STATE_DIR/forge.db`), `FORGE_ROLES`, `FORGE_GITLAB_URL`, `FORGE_GITLAB_ADMIN_TOKEN` (секрет только
  в окружении), опционально `FORGE_GITLAB_PERMISSIONS`, `FORGE_QUOTA_RULES`, `FORGE_GATE_WEBHOOK_URL`,
  `FORGE_WEBHOOK_SECRET`, `FORGE_IDENTITY_ADMIN_TOKEN`. Без админ-токена GitLab адаптер не стартует и не
  обращается к боевому GitLab; тесты — против фейкового HTTP-апстрима.
- **Боты** (`ensure_bot(role)` / `ensure_bots()` / CLI `bots`): поиск пользователя по `username` роли, создание
  через `POST /users` (`skip_confirmation`, `projects_limit: 0`, случайный пароль не сохраняется и не
  возвращается); повтор идемпотентен; аудит `gitlab.bot_provisioned` (`outcome=created|exists`).
- **Fine-grained PAT на сессию** (`issue_pat(token_id)` / CLI `pat-issue`): только для действующего ключа S1
  (`revoked`/`expired` — 409, повтор — 409); `granular_scopes` = `selected_memberships` с проектами ключа
  (id через `GET /projects/:path`) и объединением permissions по действиям ключа (таблица по умолчанию +
  `FORGE_GITLAB_PERMISSIONS`); `expires_at` = срок ключа (не больше 365 дней); создание
  `POST /users/:id/personal_access_tokens`. В базе — только `gitlab_token_id` (колонка `tokens`, миграция
  `ALTER TABLE`); сам PAT возвращается один раз в ответе и не пишется в аудит/логи/БД. Гонка двух выдач:
  победитель привязывает id, проигравший отзывает свой PAT и получает 409. Сбой аудита после выдачи —
  PAT отзывается, привязка снимается, 503 (fail-closed).
- **Отзыв** (`revoke_pat(token_id)` / CLI `pat-revoke` / `POST /tokens/{id}/revoke-pat` под админ-токеном):
  `DELETE /personal_access_tokens/:id`; 404 GitLab = уже отозван (`revoked: false`), идемпотентно; аудит
  `gitlab.pat_revoked` при фактическом отзыве.
- **Credential-эндпоинт** (`POST /credentials`, `Authorization: Bearer $FORGE_TOKEN`): `validate` S1 → выдача PAT
  один раз (200, `token`, `gitlab_token_id`, `expires_at`, `bot`, `role`, `session`, `projects`); повторное
  обращение — 409 (секрет не хранится; ротация — новый ключ S1 через `rotate` и новая выдача). `GET /health`
  — `{ok, gitlab}`; прочие пути/методы — 404/405 JSON.
- **Вебхуки** (`sync_webhooks()` / CLI `webhooks`): для всех проектов ролей — `GET /projects/:id/hooks`,
  существующий по URL обновляется (`PUT`), иначе создаётся (`POST`); события `push`, `issues`,
  `merge_requests`, `note`, `pipeline`, `token` = `FORGE_WEBHOOK_SECRET` (если задан), SSL-проверка включена;
  аудит `gitlab.webhooks_synced` (`outcome=created|updated`).
- **CI-минуты** (`sync_ci_minutes(project?)` / CLI `ci-sync`): суммирует `duration` завершённых джобов за
  текущие сутки UTC (`GET /projects/:id/jobs`, пагинация) и записывает итог в `quota_ci` (S5 `ci_set`,
  идемпотентно, без двойного счёта; превышение лимита фиксируется как факт); аудит `gitlab.ci_synced` при
  изменении.
