# tAIBE Forge P2 — политика и UX (FORGE-5): правила апрувов, очередь слияния, экраны, бренд

> **Статус (2026-12-28):** v1 — собрано в этой сессии (FORGE-5). Родительская спека —
> [`taibe-forge.md`](taibe-forge.md); агентский слой — [`taibe-forge-p1.md`](taibe-forge-p1.md).
> В GitLab CE нет обязательных апрувов, merge trains и Checks API (только Premium/Ultimate или вовсе нет) —
> всё это закрывает наш слой поверх REST/GraphQL/вебхуков.

## Цель P2

Агент не вливает сам: MR агента без апрува человека не допускается к мёржу. Апрув — это человек и конкретный
head SHA (новый пуш гасит прежние апрувы). Проверки — свой журнал check runs. Мёржи проекта идут через свою
очередь слияния, которая перед каждым мёржем заново проверяет допуск. Владелец и команда видят дашборд
агентской активности и экраны ревью и проверок; у продукта есть имя, знак и дизайн-система.

## Решения P2

| Развилка | Решение | Почему |
|---|---|---|
| Апрувы | Таблица `approvals(project, mr_iid, reviewer, sha)`; апрув привязан к head SHA, новый пуш гасит его | в CE нет обязательных апрувов; привязка к SHA — защита от «апрув старого коммита» |
| Агент и мёрж | Автор-бот всегда требует ≥1 человеческого апрува (`allow_agent_merge` по умолчанию `false`) | агент не вливает сам — решение v1 (27.12) |
| Апрувер | Бот-апрувер отклоняется (403); автор не апрувит свой MR; опциональный `allowed_approvers` (CODEOWNERS-минимум) | апрув — действие человека |
| Проверки | Свой `checks`-журнал (check run: `queued`/`in_progress`/`completed` + `conclusion`) | Checks API в GitLab нет |
| Правила проверок | `required_checks` по имени; пусто при `require_checks: true` — «есть хотя бы одна проверка и нет упавших» | достаточно для CI-гейта без лишней конфигурации |
| Очередь слияния | Свой FIFO-слой на проект (`merge_queue`), один активный слот, перед мёржем повторная проверка допуска и совпадение head SHA; мёрж — адаптер GitLab API (`PUT .../merge`) | merge trains в CE нет; очередь не льёт устаревший MR |
| Настройка | JSON `policy.json` (образец `forge/policy/policy.example.json`): `defaults`, `agents`, `projects` с наложением полей | как `roles.json`/`quotas.json` в P1, без секретов |
| Хранилище | Общая sqlite контрольного пункта `FORGE_STATE_DIR/forge.db`; события — в `audit` (`source=policy`) | одна БД и один журнал слоя |
| UX | Отдельный read-only HTTP-сервер (`forge/ux`) из той же sqlite: дашборд, экран ревью, экран проверок | UI не пишет в БД и не требует фронтенд-сборки |
| Дизайн и бренд | Имя **tAIBE Forge** (коротко **Forge**), знак `forge-mark.svg`, акцент `#c2410c`, токены в `forge/ux/static/tokens.css` | один файл без сборки, тёмный знак на светлой теме |

## Контракт политики (`forge/policy/policy.py`)

- **Файл правил**: `defaults` (обязательные поля — из `BASE_RULE`: `required_approvals` 0..100,
  `require_human`, `require_checks`, `required_checks`, `allowed_approvers`, `allow_agent_merge`), `agents`
  (имена бот-аккаунтов), `projects` (`group/project` → те же поля; наложение на `defaults`). Неизвестные
  поля, дубликаты, булевы числа, плохие имена проектов — ошибка загрузки.
- **MR-состояние**: `ingest_event` принимает вебхук GitLab или нормализованное событие шины
  (`kind=merge_request`) и пишет `mr_state` (автор, `agent_author`, `target_branch`, `head_sha`, `state`
  `opened|merged|closed`). PUSH-события не нужны: апрувы привязаны к SHA.
- **Апрув**: `record_approval(project, mr_iid, reviewer, sha?)`; по умолчанию SHA = текущий head;
  повтор идемпотентен; бот-апрувер, автор и не входящий в `allowed_approvers` — 403; неизвестный MR — 404.
  `revoke_approval` снимает апрувы ревьюера по MR.
- **Проверка** (check run): `create_check(project, ref, name, status, conclusion, summary, details_url,
  mr_iid?)`, `update_check(id, ...)`, `get_check`, `list_checks(project?, ref?, mr_iid?)`.
  `status` ∈ `queued`, `in_progress`, `completed`; `conclusion` ∈ `success`, `failure`, `neutral`,
  `cancelled`, `skipped`, `timed_out`, `action_required`; завершённая проверка обязана иметь `conclusion`,
  незавершённая — нет. Для имени берётся последний прогон.
