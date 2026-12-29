# tAIBE Forge P3 — миграция с GitHub (FORGE-6): план и контракт

> **Статус (2026-12-28):** v1. Родительская спека — [`taibe-forge.md`](taibe-forge.md) (решения v1, 27.12);
> P1 — [`taibe-forge-p1.md`](taibe-forge-p1.md). Карточка — FORGE-6, проект FORGE в t-boards.

## Цель P3

Перенести репозитории и issues из GitHub в GitLab CE **штатным GitHub-импортёром GitLab**; на время перехода
GitHub остаётся зеркалом чтения (архив), а отключение GitHub — только после сверки импорта и архивации.

## Решения

| Развилка | Решение | Почему |
|---|---|---|
| Импорт репозиториев и issues | `POST /api/v4/import/github` по одному репозиторию: `repo_id`, `personal_access_token`, `target_namespace`, `new_name`, `optional_stages` (`attachments_import`, `collaborators_import`, `single_endpoint_notes_import`) | issues, MR, комментарии и вложения переносит сам GitLab; своего импортёра не пишем |
| Зеркало чтения | GitHub-репозиторий архивируется (`PATCH /repos/{owner}/{repo}` `{"archived": true}`) только после `import_status=finished` | архив делает репозиторий read-only, откат без потери истории |
| Сверка | `import_status=finished` и число issues GitHub (без PR) = числу issues GitLab | отличимый признак, что issues доехали |
| Отключение GitHub | ворота `decommission`: все репозитории импортированы, заархивированы и сверены; иначе — список блокеров и exit 2 | нельзя отключать GitHub раньше зеркала и сверки |
| Токены | `GITHUB_TOKEN`, `GITLAB_TOKEN` — только из окружения; в argv и вывод не попадают | секреты не в `ps` и не в логах |
| Состояние | общая sqlite `FORGE_STATE_DIR/forge.db`: `migration_repos`, `migration_meta`; действия — в аудит (`migration.import|mirror|verify|decommission`) | один контрольный пункт Forge, идемпотентность и наблюдение |

## Контракт (`forge/migration/migrate.py`)

- **`inventory --owner O`** — чтение репозиториев GitHub: `/orgs/{O}/repos`, при 404 — `/users/{O}/repos`;
  пагинация `per_page`/`page`; запись: `id`, `full_name`, `name`, `default_branch`, `archived`, `private`,
  `has_issues`, `open_issues`, `html_url`. Битый ответ GitHub — отказ, а не догадка.
- **`plan --owner O --target-namespace NS`** — план импорта в состоянии: `github_id → target_namespace/new_name`
  (имя проекта = имя репозитория); повтор обновляет план, не трогая прогресс.
- **`import [--owner O --target-namespace NS] [--wait] [--timeout S] [--poll-interval S]`** — для каждого
  запланированного репозитория запускает GitHub-импорт GitLab; `201/200` → `gitlab_project_id` и статус;
  `400/409/422` — пробует взять уже существующий проект `GET /projects/{NS%2Fname}` (повтор после сбоя);
  без `--wait` обновляет статусы незавершённых; с `--wait` ждёт терминального статуса
  (`finished|failed|canceled`) до таймаута. Повторный вызов не запускает импорт повторно.
- **`mirror`** — архивирует на GitHub только репозитории с `import_status=finished` и проверяет
  `archived=true` (ответ `PATCH`, при необходимости `GET`); недопечённые — в списке отказа (exit 2).
- **`verify`** — сверяет по каждому репозиторию: статус импорта `finished`, число issues GitHub (`/issues?
  state=all`, без элементов с `pull_request`) и GitLab (`/projects/{id}/issues?scope=all&state=all`);
  совпадение пишет `verified_at`, расхождение — `ok: false` (exit 2) и сбрасывает `verified_at`.
- **`decommission [--confirm]`** — ворота отключения GitHub: без подтверждённого импорта, архива и сверки
  отдаёт `ready: false` и `blockers` (exit 2). Готовый результат — чек-лист (перевести remote на
  `FORGE_EXTERNAL_URL`, отозвать GitHub-токены/секреты вебхуков, выключить интеграции и CI, смотрящие на
  GitHub; архив GitHub остаётся зеркалом чтения); `--confirm` пишет `migration_meta.decommissioned_at` в аудит.
- **`status`** — состояние миграции, блокеры, отметка отключения (токены не нужны).
- **Аудит** — `migration.import` (`started`/терминальный статус), `migration.mirror` (`archived`),
  `migration.verify` (`ok|mismatch`), `migration.decommission` (`confirmed`), `source=migration`; сбой журнала
  не отменяет шаг (best-effort, ошибка в stderr).

## CLI

```bash
export GITHUB_TOKEN=... GITLAB_TOKEN=...           # секреты — только в окружении
python3 forge/migration/migrate.py --state /var/lib/forge plan --owner acme --target-namespace forge
python3 forge/migration/migrate.py --state /var/lib/forge import --wait
python3 forge/migration/migrate.py --state /var/lib/forge verify
python3 forge/migration/migrate.py --state /var/lib/forge mirror
python3 forge/migration/migrate.py --state /var/lib/forge decommission --confirm
python3 -m unittest discover -s forge/migration -p 'test_*.py'
```

GitLab по умолчанию — `http://localhost:8929` (`FORGE_GITLAB_URL`/`--gitlab-url`), GitHub API —
`https://api.github.com` (`FORGE_GITHUB_API`/`--github-api`).

## Приёмка

- Тесты `forge/migration/test_migrate.py` на фейковых GitHub и GitLab: пагинация и запасной путь `/users/`,
  запуск нативного импорта с нужными полями, ожидание статуса, повтор без второго импорта, подхват уже
  существующего проекта, ошибка статуса импорта, архив только завершённых, сверка числа issues (включая
  исключение PR из GitHub), ворота отключения и чек-лист, CLI без утечки токенов.
- Живой прогон на стенде GitLab CE — владелец/оператор: план, импорт, сверка, зеркало, отключение.

## Вне объёма P3

- Удаление GitHub-репозиториев и отзыв токенов через API (делает владелец по чек-листу).
- Перенос Actions → CI/CD GitLab (заготовка — корневой `.gitlab-ci.yml`: 19 джобов, кроме macOS/agent-bridge и
  публикации образов; см. `forge/README.md`) и GitHub Apps (в CE их нет — см. родительскую спеку).
- Непрерывная синхронизация GitHub → GitLab (`continuous_sync` — Premium).
