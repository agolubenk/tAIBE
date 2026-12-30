# tAIBE Forge — оценка gh-шима (FORGE-7)

> **Статус (2026-12-30):** 🔶 вариант A: чтение и запись готовы — `forge/gh_shim/gh_shim.py` и тесты:
> `pr view/list/checks/diff/comment/edit/create/close/merge`, `issue list/view/comment`, `run list/view`,
> `repo view`, `api` (GET comments/pulls), `auth status`, простой `--jq`; `pr merge` сверяет head SHA и (при
> `FORGE_POLICY_URL`) требует допуск политики апрувов; `run rerun` и пишущий `api` — не поддерживаются. Спека Forge — [`taibe-forge.md`](taibe-forge.md), план P1 —
> [`taibe-forge-p1.md`](taibe-forge-p1.md); матрица паритета GitHub → GitLab CE — FORGE-2 (PR #1020).

## Вопрос

Идея FORGE-7 смешивает две разные совместимости, и цена у них разная на порядки:

1. **gh CLI** — чтобы привычные команды `gh pr …`, `gh issue …`, `gh run …`, `gh api …` работали против Forge.
2. **GitHub Actions** — чтобы `.github/workflows/*.yml` запускались на Forge без переписывания.

Ниже они оцениваются раздельно.

## Спрос (замер 28.12.2026 по репозиторию)

| Что | Замер | Как считали |
|---|---|---|
| Файлы с вызовами `gh <подкоманда>` | 97: 61 не-md (`eval/` — 38, `infra/` — 22, `boards/` — 1) и 36 `.md` (процесс, скиллы, правила) | `rg -l '\bgh (pr\|issue\|run\|api\|release\|auth\|repo) '` |
| Частота подкоманд | `gh pr merge` — 399, `gh pr view` — 143, `gh pr list` — 67, `gh pr checks` — 49, `gh run list` — 29, `gh pr edit` — 18, `gh pr diff` — 14, `gh pr comment` — 12, `gh api` — 9, `gh repo view` — 6, `gh pr create` — 5, `gh run view` / `gh issue list` / `gh auth` — по 3 | `rg -o` по тем же файлам |
| Живые потребители | Нерв (`eval/nerve/gh_source.py`: `gh pr list/view/checks --json`), очередь и мёрж (`infra/queue-rust/src/github.rs`, `infra/ops-console/server/queue/github.ts`), хуки (`.claude/hooks/pre-tool-use-merge-guard.py`), консилиум (`infra/ai-council/pr_repo.py`), конвейер Capy (промпт сам зовёт `gh pr list`) | файлы |
| CI | 8 workflow в `.github/workflows/` (868 строк), 43 `uses:` на 10 действий (`actions/checkout`, `actions/setup-node`, `actions/setup-python`, `pnpm/action-setup`, `dtolnay/rust-toolchain`, `docker/*`, `Swatinem/rust-cache`); сам `gh` внутри workflow не зовут | `wc -l`, `rg 'uses:'` |

**Вывод по спросу.** Пока код на GitHub, `gh` работает и шим не нужен. После переезда на Forge (P3, FORGE-6), если
выключить GitHub-зеркало, без шима встанут Нерв, очередь и мёрж, хуки, консилиум и конвейер: они зовут `gh` из shell
и парсят его `--json`. Спрос на Actions — 8 конкретных workflow, и их дешевле переписать, чем эмулировать.

## Что уже есть и не требует шима

- GitLab-native REST/GraphQL и официальный `glab` (`mr`, `issue`, `ci`, `api`) — базовый CLI есть из коробки.
- [`forge/mcp/facade.py`](../../forge/mcp/facade.py) — MCP-фасад с ключом `frg_`, scope, квотой и аудитом (P1, S4 влит);
  агенты Capy ходят через него.
- `forge/identity` и адаптер S7 (`feature/forge-p1-gitlab-adapter`) — боты и fine-grained PAT.
- GitLab CI/CD — прямой аналог Actions (`.gitlab-ci.yml`, runners, artifacts, environments).
- У GitLab есть [гид по переносу GitHub Actions](https://docs.gitlab.com/ci/migration/github_actions/) и
  [конвертер-промпт](https://about.gitlab.com/github-actions-to-gitlab-ci/) — перенос без своего совместимого слоя.

## Варианты

| Вариант | Что делаем | Цена | Эффект |
|---|---|---|---|
| A — тонкий shim `gh` | Свой бинарник `gh` на PATH транслирует argv в GitLab REST; настоящий `gh` не переиспользуем | ~2–3 недели на замеренную поверхность (см. ниже) | Все скрипты, хуки и харнессы, зовущие `gh`, работают против Forge без правок |
| B — эмулятор GitHub API перед Forge | REST + GraphQL-схема под настоящий `gh` (`GH_HOST`) | месяцы (GraphQL-схема для PR/issue/checks, маршруты REST, поведение auth) и вечная погоня за версиями `gh` | Тот же эффект, что A, в разы дороже — **не рекомендуется** |
| C — переносить потребителей | Нерв, очередь, хуки и консилиум переводятся на MCP-фасад и `glab`; Actions переписываются на `.gitlab-ci.yml` | по 1–2 дня на потребителя, 1–2 дня на все 8 workflow | Нет совместимого слоя вообще; остаются только чужие инструменты, которые сами зовут `gh` |

### Почему настоящий `gh` не ходит на GitLab

`gh` работает только с github.com и GitHub Enterprise Server (`GH_HOST`), а эндпоинты и формы ответов у GitLab
другие. Поэтому «шим» — это отдельный бинарник с тем же именем и тем же контрактом вывода (`--json`, `-q`/`--jq`,
коды возврата), а не прокси перед штатным `gh`.

### Срезы варианта A (по замеренной поверхности)

| Срез | Команды | Объём | Что сложного |
|---|---|---|---|
| Чтение | `gh pr view/list/checks/diff --json`, `gh issue list/view`, `gh run list/view` | 3–5 дней | точное совпадение JSON-полей, которые парсят Нерв/очередь/хуки (`number`, `headRefOid`, `baseRefName`, `labels`, `statusCheckRollup`…); `-q`/`--jq`; коды выхода |
| Запись | `gh pr comment/edit/create`, `gh issue comment`, `gh pr merge` | 3–5 дней | `--match-head-commit` (в GitLab API это параметр `sha` у `PUT /merge_requests/:iid/merge`), `--squash`, `--subject`; мёрж обязан идти через политику апрувов P2 |
| `gh api` | GET/POST нужных маршрутов | 1–2 дня | переписывание путей `repos/{o}/{r}/pulls` → `projects/:id/merge_requests`; произвольный passthrough опасен |
| Аутентификация | `GH_TOKEN` / `FORGE_TOKEN` → PAT воркера | 0,5–1 день | токен из окружения сессии, не из конфига |
| Тесты и совместимость | unittest на форму JSON, регресс по подкомандам | 2–3 дня | дрейф `gh` между версиями (`2.108.0` на 28.12) |
| **Итого** | | **~2–3 недели** | один исполнитель, без миграций и правок ядра; первый срез — только чтение (~1 неделя) |

### Вариант B (Actions) — не делаем

Гарантировать запуск `uses:`-экшенов (маркетплейс, JS-раннеры, контексты `github.*`, expressions, матрицы, кэши) —
значит написать свой раннер и совместимость с экосистемой; месяцы работы и постоянный дрейф. У нас 8 workflow и 10
действий — переписать на `.gitlab-ci.yml` в P3 (FORGE-6) дешевле.

## Первый срез (30.12, до стенда)

`forge/gh_shim/gh_shim.py` (stdlib, тесты — `forge/gh_shim/test_gh_shim.py` против фейкового GitLab) — вариант A,
только чтение: `pr view/list/checks/diff`, `issue list/view`, `run list/view`, `repo view`, `api` (GET
`repos/{o}/{r}/issues/{n}/comments` и `repos/{o}/{r}/pulls`), `auth status`. Отдаёт поля GitHub, которые читают
живые потребители (`headRefOid`, `headRefName`, `baseRefName`, `labels`, `statusCheckRollup`, `mergeable`,
`mergeStateStatus`, `files`, `state`/`mergedAt`/`closedAt`, `changedFiles`), понимает `--json`, `-q/--jq` простыми
путями и `-R/--repo`. Запись: `pr comment/edit/create/close`, `issue comment`, `pr merge` (сверка `--match-head-commit` с head SHA,
проверка допуска `/merge-status` у политики апрувов при заданном `FORGE_POLICY_URL`); `run rerun` и пишущий
`api` — не поддерживаются (код 2). Как ставить и переменные — [`forge/README.md`](../../forge/README.md).

## Вердикт и рекомендация

**Вернуться позже: сейчас не делать.** Спрос на gh CLI реальный и измеренный (61 файл кода и живые потребители зовут
`gh`), но до переезда P3 шим не нужен — код на GitHub, `gh` работает.

Триггеры возврата:

- начался P3 (FORGE-6) и решено выключить GitHub-зеркало — тогда делаем вариант A первым срезом только на чтение
  (`pr view/list/checks/diff`, `issue`, `run`), ~1 неделя; запись — вторым срезом;
- если к тому моменту Нерв, очередь, хуки и консилиум переведены на MCP-фасад и `glab` (вариант C) — A не нужен
  вовсе, а 8 workflow всё равно переписываются на `.gitlab-ci.yml`;
- совместимость GitHub Actions отвергается отдельно: переписываем workflow, не эмулируем.

## Риски и открытые вопросы

- **Контракт вывода `gh`** (`--json`, `--jq`, exit codes) — то, что парсят Нерв, очередь и хуки; расхождение в поле
  даёт тихий сбой. Шим обязан повторять формы, а не только ответы GitLab.
- **Политика «агент не вливает» (P2)** — `gh pr merge` через шим не должен обходить проверки апрувов и очередь
  слияния: мёрж идёт тем же слоем политики, что и MCP-фасад.
- **Открытый вопрос владельцу:** при переезде P3 GitHub остаётся зеркалом чтения насовсем или гасится? От ответа
  зависит, нужен ли шим вообще или достаточно варианта C.
- **Открытый вопрос владельцу:** допустимо ли переписать скрипты/хуки/Нерв на MCP-фасад и `glab` (вариант C), или
  команда хочет сохранить существующие вызовы `gh` без правок (тогда A)?
