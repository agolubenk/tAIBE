# docs/ai/ — локальные модели и ИИ-консилиум

| Файл | Содержание |
|------|------------|
| [`LOCAL_OLLAMA_MODELS.md`](./LOCAL_OLLAMA_MODELS.md) | Модели Ollama на Mac, модели сервиса ai.hrhrm-v2.com (выключен 28.12.2026) и их роли, прогрев и проверка |
| [`TOON_PROMPT_FORMAT.md`](./TOON_PROMPT_FORMAT.md) | TOON-формат промптов и ответов MCP (дешевле JSON) |
| [`COUNCIL-DRIFT-DESIGN.md`](./COUNCIL-DRIFT-DESIGN.md) | ИИ-консилиум: разбор дрейфа рубрики 14.10 и механизмы M1–M11 |
| [`DRIFT-47.md`](./DRIFT-47.md) | ИИ-консилиум: 47 предложений дрейфа — каким механизмом закрыто каждое |
| [`service-host-2026-12-05.md`](./service-host-2026-12-05.md) | Хост сервиса ai.hrhrm-v2.com на 05.12: версии, серийный режим Ollama, `service.json`, песочница OPS-108, мост с Mac |
| [`own-ai-principles.md`](./own-ai-principles.md) | «Свой ИИ» по слоям: гейт на самоправки агентов, закрывает человек, `author` в ответах MCP, журнал «почему и сколько» |
| [`glm-helper.md`](./glm-helper.md) | GLM-помощник: Claude Code на GLM Coding Plan, роли, квоты и кредиты |
| [`local-leaves-eval-2026-12-03.md`](./local-leaves-eval-2026-12-03.md) | Оценка качества процесса листьев на локальных моделях (замер 03.12) |
| [`local-leaves-egress-measure-2026-12-28.md`](./local-leaves-egress-measure-2026-12-28.md) | Egress локальных листьев: оверхед 44 мс на пакет 100 КБ, 0 ложных срабатываний на типовых пакетах, 2,0 % на всём тексте репозитория (IDEA-69) |

Спека консилиума — [`../specs/ai-council.md`](../specs/ai-council.md), код — `infra/ai-council/`, шлюз моделей —
`infra/llm-gateway/`. Облачный контур GLM (Z.AI Coding) — ключи в `infra/llm-gateway/.env` и Keychain (`mcp-secret.sh`).
