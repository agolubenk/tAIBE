#!/usr/bin/env bash
# glm-code — Claude Code shell с моделью GLM (Z.AI), отдельное приложение.
#
# Конфиг-дом: ~/.glm-code (CLAUDE_CONFIG_DIR) — свои настройки, сессии и память.
# Маршрут API (16.12, вариант А владельца): общий headroom :8787 → glm-proxy :8792 → Z.AI с заменителем
# ключа (ключ в headroom не входит), иначе glm-proxy :8792 напрямую, иначе Z.AI; решает glm_route.py
# (tAIBE .claude/scripts, копия ~/.local/bin/glm-route.py), причина обхода headroom печатается.
#
# Ключ ищется по цепочке, значение нигде не печатается:
#   1. ~/.glm-code/secrets.env → ANTHROPIC_AUTH_TOKEN (явное переопределение)
#   2. ~/.continue/.env → ZAI_API_KEY (подписка GLM Coding Plan)
#   3. ~/Desktop/Development/HR_Helper-v2/.claude/rag/.glm-key (General API, pay-as-you-go)
# Слоты моделей (можно переопределить в secrets.env):
#   default → GLM_CODE_MODEL            (ANTHROPIC_MODEL)
#   haiku   → GLM_CODE_SMALL_FAST_MODEL (ANTHROPIC_SMALL_FAST_MODEL)
#   sonnet  → GLM_CODE_SONNET_MODEL     (ANTHROPIC_DEFAULT_SONNET_MODEL)
#   opus    → GLM_CODE_OPUS_MODEL       (ANTHROPIC_DEFAULT_OPUS_MODEL)
# Ключи проверяются живой пробой на эндпоинте: исчерпанная подписка (1113) пропускается,
# берётся следующий. Эндпоинт можно переопределить в secrets.env (GLM_CODE_BASE_URL; на :8787 — нельзя).
set -uo pipefail

CFG="${CLAUDE_CONFIG_DIR:-$HOME/.glm-code}"
export CLAUDE_CONFIG_DIR="$CFG"
[ -x "$HOME/.local/bin/glm-sync" ] && "$HOME/.local/bin/glm-sync" >/dev/null 2>&1  # плагины (claude-mem), MCP, память — как в основном CC
[ -f "$CFG/secrets.env" ] && . "$CFG/secrets.env"

# GLM_CODE_BASE_URL на общий headroom :8787 с настоящим ключом = OPS-126 (headroom опрашивает им Anthropic): не берём.
case "${GLM_CODE_BASE_URL:-}" in
  *127.0.0.1:8787*|*localhost:8787*|*'[::1]:8787'*)
    echo "glm-code: GLM_CODE_BASE_URL=$GLM_CODE_BASE_URL не беру — ключ Z.AI не должен входить в headroom" >&2
    unset GLM_CODE_BASE_URL ;;
esac
# Базовый URL для пробы ключей: явный GLM_CODE_BASE_URL → glm-proxy :8792 (glm-headroom поднимает его
# идемпотентно) → прямо в Z.AI. Через headroom сессия пойдёт ниже, после glm_route.py.
if [ -n "${GLM_CODE_BASE_URL:-}" ]; then
  BASE="$GLM_CODE_BASE_URL"
elif [ -x "$HOME/.local/bin/glm-headroom" ]; then
  BASE="$("$HOME/.local/bin/glm-headroom")"
else
  BASE="https://api.z.ai/api/anthropic"
fi
[ "$BASE" = "https://api.z.ai/api/anthropic" ] || echo "glm-code: API через $BASE" >&2
MODEL="${GLM_CODE_MODEL:-glm-5.3}"
FAST="${GLM_CODE_SMALL_FAST_MODEL:-glm-5.3-flash}"
SONNET="${GLM_CODE_SONNET_MODEL:-glm-5.2}"
OPUS="${GLM_CODE_OPUS_MODEL:-glm-5.4}"

