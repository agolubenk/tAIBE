# forge — tAIBE Forge: свой GitHub-аналог на GitLab CE

Часть продукта tAIBE: стенд GitLab CE и наш агентский слой поверх его REST/GraphQL/вебхуков
(боты и токены, вебхук-шина, журнал аудита, политика апрувов). Спека — [`docs/specs/taibe-forge.md`](../docs/specs/taibe-forge.md);
карточки — t-boards, проект FORGE.

## Что здесь

| Путь | Что | Фаза |
|---|---|---|
| `compose.yml` | Стенд GitLab CE (official image, закреплённый тег), тома, SMTP, порты, лимит памяти | P0 (FORGE-3) |
| `.env.example` | Образец `forge/.env` — переменные без секретов | P0 (FORGE-3) |
| `common/cli.py` | Общий CLI-хелпер сервисов: ошибки конфига/IO/БД в `main()` → `forge <сервис>: …`, код 2 | — |
| `gate/gate.py` | Приёмник вебхуков GitLab → журнал JSONL, `/health` | P1 (FORGE-4) |
| `gate/test_gate.py` | Тесты приёмника (stdlib unittest) | — |
| `identity/identity.py` | Боты-роли и сессионные ключи: выдача, ротация, отзыв, аудит выдачи | P1 (FORGE-4) |
| `identity/test_identity.py` | Тесты identity (stdlib unittest) | — |
| `identity/roles.example.json` | Образец реестра ролей-ботов (без секретов) | — |
| `identity/gitlab_adapter.py` | GitLab-адаптер: провижининг ботов, fine-grained PAT на сессию, credential-эндпоинт, вебхуки, CI-минуты | P1 (FORGE-4) |
| `identity/test_gitlab_adapter.py` | Тесты адаптера против фейкового GitLab (stdlib unittest) | — |
| `identity/gitlab_permissions.example.json` | Образец таблицы «действие ключа → fine-grained permissions GitLab» | — |
| `audit/audit.py` | Журнал аудита агентских действий: запись, запрос, экспорт, retention, зеркало JSONL | P1 (FORGE-4) |
| `audit/test_audit.py` | Тесты журнала аудита (stdlib unittest) | — |
| `bus/bus.py` | Вебхук-шина: нормализация, дедуп, доставка подписчикам, ретраи, DLQ | P1 (FORGE-4) |
| `bus/test_bus.py` | Тесты шины и входа вебхуков (stdlib unittest) | — |
| `bus/subscribers.example.json` | Образец подписчиков (секрет — через имя env-переменной) | — |
| `quota/quota.py` | Квоты: запросы на ключ, параллельные сессии, CI-минуты | P1 (FORGE-4) |
| `quota/test_quota.py` | Тесты квот (stdlib unittest) | — |
| `quota/quotas.example.json` | Образец правил квот | — |
| `mcp/facade.py` | MCP-фасад: гейт/прокси перед штатным GitLab MCP (ключ → scope → квота → аудит) | P1 (FORGE-4) |
| `mcp/test_facade.py` | Тесты фасада (stdlib unittest, фейковый upstream) | — |
| `mcp/tool_actions.example.json` | Образец таблицы «инструмент MCP → действие ключа» | — |
| `model/budget.py` | Бюджеты моделей: прокси перед llm-gateway (ключ → бюджет → аудит → шлюз) | P1 (FORGE-4) |
| `model/test_budget.py` | Тесты прокси и бюджетов (stdlib unittest, фейковый шлюз) | — |
| `model/budget.example.json` | Образец правил бюджетов | — |
| `policy/policy.py` | Политика апрувов и проверок: MR, апрувы по SHA, check runs, допуск к мёржу | P2 (FORGE-5) |
| `policy/merge_queue.py` | Очередь слияния: FIFO, повторная проверка допуска, адаптер GitLab API | P2 (FORGE-5) |
| `policy/server.py` | HTTP API политики, проверок и очереди (loopback; мутации — админ-токен) | P2 (FORGE-5) |
| `policy/policy.example.json` | Образец правил апрувов и проверок (без секретов) | — |
| `policy/test_policy.py` | Тесты политики, очереди, адаптера и HTTP (stdlib unittest) | — |
| `ux/ux.py` | Экраны: дашборд агентской активности, ревью, проверки (read-only HTML) | P2 (FORGE-5) |
| `ux/static/tokens.css` | Дизайн-система: токены и компоненты | — |
| `ux/static/forge-mark.svg` | Знак бренда tAIBE Forge | — |
| `ux/test_ux.py` | Тесты экранов, статики и экранирования (stdlib unittest) | — |
| `migration/migrate.py` | Миграция с GitHub: импорт GitLab, зеркало чтения, сверка, ворота отключения | P3 (FORGE-6) |
| `acceptance/mvp.py` | Чек-лист приёмки MVP на живом стенде: стан, цикл, бот с PAT, вебхуки, аудит, квоты | FORGE-1 |
| `migration/test_migrate.py` | Тесты миграции (stdlib unittest, фейковые GitHub/GitLab) | — |