- **Допуск** `merge_status(project, mr_iid)` (без HTTP): `eligible`, `reasons` (человекочитаемые причины:
  `0/1 approvals required`, `required check missing: unit`, `required check failed: unit (failure)`,
  `merge request is closed` и т.п.), сводка апрувов, проверок и позиции в очереди. Причина отказа по
  умолчанию для MR бота — ≥1 апрув человека, даже если `required_approvals: 0` (пока не включён
  `allow_agent_merge`).
- **Аудит**: `mr.updated`, `approval.recorded`, `approval.revoked`, `check.created`, `check.updated`,
  `check.completed`, `merge.enqueued`, `merge.merged`, `merge.failed`, `merge.cancelled` (поля из P1 S3).

## Контракт очереди слияния (`forge/policy/merge_queue.py`)

- **Постановка** `enqueue(project, mr_iid, actor?)`: только при `eligible`; иначе 409 со списком причин;
  повторный вызов для активного MR возвращает ту же запись (идемпотентно); MR не отслеживается — 404.
- **Порядок**: FIFO по `id` в рамках проекта; в `entries()`/`get()` активные записи имеют `position`
  (1 — первый в очереди); `cancel` — только для `queued`, остальные 409.
- **Обработка** `process_next(project, adapter)` / `process_all(..., limit)`: берёт первый `queued`,
  помечает `testing` (`attempts+1`), заново проверяет допуск и совпадение head SHA; расхождение SHA или
  недопуск → `failed` с `last_error` без вызова адаптера; успех адаптера → `merged`, MR-состояние
  `merged`; ошибка адаптера/`MergeError` → `failed` и остановка серии (`process_all`).
- **Адаптер** `GitLabAdapter(base_url, token)`: `PUT /api/v4/projects/<urlencoded>/merge_requests/<iid>/merge`
  с телом `{"sha": head, "should_remove_source_branch": false}`, заголовок `PRIVATE-TOKEN` из окружения
  (`FORGE_GITLAB_TOKEN`), без редиректов; не-2xx/битый ответ/`state != merged` — `MergeError`.
- **CLI**: `queue list [--project] [--active]`, `queue enqueue --project --mr`, `queue cancel --project --id`,
  `queue process --project [--gitlab-url] [--limit]` (токен — `FORGE_GITLAB_TOKEN`).

## Контракт HTTP-сервера (`forge/policy/server.py`)

- **Порт** `FORGE_POLICY_PORT` (8092), бинд `127.0.0.1`. Чтение открыто: `GET /merge-status?project=&mr=`,
  `GET /checks?project=&ref=&mr=`, `GET /queue?project=`, `GET /health` (`{ok, mrs, checks, queue_active,
  mutations}`).
- **Мутации** требуют `Authorization: Bearer $FORGE_POLICY_ADMIN_TOKEN` (`hmac.compare_digest`); без
  переменной сервер только читает (401). Тело JSON ≤64 КБ (413 + `Connection: close`), битый JSON — 400;
  `POST /events` (вебхук или доставка шины), `POST /approvals`, `POST /approvals/revoke`, `POST /checks`
  (201), `PATCH /checks/{id}`, `POST /queue` (201), `POST /queue/process` (нужен адаптер: `FORGE_GITLAB_URL`
  + `FORGE_GITLAB_TOKEN`, иначе 503), `POST /queue/{id}/cancel`. Прочие методы — 405 JSON; ошибки sqlite
  busy — 503 JSON.

## Контракт UX (`forge/ux/ux.py`)

- **Порт** `FORGE_UX_PORT` (8093), бинд `127.0.0.1`, только чтение общей sqlite и правил политики.
- `GET /` — дашборд агентской активности: события аудита всего/за 24 ч, активные ключи, MR в очереди,
  проверки, требующие внимания, боты-роли, топ ботов/действий и последние 20 событий.
- `GET /review?project=&mr=` — экран ревью: состояние MR, автор (метка «бот»), head SHA, баннер допуска с
  причинами, апрувы (собрано/нужно, кто), позиция в очереди, таблица проверок; 400 на плохие параметры,
  404 — MR не отслеживается.
- `GET /checks[?project=&ref=&mr=]` — экран проверок (последний прогон каждого имени, ссылка на ревью).
- `GET /static/tokens.css`, `/static/forge-mark.svg`, `GET /health` (`{ok, brand}`). HTML экранирует все
  данные (`html.escape`), отдаёт `X-Content-Type-Options: nosniff` и CSP `default-src 'self'`.
- **Дизайн-система** — `forge/ux/static/tokens.css`: CSS-переменные (цвета, отступы, радиусы, тени,
  шрифты), компоненты (topbar, карточки, бейджи, таблицы, баннеры, адаптив под мобильный).

## Вне объёма P2

- Правки ядра GitLab, лицензия Premium, gh-шим, импорт с GitHub (P3 / FORGE-6).
- Реальный GitLab в тестах: адаптер проверяется фейковым HTTP-сервером; секреты — только в окружении.
- Авторизация экранов UX (loopback/один закрытый инстанс), многотемность, JS-фронтенд.

## Проверка

```bash
python3 -m unittest discover -s forge/policy -p 'test_*.py'
python3 -m unittest discover -s forge/ux -p 'test_*.py'
```
