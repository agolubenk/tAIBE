#!/usr/bin/env bash
# glm-headroom — поднимает glm-proxy :8792 (рерайт tool_reference SE-233 и подмена заменителя ключа) → Z.AI.
#
# Имя прежнее (его зовут glm-code и agents_up.py), headroom он больше не поднимает: с 16.12 (вариант А
# владельца) GLM идёт через общий headroom :8787, маршрут решает glm-code (glm_route.py). Источники ключей
# glm-proxy — его DEFAULT_SOURCES (infra/glm-proxy/server.mjs); GLM_PROXY_KEY_SOURCES в env их заменяет.
#
# stdout: базовый URL для пробы ключей (одна строка). Код возврата: 1 — glm-proxy :8792 жив; 2 — прямо в Z.AI.
# Идемпотентен: живой прокси не трогает (старую сборку без подмены ключа — тоже: перезапуск рвёт ходы живых
# сессий; glm-code тогда печатает «old build: restart it»).
set -u

DIRECT="https://api.z.ai/api/anthropic"
RW_URL="http://127.0.0.1:8792/healthz"
GLM_PROXY_CANDIDATES=(  # копия dev_power.py install — живой контур не зависит от worktree; затем основной checkout
  "$HOME/.local/bin/glm-proxy.mjs"
  "$HOME/Desktop/Development/tAIBE/infra/glm-proxy/server.mjs"
  "$HOME/Desktop/Development/tAIBE/worktrees/feature/glm-helper/infra/glm-proxy/server.mjs"
)

up() { curl -fsS -m 2 "$1" >/dev/null 2>&1; }

# 1) рерайт-прокси :8792 — SE-233: Z.AI отвергает блоки tool_reference (400 [1210]),
#    рерайт конвертирует их в text. Причина корня: ENABLE_TOOL_SEARCH=true из zshrc.
if ! up "$RW_URL"; then
  RW=""
  for c in "${GLM_PROXY_CANDIDATES[@]}"; do [ -f "$c" ] && { RW="$c"; break; }; done
  if [ -n "$RW" ]; then
    GLM_PROXY_PORT=8792 nohup node "$RW" >>"$HOME/.glm-proxy.log" 2>&1 &  # 16.12: 8790 — UI консилиума
    for _ in $(seq 1 10); do up "$RW_URL" && break; sleep 0.5; done
  fi
fi

if up "$RW_URL"; then echo "http://127.0.0.1:8792"; exit 1; fi
echo "$DIRECT"
exit 2
