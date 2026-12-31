# Локальные модели Ollama

> **Статус (2026-12-31):** на Mac — `qwen3-embedding:0.6b` (эмбеддинги всей работы: консилиум `embed_url` —
> `infra/ai-council/config.toml`, Continue, `llm-gateway` `GW_CONTINUE_EMBED`, блокнот t-boards
> `boards/apps/api/src/notebook/notebook-config.ts`, прогрев `npm run ollama:warmup` —
> `infra/scripts/dev-ai/ollama-warmup.sh`) и `claude-mem-qwythos9b:latest` (локальный fallback claude-mem и модель по
> умолчанию `infra/agent-loop`, `AGENT_LOOP_MODEL` — `infra/agent-loop/README.md`). Остальные локальные модели удалены
> 12.12 (решение владельца 16.12, `#640`; `nomic-embed-text` и `huihui_ai/Qwen4-abliterated` — 16.12, диск 42 → 76 ГБ
> свободно). Чат-модели консилиума, ревью и листьев — сервис `ai.hrhrm-v2.com` (таблица и решение ниже).
> Прежние статусы (23.10, 28.10, 29.10, 01.11, 12.12) и разделы host-проекта удалены 31.12 (SE-260) — история в git.

## Модели сервиса ai.hrhrm-v2.com и роли — сверено 16.12 (после решения владельца)

Источник: `GET /ollama/api/tags` сервиса (`infra/local-leaves/owui.py`), роли — `infra/ai-council/config.toml`
(`[models.roles.*]`), линзы ревью — `infra/ai-council/owui_client.py` (`LENS_MODELS`). Сервис держит одну тяжёлую
модель за раз (GPU ~14 ГБ, `num_ctx` 16384).

| Модель (тег сервиса) | ГБ | Семейство · параметры | Роли сейчас |
|---|---|---|---|
| `qwen3.5:9b-q4_K_M` | 6,6 | qwen35 · 9B | fast: proposer.code; ревью по умолчанию (`review_catalog.py`) |
| `glm4:latest` | 5,5 | chatglm · 9,4B | fast: proposer.arch, extractor; deep: skeptic; hybrid: proposer.arch; судья ревью |
| `gpt-oss:20b` | 13,8 | gpt-oss · 20,9B MoE (MXFP4) | deep: proposer.arch; линза «корректность и отказы» |
| `devstral:24b` | 14,3 | mistral · 23,6B | fast и deep: arbiter; линза «ресурсы» |
| `hf.co/peculiar-ragdoll/Tiel-Coder-35B-A3B-GGUF:UD-IQ3_S` | 14,6 | qwen35moe · 34,7B MoE | deep и hybrid: proposer.code |
| `hf.co/mradermacher/Kimi-VL-A3B-Thinking-2506-GGUF:Q4_K_M` | 11,2 | deepseek2 · 16B MoE | deep: extractor; линза «продукт и простота» |
| `hf.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:UD-IQ3_S` | 12,9 | qwen35 · 27,3B | линза «безопасность и контракт» |
| `lfm3-audio:latest` | 1,7 | lfm3 · 1,7B | не для текста |
| `nomic-embed-text:latest` | 0,3 | nomic-bert | не используется: эмбеддинги — `qwen3-embedding:0.6b` на Mac |

## Решение владельца 16.12 — применено

Консилиум остаётся для ревью и проработки простых задач; помощник для задач-листьев — позже. Правило: у каждой
линзы и роли одного прохода — своё семейство (две роли на одной модели — не два мнения, `config.toml`).

