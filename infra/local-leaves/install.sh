#!/usr/bin/env bash
# Install or update the non-stop leaf dispatcher (`dispatch.py serve`) as a launchd agent of the owner's Mac.
#
#   bash infra/local-leaves/install.sh [<git ref>]        # default: the current HEAD of this checkout
#   bash infra/local-leaves/install.sh --uninstall
#
# The code is pinned: `git archive <sha>` of infra/local-leaves, infra/checks and the secret helper goes to
# ~/.local/share/taibe/local-leaves/<sha>; a branch switch in a worktree does not change the running code.
# `caffeinate -i` keeps the Mac from idle sleep while serve runs (non-stop). Log and state:
# ~/.local/state/taibe/local-leaves/. Spec: docs/specs/local-leaves.md.
set -euo pipefail

LABEL="com.taibe.local-leaves"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STATE="$HOME/.local/state/taibe/local-leaves"
DOMAIN="gui/$(id -u)"

if [ "${1:-}" = "--uninstall" ]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "removed $LABEL"
  exit 0
fi

REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
MAIN="$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)"
MAIN="$(dirname "$MAIN")"
SHA="$(git -C "$REPO" rev-parse "${1:-HEAD}^{commit}")"
DEST="$HOME/.local/share/taibe/local-leaves/$SHA"
PY="$(command -v python3)"

mkdir -p "$DEST" "$STATE" "$(dirname "$PLIST")"
git -C "$REPO" archive "$SHA" infra/local-leaves infra/checks infra/scripts/dev-ai/mcp-secret.sh | tar -x -C "$DEST"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string><string>-i</string>
    <string>$PY</string><string>-I</string><string>$DEST/infra/local-leaves/dispatch.py</string><string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LOCAL_LEAVES_REPO</key><string>$MAIN</string>
    <key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>$STATE/serve.log</string>
  <key>StandardErrorPath</key><string>$STATE/serve.log</string>
</dict>
</plist>
EOF

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "installed $LABEL at ${SHA:0:9}; status: python3 -I $DEST/infra/local-leaves/dispatch.py status"
