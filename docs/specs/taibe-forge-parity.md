# tAIBE Forge — матрица паритета GitHub → GitLab CE

> **Статус (2026-12-28):** ✅ матрица v2 (FORGE-2): полный перечень возможностей GitHub, которыми пользуется
> команда (9 workflow в `.github/workflows/`, 11 разных `uses:`-действий, `secrets.GITHUB_TOKEN`,
> `.github/PULL_REQUEST_TEMPLATE.md`, `.github/dependabot.yml`, `gh` как основной CLI процесса), их аналог в
> GitLab CE, наш слой или отказ. Решения и границы — [`taibe-forge.md`](taibe-forge.md); срезы — P1
> [`taibe-forge-p1.md`](taibe-forge-p1.md), P2 [`taibe-forge-p2.md`](taibe-forge-p2.md), P3
> [`taibe-forge-p3.md`](taibe-forge-p3.md); код и запуск — [`forge/README.md`](../../forge/README.md).
> v1 (15 функций) влита в PR #1020; v2 расширена до замера использования, точных статусов и ссылок на файлы срезов.

## Как читать

- **есть в GitLab** — GitLab CE (MIT) даёт из коробки, без лицензии и правок ядра; своего кода не нужно.
- **нужен слой** — в CE нет или только в Premium/Ultimate: закрывает наш срез в `forge/` (ссылка в строке).
- **не берём** — вне v1; рядом причина и чем заменяем.

Срезы и фазы:

| Срез | Карточка | Где | PR |
|---|---|---|---|
| Стенд GitLab CE (образ, SMTP, бэкап, restore) | FORGE-3 | `forge/compose.yml`, `forge/.env.example`, [`forge/README.md`](../../forge/README.md) | #994 |
| S1 боты-роли и сессионные ключи `frg_` | FORGE-4 | [`forge/identity/identity.py`](../../forge/identity/identity.py), [`roles.example.json`](../../forge/identity/roles.example.json) | #1000 |
| S3 журнал аудита | FORGE-4 | [`forge/audit/audit.py`](../../forge/audit/audit.py) | #1006 |
| S2 вебхук-шина + приёмник | FORGE-4 | [`forge/bus/bus.py`](../../forge/bus/bus.py), [`forge/gate/gate.py`](../../forge/gate/gate.py) | #1010 |
| S5 квоты (запросы, сессии, CI-минуты) | FORGE-4 | [`forge/quota/quota.py`](../../forge/quota/quota.py) | #1012 |
| S4 MCP-фасад | FORGE-4 | [`forge/mcp/facade.py`](../../forge/mcp/facade.py), [`tool_actions.example.json`](../../forge/mcp/tool_actions.example.json) | #1014 |
| S6 бюджеты моделей | FORGE-4 | [`forge/model/budget.py`](../../forge/model/budget.py) | #1016 |
| S7 GitLab-адаптер (боты, PAT, вебхуки, CI-минуты) | FORGE-4 | [`forge/identity/gitlab_adapter.py`](../../forge/identity/gitlab_adapter.py), [`gitlab_permissions.example.json`](../../forge/identity/gitlab_permissions.example.json) | #1023 |
| Политика апрувов, Checks, очередь слияния, UX, бренд | FORGE-5 | [`forge/policy/policy.py`](../../forge/policy/policy.py), [`merge_queue.py`](../../forge/policy/merge_queue.py), [`server.py`](../../forge/policy/server.py), [`forge/ux/ux.py`](../../forge/ux/ux.py) | #1034 |
| Миграция с GitHub (импорт, зеркало, decommission) | FORGE-6 | [`forge/migration/migrate.py`](../../forge/migration/migrate.py) | #1024 |
| Оценка gh-шима (кода нет) | FORGE-7 | [`taibe-forge-gh-shim.md`](taibe-forge-gh-shim.md) | #1082 |

## Код, ревью, ветки

