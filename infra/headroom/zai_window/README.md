# zai_window — окно подписки z.ai и маршрут GLM в общем headroom (`:8787`)

Владелец 16.12, вариант А: один headroom на Claude Code и GLM Code, на дашборде — «Anthropic Subscription Window» и
рядом «z.ai Subscription Window» (5 ч и неделя GLM Coding Plan: кредиты, процент, сброс, час пик).

Расширение headroom (`headroom.proxy_extension`, API headroom 0.41 `proxy/extensions.py`):

- **панель** — данные `python3 -I .claude/scripts/glm_quota.py quota --json` в фоне, не чаще раза в 5 мин
  (`HEADROOM_ZAI_POLL_S`) и только пока дашборд или MCP `headroom_stats` спрашивают `/stats` (≤ 12 запросов квоты в час).
  Ключ Z.AI остаётся в дочернем процессе, в headroom его нет; таймаут 75 с убивает всю группу (curl, security). Сбой
  опроса — прежние цифры и текст ошибки на панели;
- **`/stats` → `zai_quota`** — трекер реестра квот headroom (реестр сбрасывается на старте после установки расширений,
  поэтому трекер регистрируется на первом запросе);
- **`/dashboard`** — панель перед блоком Codex (якорь `<!-- Codex Rate-Limit Window -->`). Нет якоря (другая версия
  headroom) или сжатый ответ — страница уходит без изменений;
- **маршрут GLM** — `GET /zai-window/route` (`{"extension", "allowed_base_urls"}`): по нему `glm_route.py` решает, вести
  ли GLM через этот headroom. Запрос с заменителем ключа (`Bearer sk-ant-api-glm-…`) идёт в headroom только как
  `POST /v1/messages` с `x-headroom-base-url` = glm-proxy (`HEADROOM_ZAI_GLM_PROXY`, по умолчанию `http://127.0.0.1:8792`);
  без заголовка — 400. Прочие запросы с заменителем (`count_tokens`, `/v1/models`) расширение шлёт прямо в glm-proxy:
  headroom отправил бы их в api.anthropic.com при любом заголовке, а содержимое GLM не должно уходить в Anthropic.

Ограничения (ревью 16.12): GLM через headroom не сжимается (passthrough — решение 13.12: сжатие ломало кэш Z.AI и
давало 400), поэтому общий процент экономии на дашборде ниже, GLM виден отдельной строкой модели. Разбор тел GLM
(JSON, подсчёт токенов) идёт в общем процессе `:8787` — замерить хвост задержки Claude после включения. Заменитель
не опрашивается подпиской Anthropic только потому, что headroom пропускает `sk-ant-api*`: после обновления headroom —
`test_zai_window.py` под его python (тест `test_headroom_tracker_skips_placeholder`).

## Включение — после мёржа

Скрипт квоты берётся из основного checkout (в нём должен быть `quota --json`), поэтому — только после мёржа PR. По
«да» владельца (перезапуск `:8787` прерывает API всех сессий Claude на секунды):

```bash
python3 -I eval/tools/dev_power.py install          # копии ~/.local/bin: glm-proxy.mjs (подмена ключа), glm-route.py
uv build --wheel infra/headroom/zai_window --out-dir ~/.headroom/extensions
uv tool install 'headroom-ai[all]==0.41.0' --with ~/.headroom/extensions/headroom_zai_window-0.1.0-py3-none-any.whl
python3 -I infra/headroom/developer/headroom_launchd.py install   # окружение слоя, перезагрузка сервиса
python3 -I infra/headroom/developer/headroom_launchd.py status    # «расширение zai_window: работает … адреса как в плане»
```

Затем перезапуск glm-proxy (`:8792`, старая сборка без подмены ключа): рвёт ходы живых GLM-сессий — когда их нет.
Новые сессии `glm-code` печатают маршрут: «API через headroom …» или «мимо headroom — <причина>».

Окружение слоя пишет `headroom_launchd.py` (plist и запасной процесс одинаково; не манифест канона — его переписывает
`headroom install`): всегда `HEADROOM_ALLOWED_BASE_URLS=http://127.0.0.1:8792,api.z.ai` (со списком headroom пускает
только эти адреса в `x-headroom-base-url`: glm-proxy и Z.AI для DAMS и консилиума), при установленном колесе —
`HEADROOM_PROXY_EXTENSIONS=zai_window` и `HEADROOM_ZAI_QUOTA_SCRIPT=<основной checkout>/.claude/scripts/glm_quota.py`.

## Откат

1. Живые GLM-сессии — перезапустить с `GLM_ROUTE=proxy` (мимо headroom, прямо в glm-proxy).
2. `uv tool install 'headroom-ai[all]==0.41.0'` (без `--with`) — колесо уходит.
3. `headroom_launchd.py install` — без колеса окружение расширения не пишется, список адресов остаётся.

## Проверка

```bash
python3 -I infra/headroom/zai_window/test_zai_window.py        # без headroom (CI); с ним — ещё якорь и пропуск заменителя
~/.local/share/uv/tools/headroom-ai/bin/python -I infra/headroom/zai_window/test_zai_window.py
python3 -I infra/headroom/zai_window/e2e_zai_window.py         # Mac: настоящий headroom + glm-proxy на свободных портах
```
