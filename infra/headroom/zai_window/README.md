# zai_window — окно подписки z.ai в общем headroom (`:8787`)

Владелец 16.12, вариант А: один headroom на Claude Code и GLM Code, на дашборде — «Anthropic Subscription Window» и
рядом «z.ai Subscription Window» (5 ч и неделя GLM Coding Plan: кредиты, процент, сброс, час пик).

Расширение headroom (`headroom.proxy_extension`, API headroom 0.41 `proxy/extensions.py`):

- данные — `python3 -I .claude/scripts/glm_quota.py quota --json` в фоне, не чаще раза в 5 мин
  (`HEADROOM_ZAI_POLL_S`) и только пока дашборд спрашивает `/stats`. Ключ Z.AI остаётся в дочернем процессе — в
  headroom его нет. Сбой опроса — прежние цифры и текст ошибки на панели;
- `/stats` → `zai_quota` (трекер реестра квот headroom; реестр сбрасывается на старте после установки расширений,
  поэтому трекер регистрируется на первом запросе);
- `/dashboard` — панель перед блоком Codex (якорь `<!-- Codex Rate-Limit Window -->`). Нет якоря (другая версия
  headroom) или сжатый ответ — страница уходит без изменений;
- `GET /zai-window/route` — `{"extension", "allowed_base_urls"}`: по нему `glm_route.py` решает, можно ли вести GLM
  через этот headroom.

## Установка (Mac владельца)

Колесо — в постоянное место вне worktree, затем в окружение uv headroom (запись в квитанции uv: `uv tool upgrade`
его сохранит), затем сервис:

```bash
uv build --wheel infra/headroom/zai_window --out-dir ~/.headroom/extensions
uv tool install 'headroom-ai[all]==0.41.0' --with ~/.headroom/extensions/headroom_zai_window-0.1.0-py3-none-any.whl
python3 -I infra/headroom/developer/headroom_launchd.py install   # видит расширение — добавляет окружение слоя
python3 -I infra/headroom/developer/headroom_launchd.py status    # строка «расширение zai_window: стоит …»
```

Окружение слоя пишет `headroom_launchd.py` (не манифест канона — его переписывает `headroom install`):
`HEADROOM_PROXY_EXTENSIONS=zai_window`, `HEADROOM_ZAI_QUOTA_SCRIPT=<основной checkout>/.claude/scripts/glm_quota.py`,
`HEADROOM_ALLOWED_BASE_URLS=http://127.0.0.1:8792` (единственный адрес для `x-headroom-base-url`; URL в списке
headroom разрешает только этот origin).

Перезапуск `:8787` прерывает API всех сессий Claude на секунды — только по «да» владельца.

## Проверка

```bash
python3 -I infra/headroom/zai_window/test_zai_window.py        # без headroom; с ним — ещё якорь в его дашборде
~/.local/share/uv/tools/headroom-ai/bin/python -I infra/headroom/zai_window/test_zai_window.py
```