| # | Возможность GitHub | GitLab CE сразу | Наш слой / где | Статус |
|---|---|---|---|---|
| 1 | Репозитории, ветки, теги, deploy keys | git по HTTP/SSH, ветки, теги, deploy keys | Не нужен; стенд — [`forge/compose.yml`](../../forge/compose.yml) (FORGE-3) | **есть в GitLab** |
| 2 | Защита веток и тегов (protected branches/tags: запрет force-push и удаления, роли на пуш) | protected branches, protected tags, allowed to merge/push | Не нужен | **есть в GitLab** |
| 3 | Pull request → Merge Request: диффы, inline-треды, resolve, suggestions, draft, метки, ревьюеры, исполнители | MR, треды и resolve, suggestions, draft, labels, reviewers | Не нужен | **есть в GitLab** |
| 4 | Ревью, approve, обязательные апрувы, запрет авто-мёржа агента | базовый approve в MR | Таблица `approvals(project, mr_iid, reviewer, sha)`, привязка к head SHA, `allowed_approvers`, MR бота требует человека — [`forge/policy/policy.py`](../../forge/policy/policy.py), [`policy.example.json`](../../forge/policy/policy.example.json), [`server.py`](../../forge/policy/server.py) (FORGE-5) | **нужен слой** |
| 5 | CODEOWNERS (обязательный апрув по зонам кода) | `CODEOWNERS` с апрувами — Premium | Зоны кода через `allowed_approvers` в [`forge/policy/policy.py`](../../forge/policy/policy.py) (FORGE-5) | **нужен слой** |
| 6 | Подписи коммитов и ревью (verified, required signed commits, кто ревьюил) | проверка подписей GPG/SSH/X.509 — CE; отказ неподписанным (`push rules`) — Premium | Кто/какая сессия/модель/коммит — [`forge/audit/audit.py`](../../forge/audit/audit.py); агентский допуск к мёржу — [`forge/policy/policy.py`](../../forge/policy/policy.py) (FORGE-5) | **нужен слой** |
| 7 | Merge queue / merge trains / auto-merge | merge when pipeline succeeds — CE; merge trains — Premium | FIFO-очередь на проект, один активный слот, повторная проверка допуска и head SHA, мёрж через `GitLabAdapter` — [`forge/policy/merge_queue.py`](../../forge/policy/merge_queue.py), HTTP `/queue` в [`server.py`](../../forge/policy/server.py) (FORGE-5) | **нужен слой** |
| 8 | Checks API / check runs / обязательные проверки | commit status API, статус пайплайна; Checks API нет | Журнал check runs (`queued`/`in_progress`/`completed` + `conclusion`), `required_checks`, допуск `merge_status` — [`forge/policy/policy.py`](../../forge/policy/policy.py), экран проверок — [`forge/ux/ux.py`](../../forge/ux/ux.py) (FORGE-5) | **нужен слой** |
| 9 | Push rules / rulesets (force-push, секреты, формат сообщения, подпись) | protected branches — CE; push rules — Premium | Запрет force-push/мёржа мимо политики — scope в [`forge/mcp/facade.py`](../../forge/mcp/facade.py) (FORGE-4), допуск — [`forge/policy/policy.py`](../../forge/policy/policy.py) (FORGE-5); полный аналог push rules не дублируем | **нужен слой** |

## Задачи и планирование

| # | Возможность GitHub | GitLab CE сразу | Наш слой / где | Статус |
|---|---|---|---|---|
| 10 | Issues: метки, milestone, доски, quick actions, шаблоны | issues, labels, milestones, issue boards, quick actions, description templates; несколько исполнителей — Premium | Не нужен (несколько исполнителей — **не берём**, задачи ведёт t-boards) | **есть в GitLab** |
| 11 | Связь задач с t-boards (канон задач команды) | — | Вебхук-шина — [`forge/gate/gate.py`](../../forge/gate/gate.py), [`forge/bus/bus.py`](../../forge/bus/bus.py) (FORGE-4); интеграция — `boards/apps/api/src/gitlab-integration` | **нужен слой** |
| 12 | Шаблоны PR/Issue | description templates в проекте | Не нужен (перенести `.github/PULL_REQUEST_TEMPLATE.md` в `.gitlab/merge_request_templates/`) | **есть в GitLab** |
| 13 | GitHub Projects (планирование) | — | Не берём: планирование в t-boards | **не берём** |
| 14 | GitHub Discussions | — | Не берём: обсуждения в t-boards и чатах | **не берём** |

## CI/CD, релизы, артефакты

