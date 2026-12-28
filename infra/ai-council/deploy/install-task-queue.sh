#!/usr/bin/env bash
# Автозапуск пересчёта очереди задач и номера версии a.b.c.d (OPS-77) на Mac владельца:
# LaunchAgent запускает infra/ai-council/task_queue.py --write в 00:00 и 12:00 МСК, без ИИ.
#   bash infra/ai-council/deploy/install-task-queue.sh [--product hr-helper|taibe|all]   — установить
#   bash infra/ai-council/deploy/install-task-queue.sh --remove                         — снять
# Ключи: T_BOARDS_API_KEY и OQ_TOKEN в env или в связке ключей hr-helper-mcp. Токен очереди видит продукты
# своего ключа, поэтому у продукта со своим токеном — свой запуск со своим окружением (--product и env).
set -euo pipefail

LABEL=space.hrhelper.task-queue
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DIR="$(cd "$(dirname "$0")/../../.." && pwd)"            # корень tAIBE
TEMPLATE="$(cd "$(dirname "$0")" && pwd)/$LABEL.plist"
LOG="$HOME/.hr-owner-queue-bot/task-queue.log"
PYTHON="${TASK_QUEUE_PYTHON:-$(command -v python3)}"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
if [ "${1:-}" = "--remove" ]; then rm -f "$PLIST"; echo "Автозапуск $LABEL снят."; exit 0; fi

PRODUCT=hr-helper
while [ $# -gt 0 ]; do
  case "$1" in
    --product) PRODUCT="${2:?--product hr-helper|taibe|all}"; shift 2 ;;
    *) echo "неизвестный аргумент: $1" >&2; exit 2 ;;
  esac
done
case "$PRODUCT" in hr-helper|taibe|all) ;; *) echo "--product: hr-helper|taibe|all" >&2; exit 2 ;; esac

mkdir -p "$HOME/Library/LaunchAgents" "$(dirname "$LOG")"
sed -e "s|__PYTHON__|$PYTHON|g" -e "s|__ROOT__|$DIR|g" -e "s|__HOME__|$HOME|g" \
    -e "s|__LOG__|$LOG|g" -e "s|__PRODUCT__|$PRODUCT|g" "$TEMPLATE" > "$PLIST"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Автозапуск установлен ($LABEL): 00:00 и 12:00, продукт $PRODUCT, лог: $LOG"
echo "Пробный запуск: $PYTHON $DIR/infra/ai-council/task_queue.py --product $PRODUCT --write"
