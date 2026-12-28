#!/usr/bin/env bash
# glm-tmux — GLM Code в tmux: нонстоп-воркер + параллельные сессии в текущем каталоге.
#
# Использование:
#   glm-tmux [N]                         N панелей 1–8 (по умолчанию 2); создать и/или attach к сессии glm
#   GLM_TMUX_SESSION=proj2 glm-tmux 3    отдельная сессия (другой проект параллельно)
#   GLM_TMUX_ATTACH=0 glm-tmux 3         поднять сессию без attach (для скриптов)
# Внутри tmux: Ctrl-b c — новое окно, Ctrl-b % — ещё панель (потом `glm-code` руками).
#
# Нонстоп (владелец 13.12, по образцу «Разработка ВКЛ»):
#   панель 0 — воркер в цикле: claude вышел (конец контекста, краш, лимит) → пауза
#   GLM_TMUX_RESTART_DELAY сек → --resume того же разговора. Если сессия отравлена
#   (400 [1210] в хвосте транскрипта — контекст не сжимается, каждый запрос падает),
#   цикл начинает НОВУЮ сессию и присылает стартовый промпт заново.
#   GLM_TMUX_STATUS_CMD — команда статус-панели (как health-окно «Разработка ВКЛ»).
#
# Переменные:
#   GLM_TMUX_LOOP=1|0        цикл воркера (по умолчанию 1)
#   GLM_TMUX_LOOP_ALL=1|0    цикл на всех панелях, не только воркере (по умолчанию 0)
#   GLM_TMUX_RESTART_DELAY   пауза между рестартами, сек (по умолчанию 10)
#   GLM_TMUX_MAX_RUNS        лимит итераций на панель (для тестов; пусто — без лимита)
#   GLM_TMUX_STATUS_CMD      команда статус-панели; обновление GLM_TMUX_STATUS_PERIOD сек (60)
#   GLM_TMUX_GC              бинарный файл вместо glm-code (для тестов)
#   GLM_TMUX_CFG             конфиг-дом вместо ~/.glm-code (для тестов)
set -uo pipefail

GC="${GLM_TMUX_GC:-$HOME/.local/bin/glm-code}"
[ -x "$GC" ] || { echo "glm-tmux: $GC не найден" >&2; exit 1; }
command -v tmux >/dev/null 2>&1 || { echo 'glm-tmux: tmux не установлен (brew install tmux)' >&2; exit 1; }
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"

# Свежий tmux-сервер на Linux берёт default-shell из SHELL клиента (macOS — из getpwuid):
# в CI-окружении SHELL=/bin/false — панельные команды умирают сразу, сессия гаснет.
# Заменяем заведомо неисполняемый SHELL до первого вызова tmux.
case "${SHELL:-}" in
  */bash|*/zsh|*/dash|*/sh|"") : ;;
  *) export SHELL="$(command -v bash || command -v zsh || echo /bin/sh)" ;;
esac

# GLM_TMUX_ARGS — флаги claude для каждой панели (например, системный промпт роли);
# GLM_TMUX_PROMPT — стартовое сообщение первой панели (воркер).
ARGS="${GLM_TMUX_ARGS:-}"
RAW_PROMPT="${GLM_TMUX_PROMPT:-}"

LOOP="${GLM_TMUX_LOOP:-1}"
LOOP_ALL="${GLM_TMUX_LOOP_ALL:-0}"
DELAY="${GLM_TMUX_RESTART_DELAY:-10}"
MAX_RUNS="${GLM_TMUX_MAX_RUNS:-}"
CFG="${GLM_TMUX_CFG:-${CLAUDE_CONFIG_DIR:-$HOME/.glm-code}}"

S=${GLM_TMUX_SESSION:-glm}
N=${1:-2}
case "$N" in ''|*[!0-9]*) N=2 ;; esac
[ "$N" -lt 1 ] && N=1
[ "$N" -gt 8 ] && N=8
DIR=${GLM_TMUX_DIR:-$PWD}
SLUG=$(printf '%s' "$DIR" | sed -E 's/[^A-Za-z0-9]/-/g')

