#!/usr/bin/env bash
# Ставит LaunchAgent конвейера tAIBE на Mac: служба живёт между перезапусками нитей и сессий Capy.
#   bash eval/conveyor/install-launchd.sh                 — цикл конвейера (com.taibe.conveyor)
#   bash eval/conveyor/install-launchd.sh --uninstall     — снять com.taibe.conveyor
#   bash eval/conveyor/install-launchd.sh merge-train     — мёрж-поезд (com.taibe.conveyor.merge-train), каждые 600 с
#   bash eval/conveyor/install-launchd.sh merge-train --uninstall — снять службу мёрж-поезда
# Служба мёрж-поезда ставится только явным параметром merge-train: без него её plist не создаётся.
# Ключ Capy берётся из окружения или Keychain (hr-helper-mcp / CAPY_API_KEY):
#   security add-generic-password -U -s hr-helper-mcp -a CAPY_API_KEY -w 'capy_…'
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
# Служба держит путь к себе в plist: из связанного worktree она остаётся на старом коммите и не получает влитых
# правок (card:GL-2, 30.12: конвейер из worktrees/feature/conveyor снова и снова брал перманентную карточку).
if gitdir="$(git -C "$HERE" rev-parse --git-dir 2>/dev/null)" && gitdir="$(cd "$HERE" && cd "$gitdir" && pwd -P)"; then
  common="$(cd "$HERE" && cd "$(git -C "$HERE" rev-parse --git-common-dir)" && pwd -P)"
  if [ "$gitdir" != "$common" ]; then
    echo "install-launchd: $HERE — связанный worktree; службу ставят из основного checkout" >&2
    exit 1
  fi
fi
SERVICE="conveyor"
UNINSTALL=0
for arg in "$@"; do
  case "$arg" in
    merge-train) SERVICE="merge-train" ;;
    --uninstall) UNINSTALL=1 ;;
    -h|--help)
      echo "usage: $0 [merge-train] [--uninstall]"
      exit 0
      ;;
    *)
      echo "install-launchd: неизвестный параметр $arg (usage: $0 [merge-train] [--uninstall])" >&2
      exit 2
      ;;
  esac
done
PY="$(command -v python3)"
STATE="$HOME/.local/state/taibe/conveyor"
mkdir -p "$STATE" "$HOME/Library/LaunchAgents"
if [ "$SERVICE" = "merge-train" ]; then
  LABEL="com.taibe.conveyor.merge-train"
  LOG="$STATE/merge-train.log"
else
  LABEL="com.taibe.conveyor"
  LOG="$STATE/conveyor.log"
fi
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

if [ "$UNINSTALL" = "1" ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "снят $PLIST"
  exit 0
fi

if [ "$SERVICE" = "merge-train" ]; then
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PY</string><string>-I</string><string>$HERE/conveyor.py</string><string>merge-train</string>
  </array>
  <key>WorkingDirectory</key><string>$HERE</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
else
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PY</string><string>-I</string><string>$HERE/conveyor.py</string><string>run</string>
  </array>
  <key>WorkingDirectory</key><string>$HERE</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
fi

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl enable "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "установлен $PLIST (корень $ROOT, лог $LOG)"
