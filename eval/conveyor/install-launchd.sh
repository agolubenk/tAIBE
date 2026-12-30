#!/usr/bin/env bash
# Ставит LaunchAgent com.taibe.conveyor: цикл конвейера живёт между перезапусками нитей и сессий Capy.
# Ключ Capy берётся из окружения или Keychain (hr-helper-mcp / CAPY_API_KEY):
#   security add-generic-password -U -s hr-helper-mcp -a CAPY_API_KEY -w 'capy_…'
# Снять: launchctl bootout gui/$(id -u)/com.taibe.conveyor && rm ~/Library/LaunchAgents/com.taibe.conveyor.plist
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
PY="$(command -v python3)"
LABEL="com.taibe.conveyor"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STATE="$HOME/.local/state/taibe/conveyor"
LOG="$STATE/conveyor.log"
mkdir -p "$STATE" "$HOME/Library/LaunchAgents"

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

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "установлен $PLIST (корень $ROOT, лог $LOG)"
