# forge — tAIBE Forge: свой GitHub-аналог на GitLab CE

Часть продукта tAIBE: стенд GitLab CE и наш агентский слой поверх его REST/GraphQL/вебхуков
(боты и токены, вебхук-шина, журнал аудита, политика апрувов). Спека — [`docs/specs/taibe-forge.md`](../docs/specs/taibe-forge.md);
карточки — t-boards, проект FORGE.

## Что здесь

| Путь | Что | Фаза |
|---|---|---|
| `compose.yml` | Стенд GitLab CE (official image), тома, SMTP, порты | P0 (FORGE-3) |
| `gate/gate.py` | Приёмник вебхуков GitLab → журнал JSONL, `/health` | P1 (FORGE-4) |
| `gate/test_gate.py` | Тесты приёмника (stdlib unittest) | — |

## Стенд (P0)

Стенд живёт на Windows-машине (ai-server) отдельным продуктом и контейнером (решение владельца 27.12).
Переменные — `forge/.env` (не в git): `FORGE_EXTERNAL_URL`, `FORGE_SSH_PORT`, `FORGE_SMTP_HOST`, `FORGE_SMTP_PORT`,
`FORGE_SMTP_USER`, `FORGE_SMTP_PASSWORD`, `FORGE_SMTP_FROM`.

```bash
cd forge
docker compose --env-file .env up -d
```

Минимум по docs GitLab: 8 vCPU, 16 ГБ RAM (8 ГБ с ограничениями), 40 ГБ + репозитории + PostgreSQL, SSD.
После первого подъёма — закрепить точную версию образа в `compose.yml`, снять бэкап (`gitlab-backup`) и проверить
restore на ту же версию.

Проверено в облачной песочнице (27.12, 4 vCPU / 15 ГБ, образ `gitlab/gitlab-ce:latest` — 19.7.0): подъём ~2 мин 50 с
до первого 200 на `/users/sign_in`, память в покое ~5 ГБ, тома ~0,5 ГБ. Что стоит знать:
- образ пинить после первого подъёма (на 27.12 `latest` = 19.7.0);
- `POST /oauth/token` с `grant_type=password` в 19.7.0 отвечает `unsupported_grant_type` — root-токен делают через
  `gitlab-rails runner`, а `/api/v4/version` без токена даёт 401 (healthcheck — `/users/sign_in`);
- вебхуки на локальную сеть GitLab по умолчанию блокирует (`BlockedUrlError`): для внутренней шины включить
  `PUT /api/v4/application/settings {"allow_local_requests_from_web_hooks_and_services": true}` и подождать пару минут,
  пока настройка докатится до Sidekiq;
- `extra_hosts: host.docker.internal:host-gateway` уже в `compose.yml` — gate из контейнера доступен по нему;
- в пустом репозитории коммит бота с `start_branch: main` даёт 403 — нужен начальный коммит в main от владельца.

## Приёмник вебхуков (P1)

```bash
FORGE_GATE_HOST=0.0.0.0 FORGE_WEBHOOK_SECRET=... FORGE_JOURNAL=/var/lib/forge/events.jsonl python3 gate/gate.py --port 8088
python3 -m unittest discover -s forge/gate -p 'test_*.py'
```

Вебхук GitLab → `POST http://<gate>:8088/webhook` (Secret Token = `FORGE_WEBHOOK_SECRET`); запись журнала:
`at`, `kind`, `action`, `project`, `iid`, `user`, а у push — ещё `ref`, `after`, `commits`.
`FORGE_GATE_HOST` по умолчанию `127.0.0.1` — чтобы gate был виден из контейнера GitLab, ставьте `0.0.0.0`.
