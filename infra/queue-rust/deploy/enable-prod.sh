#!/usr/bin/env bash
# Включение queue-rust на прод-VPS HR: проверка env, копия overlay compose, старт сервиса, смоук.
# Запускает владелец на сервере (агент на прод не выкатывает). Скрипт идемпотентен.
#   bash enable-prod.sh            # применить и проверить
#   bash enable-prod.sh --check    # только проверки, ничего не менять
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HR_DOCKER="${HR_DOCKER:-/opt/hr-helper/infra/docker}"
ENV_FILE="${ENV_FILE:-$HR_DOCKER/.env.contabo}"
COMPOSE_BASE="docker-compose.contabo.yml"
COMPOSE_OVERLAY="docker-compose.queue-rust.yml"
CHECK_ONLY=0
[[ "${1:-}" == "--check" ]] && CHECK_ONLY=1

die() { echo "СТОП: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }

[[ -f "$ENV_FILE" ]] || die "нет $ENV_FILE"
[[ -f "$HR_DOCKER/$COMPOSE_BASE" ]] || die "нет $HR_DOCKER/$COMPOSE_BASE"

env_get() { grep -E "^[[:space:]]*$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '"'"'"' '; }
need_env() {
  local v
  v="$(env_get "$1")"
  [[ -n "$v" ]] || die "в $ENV_FILE не задан $1 (см. infra/queue-rust/deploy/env.contabo.additions.txt)"
  ok "$1 задан"
  echo "$v"
}

QUEUE_RUST_IMAGE="$(need_env QUEUE_RUST_IMAGE)"
QUEUE_RUST_INTERNAL_TOKEN="$(need_env QUEUE_RUST_INTERNAL_TOKEN)"
[[ "$QUEUE_RUST_INTERNAL_TOKEN" == *"<"* ]] && die "QUEUE_RUST_INTERNAL_TOKEN — заглушка; сгенерируйте openssl rand -hex 32"
[[ "$(env_get OQ_STORE)" == "pg" ]] || die "OQ_STORE в $ENV_FILE не pg — Rust и Node должны смотреть в одну базу"
[[ -n "$(env_get OQ_PG_URL)" ]] || die "в $ENV_FILE не задан OQ_PG_URL (роль oq_console)"
ok "OQ_STORE=pg и OQ_PG_URL заданы"
[[ -n "$(env_get QUEUE_RUST_URL)" ]] || die "в $ENV_FILE не задан QUEUE_RUST_URL=http://queue-rust:8798"
ok "QUEUE_RUST_URL=$(env_get QUEUE_RUST_URL)"

if [[ "$CHECK_ONLY" == "1" ]]; then
  echo "Проверки пройдены; изменения не вносились."
  exit 0
fi

cp -f "$DIR/$COMPOSE_OVERLAY" "$HR_DOCKER/$COMPOSE_OVERLAY"
ok "overlay скопирован в $HR_DOCKER/$COMPOSE_OVERLAY"

C="${COMPOSE_CMD:-/opt/hr-helper/infra/scripts/prod/contabo-compose.sh}"
run_compose() { (cd "$HR_DOCKER" && "$C" -f "$COMPOSE_BASE" -f "$COMPOSE_OVERLAY" "$@"); }

run_compose config -q
ok "compose config валиден"
run_compose up -d queue-rust
ok "queue-rust запущен"

for i in $(seq 1 30); do
  if run_compose exec -T queue-rust /usr/local/bin/queue-rust --healthcheck >/dev/null 2>&1; then
    ok "queue-rust healthy (healthz + база)"
    break
  fi
  [[ "$i" == "30" ]] && { run_compose logs --tail=40 queue-rust || true; die "queue-rust не стал healthy за 60 с"; }
  sleep 2
done

curl -fsS -X POST http://127.0.0.1:8797/api/oq/v1/rpc \
  -H "Authorization: Bearer ${OQ_TOKEN:-missing}" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"queue.ping"}' >/dev/null 2>&1 \
  && ok "queue.ping через /api/oq/v1/rpc" \
  || echo "внимание: queue.ping не проверился (нужен OQ_TOKEN и OQ_RUST_PROXY=rpc у ops-console)" >&2
echo "Готово. Дальше — шаги 5–6 docs/ops/queue-rust-prod.md."
