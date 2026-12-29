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
  (без парсинга).
- Подмена ключа (16.12, вариант А): `Authorization: Bearer sk-ant-api-glm-<16 hex>` — заменитель, 16 hex —
  начало sha256 ключа. Прокси ищет ключ с таким хэшем в источниках и ставит его вместо заменителя. Источники —
  `GLM_PROXY_KEY_SOURCES` или `DEFAULT_SOURCES` в `server.mjs` (цепочка ключей `glm-code` + Keychain):
  `файл#ИМЯ|ИМЯ` (dotenv по именам), `файл` (весь файл), `keychain:ИМЯ` (Keychain, service `hr-helper-mcp`).
  Файлы перечитываются при смене mtime, Keychain — на старте и после промаха (не чаще раза в минуту, в фоне);
  найденный ключ остаётся до конца процесса (убрали из файла — живые сессии не падают в 401).
- Заменитель работает только на `POST /v1/messages` и `/v1/messages/count_tokens`; на другом пути и без ключа —
  `401` здесь, в Z.AI не уходит. Запрос с абсолютным URI (`GET http://host/…`, так ходят HTTP-прокси-клиенты) —
  `400`, а origin цели сверяется с upstream: прокси ходит только в свой upstream (ревью 16.12: иначе заменитель
  отдавал ключ любому хосту). Любая другая авторизация (настоящий ключ прямым путём) проходит нетронутой. Ключ
  не пишется ни в лог, ни в ответ.
- Ответ (включая SSE) стримится с flush; `accept-encoding` снимается — байты ответа идут как есть.
- `GET /healthz` — живость, `keySwap`, число ключей; `?ref=<16 hex>` — ещё `known` (знает ли прокси этот ключ;
  так `glm_route.py` выбирает маршрут). Лог — по строке на запрос (метод, путь, статус, мс, rewrite=N), без тел.
- Таймауты запроса отключены: ходы GLM бывают длинными (`API_TIMEOUT_MS=50 мин`).

## Кто направляет

Маршрут сессии решает `.claude/scripts/glm_route.py` (копия `~/.local/bin/glm-route.py` от `dev_power.py install`);
его зовут `~/.local/bin/glm-code` (ключ — на stdin) и `.claude/scripts/glm_helper.py`:

| Маршрут | Когда | База · токен |
|---|---|---|
| headroom | прокси знает ключ (`known`), общий headroom `:8787` с расширением `zai_window` разрешает `http://127.0.0.1:8792` | `:8787` · заменитель + заголовки `x-headroom-base-url: http://127.0.0.1:8792`, `x-headroom-mode: passthrough` |
| proxy | чего-то из этого нет (ключ только из env, старый прокси, headroom без расширения), `GLM_ROUTE=proxy` | `:8792` · ключ |
| direct | прокси не отвечает (возможны 400 [1210]) | Z.AI · ключ |

Почему через headroom идёт только заменитель: headroom шлёт `count_tokens` всегда в `api.anthropic.com` и опрашивает
подписку Anthropic последним увиденным Bearer-токеном (OPS-126: инстанс `:8788` так 40 раз отправил ключ Z.AI в
Anthropic). Токены с префиксом `sk-ant-api` headroom для опроса не берёт. Тело в режиме passthrough headroom не меняет
(16.12: байты те же, что у прежнего `:8788 --no-optimize`, на трёх телах). Прокси поднимает `~/.local/bin/glm-headroom`
(источник — `infra/glm-proxy/glm-headroom.sh`, копию `~/.local/bin/glm-proxy.mjs` ставит `dev_power.py install`,
как и `~/.local/bin/glm-code` из `eval/tools/glm_code.sh`); панель квоты z.ai и защита запросов с
заменителем на стороне headroom — `infra/headroom/zai_window/`. `GLM_CODE_BASE_URL` на `:8787` не берётся: настоящий
ключ в headroom — это OPS-126.

## Проверка

```bash
node --test infra/glm-proxy/test/*.test.mjs   # unit рерайта + e2e со стаб-upstream (CI: infra-ci.yml)
```

Ручной запуск: `node infra/glm-proxy/server.mjs` (лог — stdout; ВКЛ пишет `~/.glm-proxy.log`).
ВЫКЛ прокси не останавливает — на нём сидят helper-сессии вне tmux.