## Стенд (P0) — GitLab CE

Стенд живёт на Windows-машине (ai-server) отдельным продуктом и контейнером (решение владельца 27.12):
один контейнер `gitlab/gitlab-ce:19.7.0-ce.0` (омнибус: PostgreSQL, Gitaly, Redis, Puma, Sidekiq внутри),
три именованных тома и bind-каталог `forge/backups` под архивы `gitlab-backup`.

### Требования к машине

| Ресурс | Рекомендуется (docs GitLab) | Наш режим по умолчанию |
|---|---|---|
| CPU | 8 vCPU (4 — минимум) | как есть; Puma 2 воркера, Sidekiq 10 |
| RAM | 16 ГБ | `FORGE_MEM_LIMIT=8g` — режим экономии |
| Диск | 40 ГБ + репозитории + PostgreSQL, SSD/NVMe | тома Docker Desktop в WSL2; бэкапы — на NTFS |
| Swap | для 8 ГБ обязателен | swap в `.wslconfig` WSL2 (см. ниже) |

На хосте `ai-server` уже работают Ollama (на Windows) и VM WSL2 с потолком 12 ГБ (`docs/ai/service-host-2026-12-05.md`).
GitLab в 8 ГБ укладывается, но оставляет ~4 ГБ VM на прочее: песочница и docker-службы живут там же.
Если есть запас — подними `FORGE_MEM_LIMIT=12g` и увеличь `memory=` в `.wslconfig`.

### Порты

