#!/usr/bin/env bash
# Обёртка запуска конвейера tAIBE в фоне: start | stop | status | logs
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
STATE="${TAIBE_CONVEYOR_STATE:-$HOME/.local/state/taibe/conveyor}"
PID="$STATE/conveyor.pid"
LOG="$STATE/conveyor.log"
mkdir -p "$STATE"
cmd="${1:-status}"
if [ $# -gt 0 ]; then shift; fi
case "$cmd" in
  start)
    if [ -f "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null; then
      echo "уже запущен (pid $(cat "$PID"))"
      exit 0
    fi
    rm -f "$STATE/stop"
    python3 -I "$HERE/conveyor.py" run "$@" >>"$LOG" 2>&1 &
    echo $! > "$PID"
    echo "запущен (pid $!) — лог $LOG"
    ;;
  stop)
    python3 -I "$HERE/conveyor.py" stop
    if [ -f "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null; then
      kill "$(cat "$PID")" && echo "остановлен (pid $(cat "$PID"))"
    fi
    rm -f "$PID"
    ;;
  status)
    python3 -I "$HERE/conveyor.py" status
    ;;
  logs)
    tail -f "$LOG"
    ;;
  *)
    echo "usage: conveyor.sh start|stop|status|logs" >&2
    exit 2
    ;;
esac
