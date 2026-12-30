#!/usr/bin/env bash
# OPS-140: start/restart пересобирает живой конфиг хаба из шаблона — устаревшая запись (t-boards с рабочим
# каталогом хоста и удалённым t-boards/app) не переживает перезапуск. Живой конфиг для другого хоста не
# переписывается: start идёт с прежним и предупреждает. MCP_HUB_KEEP_CONFIG=1 — живой конфиг не трогается.
# Боевые процессы и ~/.config/hr-helper-mcp-hub не трогаются: только временный каталог конфига.
#
#   bash infra/scripts/dev-ai/tests/mcp-hub-start-sync.test.sh   # ~1 с
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB_SH="$(cd "$HERE/.." && pwd)/mcp-hub.sh"
ROOT="$(cd "$HERE/../../../.." && pwd)"
# Обслуживаемая копия: из связанного worktree хаб собирает конфиг по основной папке репо (SERVE_ROOT в mcp-hub.sh).
SERVE_ROOT="$ROOT"
if [ -f "$ROOT/.git" ]; then
  main="$(sed -n 's|^gitdir: \(.*\)/\.git/worktrees/.*|\1|p' "$ROOT/.git" 2>/dev/null || true)"
  [ -n "$main" ] && [ -d "$main" ] && SERVE_ROOT="$main"
fi
TMP="$(mktemp -d "${TMPDIR:-/tmp}/mcp-hub-start-sync.XXXXXX")"
# TMPDIR на macOS кончается «/»: без приведения пути к нормальному «T//…» не совпадает с путём из render_config.
TMP="$(cd "$TMP" && pwd)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "mcp-hub-start-sync: $*" >&2; exit 1; }

mkdir -p "$TMP/config" "$TMP/host" "$TMP/other-host" "$TMP/logs" "$TMP/taibe" "$TMP/serena-home"
export MCP_HUB_CONFIG_DIR="$TMP/config" MCP_HUB_RUNTIME_DIR="$TMP/runtime" MCP_HUB_LOG_DIR="$TMP/logs"
export SERENA_TAIBE_PROJECT="$TMP/taibe" SERENA_HOME="$TMP/serena-home" SERENA_BIN=""
export TAIBE_HOST_ROOT="$TMP/host"

# start, но без настоящих сервисов: ensure_service и статус — заглушки; код возврата cmd_start — в $RC.
run_start() {
  RC=0
  bash -c '
    set +e
    source "$1"
    ensure_service() { :; }
    cmd_status() { :; }
    cmd_start
  ' _ "$HUB_SH" >"$TMP/start.out" 2>&1 || RC=$?
}

# Живой конфиг совпадает с шаблоном, собранным для хоста $TMP/host.
assert_synced() {
  python3 -I "$ROOT/infra/mcp-hub/render_config.py" render --template "$ROOT/infra/mcp-hub/mcp.json" \
    --connectors "$TMP/config/connectors.enabled" --host-root "$TMP/host" --serve-root "$SERVE_ROOT" >"$TMP/want.json"
  python3 - "$TMP/want.json" "$TMP/config/mcp.json" <<'PY' || fail "живой конфиг не из шаблона: $(cat "$TMP/start.out")"
import json, sys
want, live = (json.load(open(p, encoding="utf-8")) for p in sys.argv[1:3])
if want != live:
    raise SystemExit(1)
tb = live["mcpServers"]["t-boards"]
if tb["cwd"] != "${HR_HELPER_ROOT}":
    raise SystemExit(1)
if tb["args"] != ["${HR_HELPER_ROOT}/infra/scripts/dev-ai/mcp-t-boards.sh"]:
    raise SystemExit(1)
PY
}

# Устаревший живой конфиг: t-boards из HR-эпохи (рабочий каталог — хост, скрипт — удалённый t-boards/app)
# и сервер, которого в шаблоне нет.
cat >"$TMP/config/mcp.json" <<EOF
{"mcpServers": {
  "t-boards": {"command": "bash", "args": ["infra/scripts/dev-ai/mcp-t-boards.sh"], "cwd": "$TMP/host"},
  "stale": {"command": "true"}
}}
EOF
run_start
[ "$RC" = 0 ] || fail "start: код $RC: $(cat "$TMP/start.out")"
assert_synced
ok="start пересобрал живой конфиг из шаблона: t-boards снова из обслуживаемой копии, чужой записи нет"
echo "mcp-hub-start-sync: ok — $ok"

# Хост другой: sync отказывает — живой конфиг остаётся как был, start идёт с прежним и предупреждает.
cat >"$TMP/config/mcp.json" <<EOF
{"mcpServers": {"ai-council": {"env": {"TAIBE_HOST_ROOT": "$TMP/other-host"}}}}
EOF
before="$(cksum "$TMP/config/mcp.json")"
run_start
[ "$RC" = 0 ] || fail "start с живым конфигом другого хоста: код $RC: $(cat "$TMP/start.out")"
[ "$(cksum "$TMP/config/mcp.json")" = "$before" ] || fail "start переписал живой конфиг другого хоста"
grep -q "стартую с прежним" "$TMP/start.out" || fail "start не сказал, что конфиг не пересобран: $(cat "$TMP/start.out")"
echo "mcp-hub-start-sync: ok — живой конфиг другого хоста не переписан, start с прежним и предупреждением"

# MCP_HUB_KEEP_CONFIG=1 — живой конфиг не трогается.
cat >"$TMP/config/mcp.json" <<EOF
{"mcpServers": {"t-boards": {"command": "bash", "args": ["infra/scripts/dev-ai/mcp-t-boards.sh"], "cwd": "$TMP/host"}}}
EOF
before="$(cksum "$TMP/config/mcp.json")"
( export MCP_HUB_KEEP_CONFIG=1; run_start )
[ "$RC" = 0 ] || fail "start с MCP_HUB_KEEP_CONFIG=1: код $RC: $(cat "$TMP/start.out")"
[ "$(cksum "$TMP/config/mcp.json")" = "$before" ] || fail "MCP_HUB_KEEP_CONFIG=1: живой конфиг переписан"
echo "mcp-hub-start-sync: ok — MCP_HUB_KEEP_CONFIG=1 живой конфиг не трогает"

echo "mcp-hub-start-sync: ok"