| Порт | Назначение | Открывать |
|---|---|---|
| `FORGE_HTTP_PORT` (8929) | веб-UI, API, вебхуки, git HTTP(S) | локально; наружу — только после выбора домена и HTTPS |
| `FORGE_SSH_PORT` (2424) | git по SSH | локально; снаружи — по tailnet, по ключу |
| 443/80 | вход по HTTPS (домен — позже) | когда решим домен (reverse proxy или built-in Let's Encrypt) |

Порт в `FORGE_EXTERNAL_URL` должен совпадать с `FORGE_HTTP_PORT`: ссылки клонирования и редиректы GitLab строит
из `external_url`.

### Переменные (`forge/.env`)

| Переменная | По умолчанию | Что |
|---|---|---|
| `FORGE_GITLAB_VERSION` | `19.7.0-ce.0` | тег образа; закреплён — обновление это осознанная смена тега |
| `FORGE_EXTERNAL_URL` | `http://localhost:8929` | внешний адрес; домен решается позже |
| `FORGE_HTTP_PORT` | `8929` | порт HTTP на хосте |
| `FORGE_SSH_PORT` | `2424` | порт SSH для git |
| `FORGE_MEM_LIMIT` | `8g` | потолок памяти контейнера (compose `mem_limit`) |
| `FORGE_CONTAINER_NAME` | `forge-gitlab` | имя контейнера (в примерке restore — своё, `forge-restore-gitlab`) |
| `FORGE_SMTP_HOST` | — | SMTP, тот же, что у ops-консоли |
| `FORGE_SMTP_PORT` | `587` | порт SMTP (STARTTLS) |
| `FORGE_SMTP_USER` | — | логин SMTP |
| `FORGE_SMTP_PASSWORD` | — | пароль SMTP — **единственный секрет**, только в `.env` |
| `FORGE_SMTP_DOMAIN` | `localhost` | домен для EHLO |
| `FORGE_SMTP_TLS` | `false` | `true` только для SMTPS 465; для 587 — `false` + STARTTLS |
| `FORGE_SMTP_FROM` | — | адрес отправителя (тот, что пропускает SPF/DKIM провайдера) |

`forge/.env` в git не кладётся (`.gitignore` игнорирует `.env`); в репозитории — только `.env.example` с заглушками.

### Запуск на Windows-машине

1. Docker Desktop с WSL2. В `%USERPROFILE%\.wslconfig` задать память и swap под стенд (значения — пример под 8 ГБ):

   ```ini
   [wsl2]
   memory=10GB
   swap=8GB
   ```

   затем `wsl --shutdown` и перезапуск Docker Desktop.
2. В каталоге продукта (например `D:\forge`): скопировать `forge/.env.example` в `forge/.env`, вписать SMTP
   (host/port/user/password/from — те же, что у ops-консоли) и, при домене, `FORGE_EXTERNAL_URL`.
3. Поднять стенд и смотреть логи первого прогрева (первый `reconfigure` + миграции БД — 5–10 минут):

   ```powershell
   cd forge
   docker compose --env-file .env up -d
   docker compose --env-file .env logs -f gitlab
   ```

4. Дождаться `healthy`: `docker compose --env-file .env ps` (healthcheck бьёт `/-/health`, старт ему даётся 10 минут).
5. Первый вход: `root` / пароль из файла внутри контейнера (живёт 24 часа, потом удаляется):

   ```powershell
   docker exec forge-gitlab cat /etc/gitlab/initial_root_password
   ```

   Сменить пароль в UI (`http://localhost:8929`), включить 2FA владельцу. Бот-аккаунты и PAT — P1 (FORGE-4).
6. Проверить SMTP (письмо на свой адрес):

   ```powershell
   docker exec forge-gitlab gitlab-rails runner "Notify.test_email('<you@example.com>', 'Forge SMTP test', 'ok').deliver_now"
   ```

7. Закрыть порты брандмауэром: входящие 8929 и 2424 — только с localhost и узлов tailnet
   (`New-NetFirewallRule` с `-RemoteAddress` из tailnet, по образцу правила AI Ollama — `docs/ai/service-host-2026-12-05.md`).

### Версия и обновления

Тег образа закреплён в `FORGE_GITLAB_VERSION` (на 28.12.2026 — `19.7.0-ce.0`, он же `latest`). Перед обновлением:
снять бэкап (ниже), свериться с upgrade path GitLab (через stop-версии; без пропуска major), сменить тег,
`docker compose --env-file .env up -d`. Restore допустим только на ту же версию, что и бэкап.

### Бэкап

Две части — архив данных и конфиг с секретами (без него restore не расшифрует токены и 2FA):

```powershell
# 1. Архив данных: БД, репозитории, загрузки → forge/backups/<timestamp>_<version>_gitlab_backup.tar
docker exec -t forge-gitlab gitlab-backup create STRATEGY=copy

# 2. Конфиг и секреты — в отдельное защищённое место (не в git!)
docker cp forge-gitlab:/etc/gitlab/gitlab.rb            D:\forge-backups\gitlab.rb
docker cp forge-gitlab:/etc/gitlab/gitlab-secrets.json  D:\forge-backups\gitlab-secrets.json
```

`backup_keep_time` (7 дней) чистит только старые архивы в `forge/backups`; конфиг-копии ротируй сам.
Регулярность — ежедневно, планировщиком Windows (задача с теми же двумя командами). Бэкап лежит на хосте:
копия на другой носитель — по необходимости, когда появятся реальные репозитории.

### Проверка restore (та же версия)

Реставрировать надо на **тот же тег** `FORGE_GITLAB_VERSION`, что и бэкап. Безопасная примерка — отдельный
стек с другим именем проекта, своими томами и портами, чтобы не трогать боевой:

```powershell
cd forge
$env:FORGE_CONTAINER_NAME = "forge-restore-gitlab"
$env:FORGE_HTTP_PORT = "8930"; $env:FORGE_SSH_PORT = "2425"
$env:FORGE_EXTERNAL_URL = "http://localhost:8930"
docker compose -p forge-restore --env-file .env up -d
# дождаться healthy (docker compose -p forge-restore ps), затем:
docker cp backups\<archive>_gitlab_backup.tar forge-restore-gitlab:/var/opt/gitlab/backups/
docker cp D:\forge-backups\gitlab.rb           forge-restore-gitlab:/etc/gitlab/gitlab.rb
docker cp D:\forge-backups\gitlab-secrets.json forge-restore-gitlab:/etc/gitlab/gitlab-secrets.json
docker exec -it forge-restore-gitlab gitlab-ctl reconfigure
docker exec -it forge-restore-gitlab gitlab-ctl stop puma
docker exec -it forge-restore-gitlab gitlab-ctl stop sidekiq
docker exec -it -e GITLAB_ASSUME_YES=1 forge-restore-gitlab gitlab-backup restore BACKUP=<timestamp>_<version>
docker exec -it forge-restore-gitlab gitlab-ctl restart
docker exec -it forge-restore-gitlab gitlab-rake gitlab:check SANITIZE=true
docker exec -it forge-restore-gitlab gitlab-rake gitlab:doctor:secrets
```

После рестарта — вход в UI на `http://localhost:8930`, клон тестового репозитория, письмо. Примерка считается
пройденной по этим трём фактам; стек примерки убрать: `docker compose -p forge-restore down -v` (тома примерки
удаляются, боевые — нет). Примерка на боевом стеке: остановить `puma`/`sidekiq`, положить архив в
`/var/opt/gitlab/backups/`, тот же `gitlab-backup restore BACKUP=<...>`, `gitlab-ctl restart`.

## Боты-роли и сессионные ключи (P1, срез S1)

План P1 и контракт — [`docs/specs/taibe-forge-p1.md`](../docs/specs/taibe-forge-p1.md). Сервис `identity` ведёт
реестр ролей-ботов (`roles.json`, образец — `identity/roles.example.json`) и выдаёт сессионный ключ
`frg_<id>.<secret>`: в базе только SHA-256 хэш, срок по умолчанию 8 ч (максимум 24 ч), права — подмножество прав
роли, ротация и отзыв. Выдача/ротация/отзыв и аудит пишутся одной транзакцией в sqlite; `audit.jsonl` — зеркало
таблицы `audit`.

```bash
# мутации требуют админ-токен (значение — только в окружении, не в git)
FORGE_STATE_DIR=/var/lib/forge FORGE_IDENTITY_ADMIN_TOKEN=... \
  python3 forge/identity/identity.py --roles forge/identity/roles.json --port 8089
python3 -m unittest discover -s forge/identity -p 'test_*.py'
```

Примеры (значения — заглушки):

```bash
# выдать ключ сессии роли executor (scope можно только сузить)
curl -sS -H "Authorization: Bearer $FORGE_IDENTITY_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"role":"executor","session":"SCO-1","projects":["taibe/forge"],"actions":["api"],"ttl_seconds":28800}' \
  http://127.0.0.1:8089/tokens
# проверить ключ и scope
curl -sS --data "{\"token\":\"$FORGE_TOKEN\",\"project\":\"taibe/forge\",\"action\":\"api\"}" \
  http://127.0.0.1:8089/validate
# ротация (старый ключ гаснет сразу, срок сессии не продлевается) и отзыв
curl -sS -X POST -H "Authorization: Bearer $FORGE_IDENTITY_ADMIN_TOKEN" http://127.0.0.1:8089/tokens/<id>/rotate
curl -sS -X POST -H "Authorization: Bearer $FORGE_IDENTITY_ADMIN_TOKEN" http://127.0.0.1:8089/tokens/<id>/revoke
```

Ключ `frg_` — ключ наших агентских ворот (фасад S4), не GitLab PAT: fine-grained PAT GitLab выдаёт адаптер (S7)
по команде брокера и сессия получает его один раз для git push. Без `FORGE_IDENTITY_ADMIN_TOKEN` сервер только
читает (`/validate`, `/tokens/{id}`, `/health`). Бинд по умолчанию — `127.0.0.1`.

## GitLab-адаптер (P1, срез S7)

`forge/identity/gitlab_adapter.py` связывает контрольный пункт с GitLab CE: провижинит бот-пользователей по ролям
(`roles.json`), выдаёт и отзывает fine-grained PAT на сессионный ключ `frg_`, регистрирует project-вебхуки в
`forge/gate` и переносит длительности джобов в квоту CI-минут (S5). Сам PAT в базе не хранится — только
`gitlab_token_id` у записи ключа; сессия получает PAT один раз через credential-эндпоинт. Любое обращение к
боевому GitLab — только по «да» владельца; тесты идут против фейкового HTTP-апстрима.

```bash
FORGE_STATE_DIR=/var/lib/forge FORGE_ROLES=forge/identity/roles.json \
  FORGE_GITLAB_URL=http://localhost:8929 FORGE_GITLAB_ADMIN_TOKEN=... \
  python3 forge/identity/gitlab_adapter.py bots
FORGE_GATE_WEBHOOK_URL=http://127.0.0.1:8088/webhook FORGE_WEBHOOK_SECRET=... \
  python3 forge/identity/gitlab_adapter.py webhooks
FORGE_QUOTA_RULES=forge/quota/quotas.json python3 forge/identity/gitlab_adapter.py ci-sync
python3 forge/identity/gitlab_adapter.py pat-issue --token-id <id>     # PAT отдаётся брокеру один раз
python3 forge/identity/gitlab_adapter.py pat-revoke --token-id <id>
FORGE_IDENTITY_ADMIN_TOKEN=... python3 forge/identity/gitlab_adapter.py serve --port 8087
python3 -m unittest discover -s forge/identity -p 'test_*.py'
```

Credential-эндпоинт (`POST /credentials` с `Authorization: Bearer $FORGE_TOKEN`) выдаёт PAT сессии один раз;
повтор — 409. Отзыв — `POST /tokens/{id}/revoke-pat` с админ-токеном. Таблица «действие ключа → permissions»
настраивается через `FORGE_GITLAB_PERMISSIONS` (образец — `identity/gitlab_permissions.example.json`).

## Журнал аудита (P1, срез S3)

`forge/audit` пишет действия агента в ту же sqlite контрольного пункта (`FORGE_STATE_DIR/forge.db`, таблица
`audit`), что и события токенов из `forge/identity`: бот, модель, сессия, **хэш** промпта (сырой промпт не
хранится), ветка/коммит, задача, источник. `audit.jsonl` — зеркало с курсором (чинит неполный хвост и пропавший
файл, ротация по 50 МБ в `audit.jsonl.1`; `prune --days` пересобирает зеркало из оставшихся строк). Сырой промпт
в CLI не передают аргументом (виден в `ps`) — только `prompt_hash` или `append -` из stdin.

```bash
python3 -m unittest discover -s forge/audit -p 'test_*.py'
echo '{"action":"mcp.call","bot":"forge-bot-executor","session":"SCO-1","prompt_hash":"<sha256>"}' | \
  python3 forge/audit/audit.py --state /var/lib/forge append -
python3 forge/audit/audit.py --state /var/lib/forge query --session SCO-1 --limit 50
python3 forge/audit/audit.py --state /var/lib/forge export --out audit-export.jsonl
python3 forge/audit/audit.py --state /var/lib/forge prune --days 90
```

## Бюджеты моделей (P1, срез S6)

`forge/model/budget.py` — прокси перед llm-gateway для агентских сессий: ключ сессии `frg_` (`forge/identity`),
бюджет дня роли по запросам и токенам (`budget.json`, образец `model/budget.example.json`), аудит `model.call` с
`sha256` промпта (сырой промпт не хранится), затем проксирование в llm-gateway с его токеном из окружения.
Превышение — 429 с `Retry-After`.

```bash
FORGE_STATE_DIR=/var/lib/forge FORGE_ROLES=forge/identity/roles.json \
  FORGE_BUDGET_RULES=forge/model/budget.json FORGE_GATEWAY_URL=http://127.0.0.1:8789 \
  FORGE_GATEWAY_TOKEN=... python3 forge/model/budget.py --port 8091
python3 -m unittest discover -s forge/model -p 'test_*.py'
# расход роли за сегодня и чистка старых суток (без запуска сервера)
python3 forge/model/budget.py --state /var/lib/forge --rules forge/model/budget.json --usage-role executor
python3 forge/model/budget.py --state /var/lib/forge --rules forge/model/budget.json --prune-days 7
curl -sS -H "Authorization: Bearer $FORGE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"model":"glm","messages":[{"role":"user","content":"..."}]}' \
  http://127.0.0.1:8091/v1/chat/completions
```

## MCP-фасад (P1, срез S4)

`forge/mcp/facade.py` — гейт перед штатным GitLab MCP-сервером: ключ сессии `frg_` (`forge/identity`), scope из
тела JSON-RPC (метод/инструмент → действие по `tool_actions.example.json`, проект из `arguments.project`),
квота (`forge/quota`), аудит `mcp.call` до вызова (`forge/audit`), затем проксирование в upstream с сервисным
токеном из окружения. Клиентский `Authorization` вверх не уходит; `GET /me` — кто я и что мне можно.

```bash
FORGE_STATE_DIR=/var/lib/forge FORGE_ROLES=forge/identity/roles.json \
  FORGE_QUOTA_RULES=forge/quota/quotas.json FORGE_UPSTREAM_URL=http://127.0.0.1:8095/mcp \
  FORGE_UPSTREAM_TOKEN=... python3 forge/mcp/facade.py --port 8090
python3 -m unittest discover -s forge/mcp -p 'test_*.py'
curl -sS -H "Authorization: Bearer $FORGE_TOKEN" http://127.0.0.1:8090/me
curl -sS -H "Authorization: Bearer $FORGE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' http://127.0.0.1:8090/mcp
```

## Квоты (P1, срез S5)

`forge/quota` считает в общей sqlite контрольного пункта: запросы на ключ (окно минуты и суток), параллельные
сессии роли (по активным ключам `forge/identity`), CI-минуты проекта за сутки. Правила — `quotas.json` (образец
`quota/quotas.example.json`). Превышение — `QuotaExceeded(scope, retry_after)`; фасад отдаёт 429 с `Retry-After`.

```bash
python3 -m unittest discover -s forge/quota -p 'test_*.py'
python3 forge/quota/quota.py --state /var/lib/forge --rules forge/quota/quotas.json \
  check-request --token-id <id> --role executor
python3 forge/quota/quota.py --state /var/lib/forge --rules forge/quota/quotas.json \
  parallel --role executor --session SCO-1
python3 forge/quota/quota.py --state /var/lib/forge --rules forge/quota/quotas.json \
  ci --project taibe/forge --add 5
```

## Приёмник вебхуков и вебхук-шина (P1, срез S2)

```bash
FORGE_WEBHOOK_SECRET=... FORGE_JOURNAL=/var/lib/forge/events.jsonl \
  FORGE_STATE_DIR=/var/lib/forge FORGE_BUS_SUBSCRIBERS=forge/bus/subscribers.json \
  python3 forge/gate/gate.py --port 8088
python3 forge/bus/bus.py --state /var/lib/forge --subscribers forge/bus/subscribers.json \
  run --interval 5        # доставка подписчикам: ретраи, DLQ
python3 -m unittest discover -s forge/gate -p 'test_*.py'
python3 -m unittest discover -s forge/bus -p 'test_*.py'
```

Вебхук GitLab → `POST http://<gate>:8088/webhook` (Secret Token = `FORGE_WEBHOOK_SECRET`; без секрета gate не
стартует); запись журнала: `at`, `kind`, `action`, `project`, `iid`, `user`. При заданных `FORGE_STATE_DIR` и
`FORGE_BUS_SUBSCRIBERS` событие публикуется в шину: дедуп по `X-Gitlab-Event-UUID`, доставка подписчикам (вид и
проект из `subscribers.json`), подпись `X-Forge-Signature: sha256=<hmac(secret, "<X-Forge-Timestamp>." + body)>`,
ретраи с backoff, после 5 попыток — DLQ (`bus.py retry-dead`), чистка старых событий — `bus.py prune --days 90`.
Секрет подписчика задаётся именем переменной (`secret_env`), само значение — только в окружении; `auth_env` (по
желанию) добавляет к доставке `Authorization: Bearer <значение>`, которым закрыт `/events` у `policy`
(в `subscribers.example.json` подписчик `policy` уже настроен на `http://policy:8092/events`).

## Политика апрувов и проверок (P2, FORGE-5)

`forge/policy/policy.py` закрывает то, чего нет в GitLab CE: обязательные апрувы, привязку апрува к
head SHA, свой журнал проверок (Checks API) и допуск MR к мёржу. Агент не вливает сам: MR бота требует
апрува человека (бот-апрувер и автор отклоняются). Правила — `policy.json` (образец
`policy/policy.example.json`): `defaults`, `agents` (бот-аккаунты), `projects` с наложением полей.
Состояние — в общей sqlite (`mr_state`, `approvals`, `checks`).

```bash
FORGE_STATE_DIR=/var/lib/forge FORGE_POLICY_RULES=forge/policy/policy.json \\
  FORGE_POLICY_ADMIN_TOKEN=... python3 forge/policy/server.py --port 8092
python3 -m unittest discover -s forge/policy -p 'test_*.py'
```

API (loopback; мутации — `Authorization: Bearer $FORGE_POLICY_ADMIN_TOKEN`, без него только чтение):
`GET /merge-status?project=&mr=`, `POST /events` (вебхук или доставка шины), `POST /approvals` и
`/approvals/revoke`, `POST /checks` и `PATCH /checks/{id}`, `POST /queue`, `POST /queue/process`,
`POST /queue/{id}/cancel`, `GET /queue`, `GET /checks`, `GET /health`.

## Очередь слияния (P2, FORGE-5)

`forge/policy/merge_queue.py` — своя очередь слияния (merge trains в CE нет): FIFO по проекту, один
активный слот, повторная проверка допуска и head SHA перед мёржем, мёрж через `GitLabAdapter`
(`PUT /api/v4/projects/.../merge_requests/<iid>/merge`, токен — `FORGE_GITLAB_TOKEN`). Ошибка или
устаревший SHA переводят запись в `failed` без вызова адаптера.

```bash
python3 forge/policy/merge_queue.py --state /var/lib/forge --config forge/policy/policy.json \\
  queue list --project taibe/forge
FORGE_GITLAB_URL=https://gitlab.example FORGE_GITLAB_TOKEN=... \\
  python3 forge/policy/merge_queue.py --state /var/lib/forge --config forge/policy/policy.json \\
  queue process --project taibe/forge
```

## Экраны и бренд (P2, FORGE-5)

`forge/ux/ux.py` — read-only экраны из той же sqlite: дашборд агентской активности (`/`), ревью MR с
апрувами, проверками, допуском и местом в очереди (`/review?project=&mr=`), проверки (`/checks`).
Бренд — **tAIBE Forge** (коротко **Forge**), знак — `ux/static/forge-mark.svg`, дизайн-система —
`ux/static/tokens.css` (токены цветов/отступов/типографики и компоненты без сборки).

```bash
FORGE_STATE_DIR=/var/lib/forge FORGE_POLICY_RULES=forge/policy/policy.json \\
  python3 forge/ux/ux.py --port 8093
python3 -m unittest discover -s forge/ux -p 'test_*.py'
```
## Миграция с GitHub (P3, FORGE-6)

План и контракт — [`docs/specs/taibe-forge-p3.md`](../docs/specs/taibe-forge-p3.md). `forge/migration/migrate.py`
ведёт перенос репозиториев и issues штатным GitHub-импортёром GitLab (`POST /api/v4/import/github`): GitHub на
время перехода становится зеркалом чтения (репозитории архивируются), отключение — воротами после сверки
числа issues и статуса импорта. Состояние — общая sqlite `FORGE_STATE_DIR/forge.db` (`migration_repos`,
`migration_meta`), действия — в аудит; токены только из окружения (`GITHUB_TOKEN`, `GITLAB_TOKEN`).

```bash
GITHUB_TOKEN=... GITLAB_TOKEN=... python3 forge/migration/migrate.py --state /var/lib/forge \
  plan --owner acme --target-namespace forge
python3 forge/migration/migrate.py --state /var/lib/forge import --wait
python3 forge/migration/migrate.py --state /var/lib/forge verify
python3 forge/migration/migrate.py --state /var/lib/forge mirror
python3 forge/migration/migrate.py --state /var/lib/forge decommission --confirm
python3 -m unittest discover -s forge/migration -p 'test_*.py'
```

Порядок: `plan` → `import` → `verify` → `mirror` → `decommission`. `import` повторно не запускает уже
импортированные проекты; `mirror` архивирует только завершённые импорты; `decommission` без `--confirm`
показывает готовность и чек-лист (перевести remote на Forge, отозвать GitHub-токены и вебхуки), а с `--confirm`
ставит отметку отключения.

## Слой одним стеком (compose.layer.yml)

`forge/compose.layer.yml` поднимает весь агентский слой поверх стенда: gate (вебхуки + публикация в шину), bus
(доставка подписчикам), identity (сессии), adapter (боты и PAT), mcp (фасад), policy (апрувы, проверки, очередь
слияния) и ux (экраны). Образ — `python:3.13-slim`, код монтируется из `forge/` read-only, состояние — `forge/state`,
конфиги — `forge/config`, сеть — `forge_default` стенда (GitLab виден как `http://gitlab:8929`), порты — на 127.0.0.1.

```bash
mkdir -p forge/state forge/config
cp forge/identity/roles.example.json    forge/config/roles.json
cp forge/quota/quotas.example.json      forge/config/quotas.json
cp forge/policy/policy.example.json     forge/config/policy.json
cp forge/bus/subscribers.example.json   forge/config/subscribers.json
cp forge/mcp/tool_actions.example.json  forge/config/tool-actions.json
# в forge/.env — секреты слоя: FORGE_WEBHOOK_SECRET, FORGE_IDENTITY_ADMIN_TOKEN,
# FORGE_POLICY_ADMIN_TOKEN, FORGE_GITLAB_ADMIN_TOKEN (см. forge/.env.example)
docker compose -f forge/compose.layer.yml --env-file forge/.env up -d
```

Примеры конфигов — отправная точка: проекты, URL подписчиков и адрес upstream GitLab MCP в `forge/config/*.json`
правятся под стенд (подписчики внутри сети — адреса вида `http://<сервис>:<порт>/...`).

## Приёмка MVP (FORGE-1)

Чек-лист «Приёмка MVP» из [`docs/specs/taibe-forge.md`](../docs/specs/taibe-forge.md) прогоняет `forge/acceptance/mvp.py`:
стан и версия, HTTPS, цикл ветка → MR → комментарий → пайплайн → мёрж, бот с fine-grained PAT (выдача из сессии,
права в пределах проекта, отзыв), вебхук-шина, журнал аудита, отказ квот. Тестовый проект удаляется в конце
(`--keep` — оставить, `--project group/project` — чужой проект, не трогается). Локальная часть (шина, аудит,
квоты) идёт и без стенда. Токены — только из окружения, в вывод не попадают.

```bash
FORGE_GITLAB_URL=https://gitlab.example FORGE_GITLAB_ADMIN_TOKEN=... \
FORGE_GATE_WEBHOOK_URL=http://127.0.0.1:8088/webhook FORGE_WEBHOOK_SECRET=... \
FORGE_JOURNAL=/var/lib/forge/events.jsonl FORGE_STATE_DIR=/var/lib/forge \
  python3 forge/acceptance/mvp.py
python3 -m unittest discover -s forge/acceptance -p 'test_*.py'
```

`--allow-http` — примерка без HTTPS (в отчёте warn); без него http-стенд — fail. `--json` — машинный отчёт,
код возврата 0 — нет fail-проверок, 1 — есть, 2 — не заданы адрес или токен.

## GitLab CI и раннер (перенос с GitHub Actions)

Корневой `.gitlab-ci.yml` — зеркало `.github/workflows/*` для переезда репозитория на Forge: те же 19 джобов
(checks, eval, forge, layer, boards, infra, ops-console) с закреплёнными образами и версиями инструментов,
правила по изменённым путям и ручной джоб `forge:acceptance` (появляется, когда заданы `FORGE_GITLAB_URL` и
`FORGE_GITLAB_ADMIN_TOKEN` в CI/CD-переменных). GitLab-раннер — docker-исполнитель.

Не перенесено (нужен особый раннер, остаётся в `.github/workflows`): `mcp-hub-ci` (macOS), `agent-bridge`
(go + node + uv в одном джобе) и публикация образов `ops-console-image` / `queue-rust-image` (свой registry и
дайджест для HR-деплоя).

```powershell
# раннер на Windows-машине рядом со стендом (Docker Desktop)
docker run -d --name forge-runner --restart always `
  -v //var/run/docker.sock:/var/run/docker.sock `
  -v D:\forge-runner\config:/etc/gitlab-runner `
  gitlab/gitlab-runner:latest
# токен: GitLab → Admin → CI/CD → Runners → New instance runner
docker exec forge-runner gitlab-runner register --non-interactive `
  --executor docker --docker-image python:3.13-slim --docker-volumes /cache `
  --url http://<gitlab-url> --token <runner-token>
```

Джобы `checks:repo`, `layer:verdicts` и `boards:lint` просят полную историю (`GIT_DEPTH: 0`); джоб
`boards:api-integration` поднимает `postgres:16` сервисом и форвардит 55432 → 5432 (гард тестов не пускает 5432).

## gh-шим, первый срез (FORGE-7, только чтение)

`forge/gh_shim/gh_shim.py` — тонкий `gh` поверх GitLab REST (вариант A из
[`docs/specs/taibe-forge-gh-shim.md`](../docs/specs/taibe-forge-gh-shim.md)): те же подкоманды и поля JSON, которые
читают Нерв, очередь, хуки и консилиум. Чтение: `pr view/list/checks/diff`, `issue list/view`, `run list/view`,
`repo view`, `api` (GET `…/issues/{n}/comments` и `…/pulls`), `auth status`. Запись: `pr comment/edit/create/close`,
`issue comment` и `pr merge` (сверяет `--match-head-commit` с head SHA MR; при заданном `FORGE_POLICY_URL` спрашивает
`/merge-status` у политики апрувов и не вливает без допуска). `run rerun` и пишущий `gh api` — код 2.

```bash
export FORGE_GITLAB_URL=https://gitlab.example FORGE_TOKEN=<pat> GH_REPO=forge/taibe
./forge/gh_shim/gh pr list --state open --json number,headRefOid,headRefName,labels
# чтобы звать привычным именем на время пилота — отдельная папка впереди PATH
mkdir -p ~/.local/share/forge-shim && ln -sf "$PWD/forge/gh_shim/gh" ~/.local/share/forge-shim/gh
PATH="$HOME/.local/share/forge-shim:$PATH" gh pr view 7 --json state,statusCheckRollup
python3 -m unittest discover -s forge/gh_shim -p 'test_*.py'
```

Переменные: `FORGE_GITLAB_URL` (или `GITLAB_URL`), `FORGE_TOKEN` / `GH_TOKEN` / `GITLAB_TOKEN`, `GH_REPO` /
`FORGE_PROJECT` (иначе — из `git remote origin`), `FORGE_TARGET_NAMESPACE` (проект в GitLab в другом namespace:
`owner/repo` → `ns/repo`), `FORGE_REPO_MAP` (`owner/repo=group/project,…`) и `FORGE_POLICY_URL` (проверка допуска
`pr merge` у `forge/policy/server.py`). `--jq/-q` понимает простые пути
(`.field`, `.a.b`, `.[0]`, `.[]`). Поля GitHub собираются из GitLab: PR = MR, `headRefOid` = `sha` MR,
`statusCheckRollup` = джобы последнего пайплайна головы (`success`→`SUCCESS`, `failed`→`FAILURE`), `files` = список
изменённых файлов MR с `changeType` (`ADDED`/`MODIFIED`/`DELETED`/`RENAMED`), `comments` = комментарии MR
и issue в одной форме GitHub (`author.login`, `body`, `isMinimized`; system-заметки GitLab отброшены; читаются
все страницы, MR без пользовательских заметок не запрашивается, ошибка GitLab на `/notes` — код ошибки шима,
а не пустой список; у `gh api …/issues/{n}/comments` — REST-форма `user`/`created_at`, тоже без system) —
их ждёт кворум линз конвейера,
`mergeCommit` = `{"oid": merge_commit_sha}` у влитого MR (берётся первым; запасной —
`squash_commit_sha`, если `merge_commit_sha` пуст),
`null` до мёржа (и у открытого MR, даже если GitLab уже отдал sha); влитый rebase/fast-forward MR без обоих sha —
явная ошибка шима (код 2), а не `null`; `mergeable`/`mergeStateStatus` — по `detailed_merge_status`, `run` = пайплайн.

## Ограничения и известные риски

- **8 ГБ — режим экономии.** Отключены встроенные Prometheus/monitoring, registry и Pages; Puma 2 воркера,
  Sidekiq 10. Тяжёлые CI-джобы в этом же контейнере не запускать — раннер отдельно и с квотой (P1).
- **Swap обязателен**: без swap в WSL2 сборка и CI будут падать по OOM. Swap в `.wslconfig` — общий для всей VM.
- **Один контейнер на всю VM**: при пике памяти OOM-killer WSL2 может снять и песочницу, и GitLab; лимит
  `FORGE_MEM_LIMIT=8g` защищает хост, не гарантирует соседей — не поднимать параллельно тяжёлые задачи.
- **Ресурсосбережение Docker Desktop** может усыплять WSL-VM; первый запрос после простоя медленный, CI-пайплайны
  требуют, чтобы машина не спала.
- **HTTPS — только после домена.** До этого вход по `http://localhost:8929`: не выставлять порт в интернет.
- **Restore — только на ту же версию.** Обновление — по upgrade path GitLab; откат через restore.
- **Bind-mount только `./backups`**: данные GitLab (PostgreSQL/Gitaly) — в именованных томах WSL2, на NTFS их
  не держать (права и скорость).
- **CE-ограничения**: нет audit events, обязательных апрувов, merge trains, push rules — закрываются своим слоем
  (спека, раздел «Решения»).
- **gh-шим: MR, влитый rebase/fast-forward, без merge-коммита.** GitLab не отдаёт ни `merge_commit_sha`, ни
  `squash_commit_sha`, поэтому `gh pr view --json mergeCommit` отвечает явной ошибкой (код 2) — `null` остаётся
  только у не влитого MR; потребителю (например `eval/nerve/deploy.py`) различие видно по коду выхода.
- **Удалённый запуск на Windows-машине — владелец**: этот репозиторий даёт только compose, `.env.example`,
  процедуры и проверку конфигурации.