export ANTHROPIC_BASE_URL="$BASE"
export ANTHROPIC_MODEL="$MODEL"
export ANTHROPIC_SMALL_FAST_MODEL="$FAST"
export ANTHROPIC_DEFAULT_SONNET_MODEL="$SONNET"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="$FAST"
export ANTHROPIC_DEFAULT_OPUS_MODEL="$OPUS"
export API_TIMEOUT_MS="${GLM_CODE_TIMEOUT_MS:-3000000}"
# Реальное окно модели (glm-4.7/4.6 = 200K; glm-5.x = 1M — переопредели в secrets.env)
export CLAUDE_CODE_MAX_CONTEXT_TOKENS="${GLM_CODE_MAX_CONTEXT_TOKENS:-200000}"
# SE-232: один ответ hub MCP — до 25k токенов, сжатие в потолке окна трэшило. Предел выдачи и окно сжатия 4/5 окна.
export MAX_MCP_OUTPUT_TOKENS="${MAX_MCP_OUTPUT_TOKENS:-12000}"
case "${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-}" in
  ''|*[!0-9]*) CLAUDE_CODE_AUTO_COMPACT_WINDOW=$(( ${CLAUDE_CODE_MAX_CONTEXT_TOKENS:-200000} * 4 / 5 )) ;;
esac
export CLAUDE_CODE_AUTO_COMPACT_WINDOW
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export DISABLE_TELEMETRY=1
unset ANTHROPIC_API_KEY  # детерминизм: один путь аутентификации — Bearer-токен

probe() {  # probe <ключ> → 0 — ключ жив; 2 — ключ подписки жив, но упёрся в лимит 5 ч/недели (429 [1308]/[1310]); 1 — мёртв
  local out
  out=$(curl -sS -m 20 "$BASE/v1/messages" \
    -H "authorization: Bearer $1" -H 'content-type: application/json' \
    -H 'anthropic-version: 2023-06-01' \
    -d "{\"model\":\"$MODEL\",\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"OK\"}]}" 2>/dev/null | head -c 400)
  case "$out" in *'"type":"message"'*) return 0 ;; *1308*|*1310*) return 2 ;; esac
  return 1
}

if [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ]; then
  probe "$ANTHROPIC_AUTH_TOKEN" || echo "glm-code: ключ из secrets.env не прошёл пробу — запускаю всё равно с ним" >&2