| # | Возможность GitHub | GitLab CE сразу | Наш слой / где | Статус |
|---|---|---|---|---|
| 15 | GitHub Actions: 9 workflow (push/PR/schedule/dispatch, concurrency, permissions), 11 разных actions | CI/CD `.gitlab-ci.yml`, runners, artifacts, environments | Перенос готов в корневом `.gitlab-ci.yml` (19 джобов: checks, eval, forge, layer, boards, infra, ops-console, ручная приёмка Forge; [`forge/README.md`](../../forge/README.md) — раннер); не перенесены macOS/agent-bridge и публикация образов; совместимость Actions 1:1 и marketplace — не пишем (FORGE-7: [`taibe-forge-gh-shim.md`](taibe-forge-gh-shim.md)) | **есть в GitLab** |
| 16 | Secrets и переменные (`secrets.GITHUB_TOKEN`), environments | CI/CD variables (masked/protected), environments, project/group access tokens | Выдача агентских токенов — [`forge/identity/identity.py`](../../forge/identity/identity.py) + [`gitlab_adapter.py`](../../forge/identity/gitlab_adapter.py) (FORGE-4) | **есть в GitLab** |
| 17 | Cache, artifacts, ручной запуск, расписание, матрица джоб | cache, artifacts, `workflow_dispatch` → manual job, schedule, matrix | Не нужен | **есть в GitLab** |
| 18 | Релизы, container registry (ghcr-образы `ops-console-image`, `queue-rust-image`), Pages, snippets, wiki | releases, container registry, Pages, snippets, wiki | Не нужен | **есть в GitLab** |
| 19 | Раннеры (`ubuntu-latest`, `macos-latest`) | GitLab Runner (docker/shell); macOS-раннер — своя машина | Не нужен | **есть в GitLab** |
| 20 | Квоты и биллинг CI-минут Actions | — | Запросы/сутки, параллельные сессии, CI-минуты проекта — [`forge/quota/quota.py`](../../forge/quota/quota.py) (FORGE-4); наполнение из GitLab API — `ci-sync` в [`gitlab_adapter.py`](../../forge/identity/gitlab_adapter.py) | **нужен слой** |

## Идентичность, права, аудит

| # | Возможность GitHub | GitLab CE сразу | Наш слой / где | Статус |
|---|---|---|---|---|
| 21 | Fine-grained PAT и токены (scopes, срок, отзыв) | fine-grained PAT (19.2 GA), project/group access tokens со сроком; боты-пользователи | Сессионный ключ `frg_` (TTL 1..86400 с, scope ⊆ роли, ротация, отзыв), выдача/отзыв fine-grained PAT по ключу — [`forge/identity/identity.py`](../../forge/identity/identity.py), [`gitlab_adapter.py`](../../forge/identity/gitlab_adapter.py), таблица прав — [`gitlab_permissions.example.json`](../../forge/identity/gitlab_permissions.example.json) (FORGE-4) | **нужен слой** |
| 22 | GitHub Apps (бот-аккаунты, установка, минимальные права) | боты-пользователи, вебхуки, токены | Бот на роль, провижининг PAT и вебхуков — [`forge/identity/gitlab_adapter.py`](../../forge/identity/gitlab_adapter.py), доступ агента — [`forge/mcp/facade.py`](../../forge/mcp/facade.py) (FORGE-4); модель установки и Marketplace — не берём | **нужен слой** |
| 23 | Права ролей (роли по зонам, минимальные права агента) | роли участников проекта (Guest..Maintainer), защита веток | Реестр ролей-ботов [`roles.example.json`](../../forge/identity/roles.example.json), сужение scope ключа в [`identity.py`](../../forge/identity/identity.py), таблица «инструмент MCP → действие» [`tool_actions.example.json`](../../forge/mcp/tool_actions.example.json) (FORGE-4) | **нужен слой** |
| 24 | Audit Events (кто что сделал, экспорт, срок хранения) | нет в CE (Premium) | Журнал `bot/model/session/prompt_hash/ветка/коммит/задача`, запрос, экспорт, prune, зеркало `audit.jsonl` — [`forge/audit/audit.py`](../../forge/audit/audit.py) (FORGE-4) | **нужен слой** |

## События, API, автоматизация

| # | Возможность GitHub | GitLab CE сразу | Наш слой / где | Статус |
|---|---|---|---|---|
| 25 | Вебхуки: события, доставка, повтор | project/group webhooks (токен `X-Gitlab-Token`, UUID события) | Приём, нормализация (issue/MR/pipeline/comment/push), дедуп, подписчики с HMAC, ретраи, DLQ — [`forge/gate/gate.py`](../../forge/gate/gate.py), [`forge/bus/bus.py`](../../forge/bus/bus.py), [`subscribers.example.json`](../../forge/bus/subscribers.example.json) (FORGE-4) | **нужен слой** |
| 26 | REST и GraphQL API | REST v4 и GraphQL | Не нужен | **есть в GitLab** |
| 27 | Доступ агентов (MCP-сервер, scoped API) | штатный GitLab MCP-сервер | Фасад: ключ → scope из тела JSON-RPC → квота → аудит до вызова → прокси — [`forge/mcp/facade.py`](../../forge/mcp/facade.py) (FORGE-4) | **нужен слой** |
| 28 | Лимиты API, параллельные сессии, бюджеты моделей | rate limit GitLab | Квоты — [`forge/quota/quota.py`](../../forge/quota/quota.py), бюджеты моделей перед llm-gateway — [`forge/model/budget.py`](../../forge/model/budget.py) (FORGE-4) | **нужен слой** |
| 29 | Уведомления, упоминания, почта | SMTP, notifications, mentions | Не нужен; SMTP — тот же, что у ops-консоли, в [`forge/compose.yml`](../../forge/compose.yml) и [`forge/.env.example`](../../forge/.env.example) (FORGE-3) | **есть в GitLab** |
| 30 | Поиск по коду, issues, MR | базовый поиск по БД; advanced/Elasticsearch — Premium | Не нужен; advanced search — не берём | **есть в GitLab** |
| 31 | Организации и команды (orgs/teams) | groups и подгруппы | Не нужен | **есть в GitLab** |

