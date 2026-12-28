---
paths:
  - instances/**
  - eval/nerve/**
  - eval/prompts/taibe/**
---
# Классы мёржа (SE-38, «да» владельца 31.10)

Режим — `github.merge` продукта в `instances/<slug>.json`, маршрут — `eval/nerve/release_route.py`.
Правило п. 1 `90-team-t3.md` не меняется: вливает только Контроль, по одному, `--match-head-commit` (мёрж = деплой прода).

- **Без «Влить» владельца** — PR без файла из `owner_paths`, зелёный CI и кворум линз на голове, не черновик и не
  `do-not-merge`. Контроль вливает сам, по одному, `--match-head-commit <голова>`.
- **Только с «Влить» владельца** — PR с файлом из `owner_paths`: `.claude/`, `instances/`, миграции
  (`boards/apps/api/drizzle/`, `infra/ops-console/server/db/`), деплой (`boards/deploy/`), новый workflow в
  `.github/workflows/`, переименование или удаление из них. Идёт m-пунктом владельцу.
- Нет `github.merge` или режим `owner_item` (HR) — все PR идут m-пунктом.

Классы не ослабляют гейт до мёржа: merge-guard пускает к мёржу только Контроля.
