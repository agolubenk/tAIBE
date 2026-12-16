# glm-proxy — рерайт-прокси GLM-сессий (`:8792`)

Z.AI отвергает блоки `{"type":"tool_reference", …}` (перечень отложенных MCP-инструментов ToolSearch)
в истории сообщений: Anthropic API их принимает, Z.AI отвечает `400 [1210]` детерминированно
(доказано реплеем 13.12: то же тело напрямую — 5/5 → 400, через прокси — 3/3 → 200; карточка SE-233).
Claude Code кладёт эти блоки в историю после каждого tool-результата и возвращает после компакта,
поэтому без рерайта GLM-сессии ловят волны 400.

## Что делает

- Слушает `127.0.0.1:8792` (env `GLM_PROXY_PORT`), форвардит `GLM_PROXY_UPSTREAM`
  (по умолчанию `https://api.z.ai/api/anthropic`), путь — дословно.
- POST с JSON: если в теле есть `tool_reference`, каждый блок рекурсивно (по всем массивам `content`)
  заменяется на `{"type":"text","text":"tool_reference: <имя>"}`. Без вхождения — тело уходит как есть
  (без парсинга). Заголовки авторизации проходят нетронутыми; прокси ключей не хранит.
- Ответ (включая SSE) стримится с flush; `accept-encoding` снимается — байты ответа идут как есть.
- `GET /healthz` — живость. Лог — по строке на запрос (метод, путь, статус, мс, rewrite=N), без тел.
- Таймауты запроса отключены: ходы GLM бывают длинными (`API_TIMEOUT_MS=50 мин`).

## Кто направляет

- tmux-воркеры: «GLM Code ВКЛ.command» (генератор `eval/tools/dev_power.py`) поднимает прокси
  идемпотентно и экспортирует `GLM_CODE_BASE_URL=http://127.0.0.1:8792` — его подхватывает
  `~/.local/bin/glm-code` и `eval/tools/glm_tmux.sh`. Прокси не встал → ВКЛ честно предупреждает
  и пускает воркеров напрямую.
- helper-сессии: `.claude/scripts/glm_helper.py` (`base_url()`) — override `GLM_CODE_BASE_URL`,
  затем живой healthz-проб, затем Z.AI напрямую с предупреждением в stderr.
- Основной Claude Code и его headroom-прокси (`:8787`) не затронуты.

## Слот под сжатие

Headroom-прокси владельца сегодня не примет GLM-трафик: он проверяет ключи против известных
Claude-кредитов (403 «Request not allowed» на ключе Z.AI) и прибит к `api.anthropic.com`.
Когда headroom сможет нести произвольный anthropic-upstream, цепочка станет
`glm-proxy → headroom → Z.AI` одной переменной `GLM_PROXY_UPSTREAM` — код менять не придётся.

## Проверка

```bash
node --test infra/glm-proxy/test/*.test.mjs   # unit рерайта + e2e со стаб-upstream (CI: infra-ci.yml)
```

Ручной запуск: `node infra/glm-proxy/server.mjs` (лог — stdout; ВКЛ пишет `~/.glm-proxy.log`).
ВЫКЛ прокси не останавливает — на нём сидят helper-сессии вне tmux.
