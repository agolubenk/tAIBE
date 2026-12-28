#!/usr/bin/env bash
# Хост-прокси замка Ollama (OPS-28): start | stop | restart | status | logs
# Слушает 127.0.0.1:11435 и пересылает в Ollama (OLLAMA_PROXY_URL), беря общий машинный flock на инференс.
# Данные и логи — в infra/llm-gateway/.state (как у шлюза); при запуске из worktree — в основной папке репо.
set -euo pipefail

CODE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
case "$CODE_DIR" in
  */worktrees/*) DEFAULT_HOME="${CODE_DIR%%/worktrees/*}/infra/llm-gateway" ;;
  *) DEFAULT_HOME="$CODE_DIR" ;;
esac
export GW_HOME="${GW_HOME:-$DEFAULT_HOME}"
STATE="$GW_HOME/.state"
PID_FILE="$STATE/ollama-proxy.pid"
LOG_FILE="$STATE/ollama-proxy.log"
mkdir -p "$STATE"

running() { [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; }
port() { node --input-type=module -e "import {PROXY_PORT} from '$CODE_DIR/src/ollama-proxy.mjs'; console.log(process.env.OLLAMA_PROXY_PORT || PROXY_PORT)"; }

start() {
  if running; then echo "уже запущен (pid $(cat "$PID_FILE"))"; return 0; fi
  local p; p="$(port)"
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "порт $p занят другим процессом:" >&2
    lsof -nP -iTCP:"$p" -sTCP:LISTEN >&2
    return 1
  fi
  nohup node "$CODE_DIR/src/ollama-proxy.mjs" >>"$LOG_FILE" 2>&1 &
  echo $! >"$PID_FILE"
  for _ in $(seq 1 30); do
    if kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      echo "запущен (pid $(cat "$PID_FILE")) → http://127.0.0.1:$p"
      return 0
    fi
    sleep 0.1
  done
  echo "не поднялся — хвост лога:" >&2
  tail -n 20 "$LOG_FILE" >&2
  return 1
}

stop() {
  if running; then
    kill "$(cat "$PID_FILE")" && rm -f "$PID_FILE"
    echo "остановлен"
  else
    rm -f "$PID_FILE"
    echo "не запущен"
  fi
}

case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) if running; then echo "pid $(cat "$PID_FILE") → http://127.0.0.1:$(port)"; else echo "не запущен (npm run ollama:proxy:start)"; fi ;;
  logs) tail -n 50 -F "$LOG_FILE" ;;
  *) echo "команды: start | stop | restart | status | logs" >&2; exit 2 ;;
esac