## Миграция и совместимость

| # | Возможность GitHub | GitLab CE сразу | Наш слой / где | Статус |
|---|---|---|---|---|
| 32 | Миграция GitHub → GitLab: импорт, зеркало чтения, отключение | нативный GitHub-импортёр (`POST /api/v4/import/github`); непрерывная синхронизация — Premium | `plan/import/verify/mirror/decommission`, архив GitHub-зеркала и ворота отключения — [`forge/migration/migrate.py`](../../forge/migration/migrate.py) (FORGE-6, [`taibe-forge-p3.md`](taibe-forge-p3.md)) | **нужен слой** |
| 33 | gh CLI и совместимость скриптов | GitLab-native `glab`, REST/GraphQL, MCP-фасад | Отложено: оценка спроса и объёма — [`taibe-forge-gh-shim.md`](taibe-forge-gh-shim.md) (FORGE-7); триггер возврата — отключение GitHub-зеркала | **не берём** (v1) |
| 34 | Dependabot | аналога нет; dependency scanning — Ultimate | Не берём как GitHub-функцию: секреты и advisories уже в `infra/checks/run.py` (секреты, гигиена, синтаксис) и `.github/workflows/checks-ci.yml` (OSV-ratchet) — перенос по P3 | **не берём** |
| 35 | Code/secret scanning, SAST | Ultimate | Не берём: секреты — [`infra/checks/secrets_scan.py`](../../infra/checks/secrets_scan.py) | **не берём** |
| 36 | GitHub Codespaces | — | Не берём: песочницы Capy и локальные машины | **не берём** |
| 37 | GitHub Copilot | — | Не берём: llm-gateway и модели команды, бюджеты — [`forge/model/budget.py`](../../forge/model/budget.py) | **не берём** |
| 38 | SAML SSO/SCIM, Epics/roadmaps/iterations, multiple assignees, GitLab Duo, Marketplace | Premium/Ultimate или платно | Не берём: один закрытый инстанс, планирование в t-boards | **не берём** |

## Что не берём (v1)

- **GitHub Apps и Marketplace** — модель установки и магазин: боты-роли, вебхуки и MCP-фасад.
- **GitHub Checks API** как API-совместимость — только наш журнал check runs (строка 8).
- **GitHub Discussions** и **GitHub Projects** — обсуждения и планирование живут в t-boards и чатах.
- **GitHub Codespaces** — песочницы Capy и локальные машины.
- **GitHub Copilot** — llm-gateway и модели команды.
- **Dependabot, code/secret scanning, SAST** (Ultimate) — `infra/checks` (секреты, advisories).
- **SAML SSO/SCIM, Epics/roadmaps/iterations, multiple assignees, GitLab Duo** — платно/Premium; один
  закрытый инстанс, планирование в t-boards.
- **gh-шим и совместимость CLI с GitHub** — отложено до отключения зеркала (FORGE-7).
- **Совместимость GitHub Actions 1:1 и marketplace-actions** — 9 workflow переносим на `.gitlab-ci.yml`.
- **Форк GitLab CE, правки ядра, лицензия Premium/Ultimate** — вне v1 по решениям [`taibe-forge.md`](taibe-forge.md).

## Сводка

- **есть в GitLab (14):** 1, 2, 3, 10, 12, 15, 16, 17, 18, 19, 26, 29, 30, 31.
- **нужен слой (16):** 4, 5, 6, 7, 8, 9, 11, 20, 21, 22, 23, 24, 25, 27, 28, 32 — все срезы уже влиты:
  P0 стенд (FORGE-3, #994), P1 `identity`/`audit`/`bus`+`gate`/`quota`/`mcp`/`model`/`gitlab_adapter`
  (FORGE-4, #1000…#1023), `policy`/`merge_queue`/`ux` (FORGE-5, #1034), `migration` (FORGE-6, #1024).
- **не берём (8):** 13, 14, 33, 34, 35, 36, 37, 38.
- Ни одна Premium-функция не оправдывает покупку лицензии: нужные (аудит, обязательные апрувы, CODEOWNERS,
  merge trains, Checks, push rules) закрыты слоем, остальные не берём.
