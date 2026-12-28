#!/bin/bash
# glm_role.sh — `claude` для сессии на GLM (владелец 16.12, eval/tools/harness.py): то же, что claude, но через
# ~/.local/bin/glm-code (Claude Code с CLAUDE_CONFIG_DIR=~/.glm-code, ключ Coding Plan, маршрут glm_route.py: :8787 → :8792 или :8792).
#
#   eval/tools/glm_role.sh [аргументы claude]            роль команды: spawn_session.sh ставит его в CLAUDE_BIN
#   eval/tools/glm_role.sh --helper [аргументы claude]   GLM-помощник, один запуск
#   eval/tools/glm_role.sh --helper-loop                  нонстоп-помощник: вышел — через 10 с --resume того же
#                                                         разговора (ярлык «GLM-помощник» — в tmux -L glm-helper)
#
# В системный промпт добавляется process/prompts/GLM-ROLE.md (адверсариальная проверка, кредиты, секреты) и
# WORK-LOOP.md; у помощника первым — его карточка GLM-HELPER.md. Подтверждений нет: defaultMode bypassPermissions
# в ~/.glm-code/settings.json, ограждения — хуки (guard.js, merge-guard геномов) и deny-список.
# Окно модели: 256k, автосжатие 200k (13.12: 128k трэшилось — glm_helper.py COMPACT_WINDOW).
set -uo pipefail

TOOLS="$(cd "$(dirname "$0")" && pwd)"
LAYER="$(cd "$TOOLS/../.." && pwd)"
GC="${GLM_ROLE_GC:-$HOME/.local/bin/glm-code}"
CFG="${CLAUDE_CONFIG_DIR:-${GLM_CODE_HOME:-$HOME/.glm-code}}"
[ -x "$GC" ] || { echo "glm_role: нет $GC — GLM Code не установлен (~/.glm-code/README.md)" >&2; exit 127; }

new_sid() {
  if command -v uuidgen >/dev/null 2>&1; then uuidgen | tr 'A-Z' 'a-z'
  elif [ -r /proc/sys/kernel/random/uuid ]; then cat /proc/sys/kernel/random/uuid
  else python3 -c 'import uuid; print(uuid.uuid4())'
  fi
}

if [ "${1:-}" = "--helper-loop" ]; then
  shift
  # Быстрый выход (< 60 с: нет ключа, нет glm-code, разговор не создан — --resume ему некуда) — новый разговор;
  # 3 быстрых подряд — стоп: иначе цикл раз в 10 с запускает glm-code с пробой ключа, пока окно открыто.
  sid="$(new_sid)"; first=1; quick=0
  while :; do
    t0=$SECONDS
    if [ "$first" = 1 ]; then "$0" --helper --name glm-helper --session-id "$sid" "$@"
    else "$0" --helper --name glm-helper --resume "$sid"; fi
    rc=$?
    if [ $((SECONDS - t0)) -lt 60 ]; then quick=$((quick + 1)); else quick=0; fi
    if [ "$quick" -ge 3 ]; then
      echo; echo "GLM-помощник 3 раза подряд вышел быстрее минуты (код $rc) — цикл остановлен. Проверь glm-code и ключ."
      exit "$rc"
    fi
    if [ "$quick" -gt 0 ]; then sid="$(new_sid)"; first=1; else first=0; fi
    echo; echo "GLM-помощник вышел (код $rc). Продолжу через 10 с — Ctrl+C, чтобы остановить."
    sleep 10 || break
  done
  exit 0
fi

parts=("$LAYER/process/prompts/GLM-ROLE.md" "$LAYER/process/prompts/WORK-LOOP.md")
name=role
if [ "${1:-}" = "--helper" ]; then
  shift
  parts=("$LAYER/process/prompts/GLM-HELPER.md" "${parts[@]}")
  name=helper
fi
for f in "${parts[@]}"; do
  [ -f "$f" ] || { echo "glm_role: нет файла промпта $f" >&2; exit 1; }
done
mkdir -p "$CFG" && chmod 700 "$CFG"
prompt="$CFG/system-prompt-$name.md"
tmp="$(mktemp "$CFG/.system-prompt.XXXXXX")" || exit 1
for f in "${parts[@]}"; do cat "$f"; printf '\n\n'; done > "$tmp"
chmod 600 "$tmp" && mv -f "$tmp" "$prompt"

export CLAUDE_CONFIG_DIR="$CFG"
export GLM_CODE_PLAN_ONLY=1  # только ключ Coding Plan: на лимите (429) — ждать сброса, не платный General API (glm-code)
export GLM_CODE_MODEL="${GLM_CODE_MODEL:-glm-5.3}" GLM_CODE_SMALL_FAST_MODEL="${GLM_CODE_SMALL_FAST_MODEL:-glm-5.3-flash}"
export GLM_CODE_MAX_CONTEXT_TOKENS="${GLM_CODE_MAX_CONTEXT_TOKENS:-256000}"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW="${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-200000}"
# Разовые дампы MCP режет лимит выдачи; крупные списки — с brief/budget/limit (WORK-LOOP §2).
export MAX_MCP_OUTPUT_TOKENS="${MAX_MCP_OUTPUT_TOKENS:-12000}"
export GLM_ROLE=1
exec "$GC" --append-system-prompt-file "$prompt" "$@"
