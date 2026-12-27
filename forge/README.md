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

## Приёмник вебхуков (P1)

```bash
FORGE_WEBHOOK_SECRET=... FORGE_JOURNAL=/var/lib/forge/events.jsonl python3 gate/gate.py --port 8088
python3 -m unittest discover -s forge/gate -p 'test_*.py'
```

Вебхук GitLab → `POST http://<gate>:8088/webhook` (Secret Token = `FORGE_WEBHOOK_SECRET`); запись журнала:
`at`, `kind`, `action`, `project`, `iid`, `user`.
