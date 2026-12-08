#!/usr/bin/env bash
# Install or update the non-stop leaf dispatcher (`dispatch.py serve`) as a launchd agent of the owner's Mac.
#
#   bash infra/local-leaves/install.sh [<git ref>]        # default: the current HEAD of this checkout
#   bash infra/local-leaves/install.sh --uninstall
#
# The snapshot gets the file .repo with the path of the main checkout: `dispatch.py` of the snapshot (status, add,
# accept) finds the trees without LOCAL_LEAVES_REPO. LOCAL_LEAVES_LAUNCHCTL and LOCAL_LEAVES_POLL_S are for the test
# (`test_install.py`): a fake launchctl and no wait.
# The code is pinned: `git archive <sha>` of infra/local-leaves, infra/checks and the secret helper goes to
# ~/.local/share/taibe/local-leaves/<sha>; a branch switch in a worktree does not change the running code.
# `caffeinate -i` keeps the Mac from idle sleep while serve runs (non-stop). Log and state:
# ~/.local/state/taibe/local-leaves/. Spec: docs/specs/local-leaves.md.
set -euo pipefail

LABEL="com.taibe.local-leaves"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STATE="$HOME/.local/state/taibe/local-leaves"
DOMAIN="gui/$(id -u)"
LAUNCHCTL="${LOCAL_LEAVES_LAUNCHCTL:-launchctl}"
POLL_S="${LOCAL_LEAVES_POLL_S:-0.5}"
GONE_TRIES=60      # x POLL_S: 30 s for launchd to remove the old job after bootout
BOOT_TRIES=10

if [ "${1:-}" = "--uninstall" ]; then
  "$LAUNCHCTL" bootout "$DOMAIN/$LABEL" 2>/dev/null || true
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
printf '%s\n' "$MAIN" > "$DEST/.repo"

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

# bootout returns before launchd removes the job, and a bootstrap at once fails with 37 «Operation already in
# progress» (03.12, item taibe-c-leaves-install-0312: the old serve stopped, the new one did not start). Wait until
# the old job is gone, retry the bootstrap, and check that the job is loaded.
"$LAUNCHCTL" bootout "$DOMAIN/$LABEL" 2>/dev/null || true
i=0
while "$LAUNCHCTL" print "$DOMAIN/$LABEL" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge "$GONE_TRIES" ]; then
    echo "install: the old $LABEL is still in launchd after bootout; run the install again in a minute" >&2
    exit 1
  fi
  sleep "$POLL_S"
done
i=0
until "$LAUNCHCTL" bootstrap "$DOMAIN" "$PLIST"; do
  i=$((i + 1))
  if [ "$i" -ge "$BOOT_TRIES" ]; then
    echo "install: launchctl bootstrap failed $BOOT_TRIES times: $LABEL is not loaded, the dispatcher does not run" >&2
    exit 1
  fi
  sleep "$POLL_S"
done
if ! "$LAUNCHCTL" print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  echo "install: $LABEL is not in launchd after bootstrap; the dispatcher does not run" >&2
  exit 1
fi
echo "installed $LABEL at ${SHA:0:9}; status: python3 -I $DEST/infra/local-leaves/dispatch.py status"