| Где | Было | Стало | Основание |
|---|---|---|---|
| Линза «корректность и отказы» | `devstral:24b` | `gpt-oss:20b` (think low) | замер 03.12: devstral 0 из 6 ошибок, gpt-oss 5 из 6 ([local-leaves-eval-2026-12-03.md](local-leaves-eval-2026-12-03.md), опыт 4) |
| Линза «безопасность и контракт» | `gpt-oss:20b` | Huihui-Qwen3.8-27B | сильнейшая плотная модель сервиса; проба 16.12 — верный JSON за 27 с |
| Линза «ресурсы» | `glm4:latest` | `devstral:24b` | код-модель; на верном коде не блокирует (5 из 5, опыт 4) |
| Линза «продукт и простота» | `qwen3.5:9b-q4_K_M` | **цикл согласования** Huihui → Kimi → devstral (`infra/ai-council/lens_cycle.py`) | владелец 16.12: Kimi одна ответила в 1 части из 7 (замер 16.12, PR #640). Модели по очереди голосуют по журналу находок, вето — у каждой, каждый ход получает исходную задачу целиком и прежние неудачи; контекст хода постоянный (~11 тыс. токенов), не растёт с числом кругов. Согласие — только с цитатой строки диффа файла находки; вето с уликой снимает находку, если у неё меньше 2 сторонников с цитатой, иначе — «спорная» и следующее звено. Части тестов линза не смотрит. Живой прогон на #641: 2 круга, ~500 с на часть, Kimi срезана на 3 из 4 ходов |
| fast: arbiter | `qwen3.5:9b` (= proposer.code — судил своё) | `devstral:24b` | владелец; правило «fast — только S-модели» теперь только для локального Ollama (`config.py`) |
| deep: extractor | Kimi-VL-A3B | без изменений | владелец |
| hybrid и cloud: embed | `nomic-embed-text` | `qwen3-embedding:0.6b` | индекс корпуса построен qwen3-embedding |
| Эмбеддинги блокнота t-boards | `nomic-embed-text` | `qwen3-embedding:0.6b` | владелец 16.12; сервер переэмбеддит корпус сам, миграции нет (векторы — `bytea` любой ширины); переключено 25.12 (TB-325) |

Семейства линз: gpt-oss · qwen35 · mistral · deepseek2. Deep без изменений: proposer.code — Tiel-Coder-35B-A3B,
proposer.arch — `gpt-oss:20b`, skeptic — `glm4`, arbiter — `devstral:24b`, extractor — Kimi-VL.

Состав проверки по исполнителю (Claude — 3 линзы GLM с девиантом; GLM — воронка 3 → 2 → 1; с 18.12 — +Inkling-2-Mini
с сервиса ai.hrhrm-v2.com, тег находит `owui_client.py find inkling`) — `.claude/memory/chunks/process/adversarial-review.md`,
линзы — `infra/ai-council/lenses/`.

## Управление шлюзом HR Gateway (:8789)

Код — `infra/llm-gateway/` (перенос `e5289f88c`, 01.11), npm-скрипты — в корневом `package.json` (`npm run
llm-gateway:restart|status|sync`, строки 29–34; сверка 31.12). Данные (`.env` с ключами OpenRouter, `.state`) — всегда
в основном дереве, `infra/llm-gateway/`; при запуске из worktree лаунчер резолвит их туда сам
(`infra/llm-gateway/bin/llm-gateway.sh:3,8`).

## Проверка

```bash
curl -s http://127.0.0.1:11434/api/tags | head
```

## Правило для ИИ-агента/консилиума (2026-09-21)

Любой вызов локальной Ollama-модели — строго последовательно, никогда параллельно/батчем, даже если шаги независимы
и в другом контексте их можно было бы распараллелить (см. `.claude/rules/13-agents-mcp.md` §Workflow Engine — там это
касается backend-агентов, здесь — консилиума/dev-tooling). Несколько одновременных инференсов кладут 24-ГБ ноутбук; в
слое их сериализует машинный замок локального инференса — `infra/scripts/dev-ai/ollama-locked.py` (OPS-33). Облачные
провайдеры (GLM/Anthropic и т.п.) и MCP-инструменты (serena, консилиум) этим ограничением не связаны.
