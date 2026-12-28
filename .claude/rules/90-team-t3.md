# Команда Т3 — заглушка (полный текст — TEAM-0 §10)

Только для сессии, чьё первое сообщение — «…сборка Т3, ключ реестра <ключ>…»; остальным пропустить.
После сжатия контекста: `work_state_read <ключ>-t3` (команда tAIBE, `TAIBE_PRODUCT=taibe`: `<ключ>-taibe`), затем §10 в
`~/.claude/projects/-Users-agolubenko-Desktop-Development-HR-Helper-v2/handoff/2026-10-25/team/TEAM-0-COMMON.md`.

1. Вливает только Контроль: по одному, `--match-head-commit` (мёрж = деплой прода).
2. Владельцу пишет только Координатор.
3. Субагенты, workflow, `/model` и `/fast` — только по «да» владельца.
4. **Классы мёржа** (SE-38, «да» владельца 31.10; режим — `github.merge` продукта в `instances/<slug>.json`,
   маршрут — `eval/nerve/release_route.py`):
   - **без «Влить» владельца**: PR без файла из `owner_paths` — зелёный CI и кворум линз на голове, не черновик и не
     `do-not-merge`; Контроль вливает сам, по одному, `--match-head-commit <голова>`;
   - **только с «Влить» владельца**: PR с файлом из `owner_paths` — `.claude/`, `instances/`, миграции
     (`boards/apps/api/drizzle/`, `infra/ops-console/server/db/`), деплой (`boards/deploy/`), новый workflow в
     `.github/workflows/`, переименование или удаление из них; идёт m-пунктом владельцу. Нет `github.merge` или режим
     `owner_item` (HR) — все PR идут m-пунктом.
   Классы не ослабляют п. 1 и гейт до мёржа: merge-guard пускает к мёржу только Контроль.