# --- тело цикла нонстоп: статичный скрипт, значения приходят аргументами argv ---
# argv: gc prompt slug cfg delay max_runs flag-слова-claude...
# Экранирование одноуровневое: команда панели проходит только sh -c tmux → bash -c.
loop_body() {
  cat <<'LOOP'
GC=$1; PROMPT=$2; SLUG=$3; CFG=$4; DELAY=$5; MAX=$6; shift 6
new_sid() {
  if command -v uuidgen >/dev/null 2>&1; then uuidgen | tr 'A-Z' 'a-z'
  elif [ -r /proc/sys/kernel/random/uuid ]; then cat /proc/sys/kernel/random/uuid
  else python3 -c 'import uuid; print(uuid.uuid4())'
  fi
}
sid=$(new_sid); first=1; runs=0
while :; do
  runs=$((runs+1))
  if [ "$first" = 1 ]; then
    printf '\033[1;34m[glm-tmux] запуск %s — сессия %s (новая)%s\033[0m\n' "$runs" "$sid" "${PROMPT:+ + стартовый промпт}"
    if [ -n "$PROMPT" ]; then
      "$GC" "$@" --session-id "$sid" "$PROMPT"
    else
      "$GC" "$@" --session-id "$sid"
    fi
  else
    printf '\033[1;34m[glm-tmux] запуск %s — продолжение сессии %s\033[0m\n' "$runs" "$sid"
    "$GC" "$@" --resume "$sid"
  fi
  tf=$CFG/projects/$SLUG/$sid.jsonl
  if [ -f "$tf" ] && tail -n 60 "$tf" 2>/dev/null | grep -q '\[1210\]'; then
    printf '\033[1;31m[glm-tmux] сессия %s отравлена: 400 [1210] в хвосте транскрипта — начинаю новую сессию\033[0m\n' "$sid"
    sid=$(new_sid); first=1
  else
    first=0
  fi
  [ -n "$MAX" ] && [ "$runs" -ge "$MAX" ] && break
  sleep "$DELAY"
done
LOOP
}

# loop_pane_cmd — команда панели с циклом; каждое слово экранируется %q по отдельности.
loop_pane_cmd() { # $1 = промпт ('' для доп. панелей)
  local cmd w
  cmd="bash -c $(printf '%q' "$(loop_body)") glm $(printf '%q' "$GC") $(printf '%q' "$1")"
  cmd+=" $(printf '%q' "$SLUG") $(printf '%q' "$CFG") $(printf '%q' "$DELAY") $(printf '%q' "$MAX_RUNS")"
  for w in $ARGS; do cmd+=" $(printf '%q' "$w")"; done
  cmd+="; exec \${SHELL:-/bin/zsh} -l"
  printf '%s' "$cmd"
}

plain_pane_cmd() { # $1 = промпт ('' для доп. панелей)
  local cmd w p
  p=""
  [ -n "$1" ] && p=" $(printf '%q' "$1")"
  cmd="$GC"
  for w in $ARGS; do cmd+=" $(printf '%q' "$w")"; done
  cmd+="$p; exec \${SHELL:-/bin/zsh} -l"
  printf '%s' "$cmd"
}

if [ "$LOOP" = 1 ]; then
  pane0_cmd=$(loop_pane_cmd "$RAW_PROMPT")
else
  pane0_cmd=$(plain_pane_cmd "$RAW_PROMPT")
fi
if [ "$LOOP_ALL" = 1 ]; then
  pane_cmd=$(loop_pane_cmd '')
else
  pane_cmd=$(plain_pane_cmd '')
fi

# Уже запущенный tmux-сервер не наследует окружение клиента (только update-environment при
# attach) — переменные запуска передаём в окружение сессии явно, чтобы их видели панели:
# при создании сессии — флагами -e (достаётся стартовой панели), при перезапуске ярлыка —
# set-environment (достаётся новым панелям; уже запущенные процессы свою среду не меняют).
_env_keys() {
  env | sed -nE 's/^(GLM_[A-Za-z0-9_]+|CLAUDE[A-Za-z0-9_]+|MAX_MCP_OUTPUT_TOKENS|ANTHROPIC_[A-Za-z0-9_]+|SHELL)=.*/\1/p' | sort -u
}
if ! tmux has-session -t "=$S" 2>/dev/null; then
  ENV_ARGS=()
  while IFS= read -r _k; do
    ENV_ARGS+=(-e "$_k=${!_k}")
  done < <(_env_keys)
  tmux new-session -d ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} -s "$S" -c "$DIR" -n glm "$pane0_cmd"
else
  while IFS= read -r _k; do
    tmux set-environment -t "=$S" "$_k" "${!_k}"
  done < <(_env_keys)
fi
W="$S:glm"
have=$(tmux list-panes -t "$W" -F '#I' 2>/dev/null | wc -l | tr -d ' ')
while [ "${have:-0}" -lt "$N" ]; do
  tmux split-window -d -t "$W" -c "$DIR" "$pane_cmd"
  have=$((have+1))
done

# Статус-панель (как health-окно «Разработка ВКЛ»): не дублируется при перезапуске.
if [ -n "${GLM_TMUX_STATUS_CMD:-}" ]; then
  st=$(tmux show-option -w -t "$W" -v @status 2>/dev/null || true)
  if [ "${st:-0}" != 1 ]; then
    PERIOD="${GLM_TMUX_STATUS_PERIOD:-60}"
    tmux split-window -d -t "$W" -c "$DIR" \
      "while :; do printf '\\033[2J\\033[H'; date '+%H:%M:%S'; ${GLM_TMUX_STATUS_CMD}; sleep $PERIOD; done"
    tmux set-option -w -t "$W" @status 1
  fi
fi
[ "$N" -gt 1 ] && tmux select-layout -t "$W" tiled

if [ "${GLM_TMUX_ATTACH:-1}" = '1' ]; then
  tmux attach -t "=$S"
fi
