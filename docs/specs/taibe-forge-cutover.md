# tAIBE Forge — комплексное переключение с GitHub (runbook)

> **Статус (2026-12-30):** 📋 план v1. Спека Forge — [`taibe-forge.md`](taibe-forge.md), фазы:
> [`taibe-forge-p1.md`](taibe-forge-p1.md) (агентский слой), [`taibe-forge-p2.md`](taibe-forge-p2.md) (политика и UX),
> [`taibe-forge-p3.md`](taibe-forge-p3.md) (миграция), паритет — [`taibe-forge-parity.md`](taibe-forge-parity.md),
> gh-шим — [`taibe-forge-gh-shim.md`](taibe-forge-gh-shim.md). Переключение — после тестирования на стенде и когда
> всё готово (решение владельца 29.12).

## Принцип

GitHub до конца переключения остаётся источником истины и зеркалом чтения. Каждая фаза имеет ворота: пока они не
пройдены, следующая не начинается, откат — возврат на прежний контур без потери истории. Ничего не удаляем: архив
GitHub и бэкап стенда — страховка.

## Предусловия (все обязательны до фазы 1)

- [ ] Стенд GitLab CE поднят на Windows-машине (`forge/compose.yml`), вход по HTTPS или осознанный `--allow-http` до домена,
      бэкап снят и restore проверен на тот же тег (`forge/README.md`).
- [ ] `forge/acceptance/mvp.py` — все проверки `pass`/`warn`, fail нет (стан, цикл ветка→MR→пайплайн→мёрж, бот с
      fine-grained PAT и его отзыв, вебхуки, аудит, квоты).
- [ ] Слой поднят одним стеком (`forge/compose.layer.yml`): gate, bus, identity, adapter, mcp, policy, ux.
- [ ] GitLab Runner зарегистрирован (docker-исполнитель), пайплайн корневого `.gitlab-ci.yml` зелёный на тестовом проекте.
- [ ] Решение по домену и SMTP-письмо проверено (`Notify.test_email`).
- [ ] Решение владельца по инструментам, которые зовут `gh` (варианты A/C из [`taibe-forge-gh-shim.md`](taibe-forge-gh-shim.md)).

## Фазы

### 1. Импорт и сверка (GitHub активен)

```bash
GITHUB_TOKEN=... GITLAB_TOKEN=... python3 forge/migration/migrate.py --state /var/lib/forge \
  plan --owner agolubenk --target-namespace forge
python3 forge/migration/migrate.py --state /var/lib/forge import --wait
python3 forge/migration/migrate.py --state /var/lib/forge verify
```

Ворота: `verify` — `ok: true` по каждому репозиторию (импорт `finished`, число issues совпадает с GitHub).

### 2. CI на GitLab

- Прогнать `.gitlab-ci.yml` на импортированном проекте, сверить наборы джобов с `.github/workflows/*`.
- Ворота: пайплайн зелёный; не перенесённые джобы (mcp-hub macOS, agent-bridge, образы ops-console/queue-rust)
  осознанно остаются на GitHub или получают свой раннер/registry.
- После ворот — `python3 forge/migration/migrate.py --state /var/lib/forge mirror`: GitHub-репозитории
  архивируются, GitHub Actions на них останавливаются, GitHub становится зеркалом чтения.

### 3. Агентский слой и политика

- Роли и боты (`forge/identity`), вебхуки проектов (`gitlab_adapter.py webhooks`), подписчики шины, журнал аудита,
  квоты, политика апрувов (`forge/policy`), экраны (`forge/ux`).
- Ворота: тестовый MR агента не вливается без человеческого апрува; апрув привязан к head SHA; события
  issue/MR/pipeline/comment доходят до подписчиков; в аудите есть бот, модель, сессия, хэш промпта, ветка.

### 4. Инструменты команды (потребители `gh`)

Нерв (`eval/nerve/gh_source.py`), очередь и мёрж (`infra/queue-rust`, `infra/ops-console`), хуки
(`.claude/hooks/pre-tool-use-merge-guard.py`), консилиум (`infra/ai-council/pr_repo.py`), конвейер — переводятся
по одному, на выбор: A — тонкий shim `gh` (первый срез только чтение) или C — `glab`/MCP-фасад.
Ворота по каждому потребителю: свои тесты зелёные на Forge-проекте, живой вызов проходит; `gh` с GitHub больше не
нужен. Пока потребитель не переведён — он ходит в GitHub-зеркало чтения (оно ещё живо).

### 5. Отключение GitHub

```bash
python3 forge/migration/migrate.py --state /var/lib/forge decommission
python3 forge/migration/migrate.py --state /var/lib/forge decommission --confirm
```

Перед `--confirm` — чек-лист из вывода: remote переведены на `FORGE_EXTERNAL_URL`, GitHub-токены/вебхуки/секреты
отозваны, интеграции и CI, смотрящие на GitHub, выключены, архив GitHub остаётся зеркалом чтения.

## Откат

| Когда | Как откатиться |
|---|---|
| До `mirror` | Ничего не менялось: GitHub — источник истины |
| После `mirror`, до `decommission` | Снять архив с GitHub-репозиториев (`archived: false`) и вернуть remote на GitHub; правки, сделанные в Forge, влить как обычный PR |
| После `decommission` | Вернуть GitHub-репозитории как источник и восстановить стенд из бэкапа (`forge/README.md`, restore на тот же тег) |

## Что осознанно не переносится

- Совместимость GitHub Actions 1:1 и marketplace, GitHub Apps, Codespaces, Copilot — см. матрицу паритета.
- Непрерывная синхронизация GitHub → GitLab (Premium) — GitHub-зеркало только на чтение до `decommission`.
- Публикация образов `ops-console` и `queue-rust` в GitLab Registry и macOS `mcp-hub` CI — отдельным решением,
  когда появится свой registry/раннер (см. [`forge/README.md`](../../forge/README.md)).