else
  labels=(); keys=()
  k=""
  [ -n "${GLM_API_KEY:-}" ] && { labels[0]="env GLM_API_KEY"; keys[0]="$GLM_API_KEY"; }
  f="$HOME/Desktop/Development/HR_Helper-v2/.continue/.env"
  if [ -f "$f" ]; then
    k=$(sed -n 's/^ZAI_API_KEY=//p' "$f" | head -1)
    k="${k%\"}"; k="${k#\"}"
    if [ -n "$k" ]; then labels[${#labels[@]}]="$f (Coding Plan, живой инстанс)"; keys[${#keys[@]}]="$k"; fi
  fi
  if [ -f "$HOME/.continue/.env" ]; then
    k=$(sed -n 's/^ZAI_API_KEY=//p' "$HOME/.continue/.env" | head -1)
    k="${k%\"}"; k="${k#\"}"
    if [ -n "$k" ]; then labels[${#labels[@]}]="~/.continue/.env (Coding Plan)"; keys[${#keys[@]}]="$k"; fi
  fi
  # General API — оплата по факту: не для ролей и помощника (GLM_CODE_PLAN_ONLY=1 ставит eval/tools/glm_role.sh,
  # владелец 07.12/16.12 — «без платных провайдеров»). Лимит подписки (429 [1308]/[1310]) — не повод уйти на него.
  f="$HOME/Desktop/Development/HR_Helper-v2/.claude/rag/.glm-key"
  if [ "${GLM_CODE_PLAN_ONLY:-0}" != 1 ] && [ -f "$f" ]; then
    k=$(tr -d '[:space:]' < "$f")
    if [ -n "$k" ]; then labels[${#labels[@]}]="$f (General API)"; keys[${#keys[@]}]="$k"; fi
  fi
  if [ "${#keys[@]}" -eq 0 ]; then
    echo "glm-code: Z.AI-ключ не найден. Положи строку  export ANTHROPIC_AUTH_TOKEN=<ключ>  в $CFG/secrets.env" >&2
    exit 1
  fi
  i=0
  while [ "$i" -lt "${#keys[@]}" ]; do
    probe "${keys[$i]}"; rc=$?
    if [ "$rc" -eq 0 ] || [ "$rc" -eq 2 ]; then
      [ "$rc" -eq 2 ] && echo "glm-code: ${labels[$i]} — лимит подписки (429), запускаю с ним: работа продолжится после сброса" >&2 \
        || echo "glm-code: ключ найден — ${labels[$i]}" >&2
      export ANTHROPIC_AUTH_TOKEN="${keys[$i]}"
      break
    fi
    echo "glm-code: ${labels[$i]} не прошёл пробу (квота/баланс) — беру следующий…" >&2
    i=$((i+1))
    if [ "$i" -eq "${#keys[@]}" ]; then
      echo "glm-code: живого ключа нет — запускаю с первым; пополни подписку/баланс Z.AI (https://z.ai/manage-apikey)" >&2
      export ANTHROPIC_AUTH_TOKEN="${keys[0]}"
    fi
  done
fi

# 16.12, вариант А (владелец): один headroom :8787 на Claude и GLM. Маршрут решает glm_route.py: ключ — на stdin,
# в выводе ключа нет. headroom — заменитель ключа (sk-ant-api-glm-…) и заголовки x-headroom-*: headroom шлёт тело
# как есть в glm-proxy :8792, тот меняет заменитель на ключ. Иначе — прежний $BASE с настоящим ключом.
ROUTE_PY=""
for c in "$HOME/.local/bin/glm-route.py" "$HOME/Desktop/Development/tAIBE/.claude/scripts/glm_route.py"; do
  [ -f "$c" ] && { ROUTE_PY="$c"; break; }
done
if [ -z "${GLM_CODE_BASE_URL:-}" ] && [ -n "$ROUTE_PY" ]; then
  GLM_ROUTE=""; GLM_BASE=""; GLM_TOKEN=""; GLM_HEADERS=""; GLM_WHY=""
  while IFS='=' read -r name value; do
    case "$name" in
      GLM_ROUTE) GLM_ROUTE="$value" ;; GLM_BASE) GLM_BASE="$value" ;; GLM_TOKEN) GLM_TOKEN="$value" ;;
      GLM_HEADERS) GLM_HEADERS="$value" ;; GLM_WHY) GLM_WHY="$value" ;;
    esac
  done <<< "$(printf %s "$ANTHROPIC_AUTH_TOKEN" | /usr/bin/python3 -I "$ROUTE_PY" 2>/dev/null)"
  if [ "$GLM_ROUTE" = headroom ] && [ "${GLM_TOKEN#sk-ant-api-glm-}" != "$GLM_TOKEN" ] && [ -n "$GLM_HEADERS" ]; then
    export ANTHROPIC_BASE_URL="$GLM_BASE" ANTHROPIC_AUTH_TOKEN="$GLM_TOKEN"
    ANTHROPIC_CUSTOM_HEADERS="$(printf '%b' "$GLM_HEADERS")"; export ANTHROPIC_CUSTOM_HEADERS
    echo "glm-code: API через headroom $GLM_BASE → glm-proxy :8792 (ключ в headroom не входит)" >&2
  elif [ -n "$GLM_WHY" ]; then
    echo "glm-code: мимо headroom — $GLM_WHY" >&2
  fi
fi

command -v claude >/dev/null 2>&1 || [ -x "$HOME/.local/bin/claude" ] || { echo "glm-code: claude CLI не найден в PATH" >&2; exit 1; }
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"
# Своя переменная, не CLAUDE_BIN: её экспортирует запуск роли (glm_role.sh), и наследник роли должен открыться на GLM.
GLM_CLI=$(command -v claude 2>/dev/null || echo "$HOME/.local/bin/claude")
exec "$GLM_CLI" "$@"
