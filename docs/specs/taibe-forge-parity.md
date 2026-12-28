# tAIBE Forge — матрица паритета GitHub → GitLab CE

> **Статус (2026-12-28):** ✅ матрица v1 (FORGE-2). Решения и границы — [`taibe-forge.md`](taibe-forge.md)
> (v1, 27.12); факты — сводка реестров 26.12 (полный реестр разрывов — архив очереди `taibe-c-gl4a-gaps-2612`).
> 15 функций, которые реально нужны продукту и агентам: что GitLab CE даёт сразу, что пишем своим слоем,
> что не берём.

## Как читать

- **CE** — есть в GitLab CE (MIT) из коробки, без лицензии и правок ядра.
- **CE + слой** — база в CE, разрыв закрывает наш слой (`forge/*`) или перенос сценария.
- **Слой** — в CE нет или только в Premium/Ultimate: пишем у себя.
- **Не берём** — вне v1 (список ниже).

## Матрица (15 функций)

| # | Функция GitHub | Кому и зачем | GitLab CE сразу | Наш слой / решение | Итог |
|---|---|---|---|---|---|
| 1 | Репозитории, ветки, теги, защита веток | Все роли и агенты: код, MR, релизы | Да: git по HTTP/SSH, protected branches (запрет force-push и удаления), deploy keys, protected tags | Не нужен | **CE** |
| 2 | Pull request → Merge Request: диффы, inline-треды, ревью, базовый approve | Владелец и агенты-ревьюеры; шаг «MR → ревью → мёрж» | Да: MR, треды и resolve, suggestions, базовый approve; обязательные апрувы — строка 9 | Связь с политикой апрувов (строка 9) | **CE** |
| 3 | Issues: задачи, метки, milestone, доски, шаблоны | Агенты и диспетчер; продукт | Да: issues, labels, milestones, issue boards, quick actions; несколько исполнителей — Premium | Связь с t-boards (канон задач команды) через API/вебхуки | **CE + t-boards** |
| 4 | CI/CD: пайплайны, раннеры, артефакты, окружения | Все MR; гейты; выкладки | Да: `.gitlab-ci.yml`, runners, artifacts, environments, protected variables | Учёт CI-минут и лимит проекта — `forge/quota` (S5, влит); наполнение из API — адаптер S7 | **CE + слой квот** |
| 5 | Releases, container registry, Pages, snippets | Выкладки, образы, документация | Да, в CE | Не нужен | **CE** |
| 6 | Вебхуки и API: события, REST/GraphQL | Наш слой, диспетчер, MCP-фасад | Да: project/group webhooks, REST, GraphQL | Приём `forge/gate`, нормализация, дедуп, ретраи, DLQ — `forge/bus` (S2, влит) | **CE + слой шины** |
| 7 | Идентичность ботов и права (GitHub Apps / scoped tokens) | Агенты по ролям и сессиям; минимальные права | Частично: боты-пользователи, project/group access tokens, fine-grained PAT со сроком (19.2 GA) | Свой бот на роль, сессионный ключ `frg_` (TTL, ротация, отзыв, scope), выдача/отзыв PAT — `forge/identity` (S1, влит) + адаптер S7 | **Слой** |
| 8 | Аудит действий (Audit Events) | Владелец, разбор инцидентов, отчёт по агентам | Нет в CE (Premium) | Журнал `bot/model/session/хэш промпта/ветка/коммит/задача`, запрос, экспорт, retention, `audit.jsonl` — `forge/audit` (S3, влит) | **Слой** |
| 9 | Обязательные апрувы и CODEOWNERS | Владелец; запрет авто-мёржа агента; зоны кода | Базовый approve в MR — да; обязательные апрувы и CODEOWNERS-апрувы — Premium | Правила: агент не вливает по умолчанию, список апруверов/зон, проверка перед мёржем по вебхуку/фасаду — P2 (FORGE-5) | **Слой** |
| 10 | Merge queue / merge trains | Параллельные MR агентов без гонки base-ветки | Нет в CE (Premium) | Сериализатор: по одному мёржу на актуальном base после зелёного пайплайна, повтор при сдвиге, мёрж через API protected branch — P2 (FORGE-5) | **Слой** |
| 11 | Checks / отчёты проверок (GitHub Checks API) | Агенты и владелец: единый статус MR | Частично: commit status API, pipeline status; Checks API нет | Агрегатор проверок (CI + policy + quota + audit-lite) и экран ревью/проверок — P2 (FORGE-5) | **Слой** |
| 12 | Поиск по коду, issues, MR (advanced search) | Агент ищет контекст, владелец — историю | Базовый поиск по БД (issues/MR/код) в CE; advanced/Elasticsearch — Premium | Тонкий фасад поверх GitLab Search API: сохранённые запросы, склейка с t-boards/аудитом; отдельный кластер — только по замеру нужды — P2 | **Слой (минимальный)** |
| 13 | Push rules / rulesets (запрет force-push, секреты, подпись) | Владелец; чистота истории | Protected branches — да (запрет force-push/удаления); push rules и rulesets — Premium/нет | Агентская политика в фасаде (scope, запрет force-push и мёржа мимо политики); полный аналог push rules не дублируем — P1 фасад + P2 | **CE + слой** |
| 14 | Уведомления, почта, упоминания | Владелец, сессии, ревьюеры | Да: SMTP, notifications, mentions | Не нужен (SMTP — тот же, что у ops-консоли) | **CE** |
| 15 | GitHub Actions (workflows и marketplace) → CI/CD | Гейты и сборки проекта | Да: GitLab CI/CD, но другой синтаксис и нет marketplace-экшенов | Сценарии переносим на `.gitlab-ci.yml` по мере миграции (P3, FORGE-6); совместимость 1:1 не пишем | **CE (переписать)** |

## Что не берём (v1)

- **GitHub Apps и Marketplace** — модель установки и магазин: интеграции через вебхуки и MCP-фасад.
- **GitHub Checks API** как API-совместимость — только наш агрегатор Checks (строка 11).
- **GitHub Discussions** — обсуждения живут в t-boards и чатах.
- **GitHub Projects** — планирование в t-boards.
- **GitHub Codespaces** — песочницы Capy и локальные машины.
- **GitHub Copilot** — llm-gateway и модели команды.
- **Dependabot, code/secret scanning, SAST** (Ultimate) — отдельным решением; в репо уже есть `infra/checks`
  (секреты, advisories).
- **SAML SSO/SCIM, Epics/roadmaps/iterations, multiple assignees, GitLab Duo** — платно/Premium; один закрытый
  инстанс, планирование в t-boards.
- **gh-шим и совместимость CLI с GitHub** — отдельное решение FORGE-7.
- **Форк GitLab CE, правки ядра, лицензия Premium/Ultimate** — вне v1 по решениям [`taibe-forge.md`](taibe-forge.md).

## Сводка

- **Чисто CE (5):** 1, 2, 3, 5, 14. **CE + слой (4):** 4 (квоты), 6 (шина), 13 (агентская политика), 15 (перенос CI).
- **Свой слой (6):** 7 идентичность и токены, 8 аудит, 9 апрувы, 10 очередь слияния, 11 Checks, 12 поиск.
- В P1 уже влиты `forge/identity`, `forge/audit`, `forge/bus`, `forge/quota`, `forge/mcp`, `forge/model`;
  разрывы строк 9–12 закрывает P2 (FORGE-5), перенос сценариев CI — P3 (FORGE-6).
- Ни одна Premium-функция не оправдывает покупку лицензии: нужные закрываются слоем, остальные не берём.
