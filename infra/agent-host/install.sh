#!/usr/bin/env bash
# Prepare a Debian/Ubuntu server for the agent bridge (OPS-82 phase 3):
#   - tmux;
#   - system user `agents` without access to the host's docker.sock;
#   - agents.slice with MemoryHigh/MemoryMax/MemorySwapMax/CPUQuota/TasksMax;
#   - agents-tmux.service: the team's tmux server inside the slice;
#   - ab-pty.service: the web terminal daemon on the WireGuard interface (wg0).
#
# Usage:
#   sudo bash infra/agent-host/install.sh [--profile 4g|8g] [--binary /path/to/ab-pty]
#   bash infra/agent-host/install.sh --dry-run [--profile 4g|8g]   # print rendered units, change nothing
#   sudo bash infra/agent-host/install.sh --check
#   sudo bash infra/agent-host/install.sh --uninstall
#
# Profiles (docs/integrations/agent-bridge/README.md, phase 3):
#   4g — 4 GB / 2 vCPU: MemoryHigh 2.8G, MemoryMax 3.2G, MemorySwapMax 512M, CPUQuota 150%, TasksMax 2048
#   8g — 8 GB / 4 vCPU: MemoryHigh 6G,   MemoryMax 6.8G, MemorySwapMax 1G,   CPUQuota 300%, TasksMax 4096
set -euo pipefail

PROFILE="8g"
BINARY=""
DRY_RUN=0
CHECK=0
UNINSTALL=0
ROOT="${AGENT_HOST_ROOT:-}"

AGENTS_USER="agents"
AGENTS_HOME="/home/agents"
UNIT_DIR="$ROOT/etc/systemd/system"
SECRET_HOST="/etc/ab-pty/jwt-secret"
SECRET_DIR="$ROOT/etc/ab-pty"
SECRET_FILE="$SECRET_DIR/jwt-secret"
BIN_PATH="/usr/local/bin/ab-pty"
STATE_HOST="/var/lib/ab-pty"
STATE_DIR="$ROOT$STATE_HOST"

usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --profile=*) PROFILE="${1#*=}"; shift ;;
    --binary) BINARY="${2:-}"; shift 2 ;;
    --binary=*) BINARY="${1#*=}"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --check) CHECK=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "install.sh: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$PROFILE" in
  4g) MEM_HIGH="2.8G"; MEM_MAX="3.2G"; MEM_SWAP_MAX="512M"; CPU_QUOTA="150%"; TASKS_MAX=2048 ;;
  8g) MEM_HIGH="6G";   MEM_MAX="6.8G"; MEM_SWAP_MAX="1G";   CPU_QUOTA="300%"; TASKS_MAX=4096 ;;
  *) echo "install.sh: unknown profile '$PROFILE' (use 4g or 8g)" >&2; exit 2 ;;
esac

render_slice() {
  cat <<EOF
[Unit]
Description=tAIBE agents slice (OPS-82 phase 3)

[Slice]
MemoryHigh=$MEM_HIGH
MemoryMax=$MEM_MAX
MemorySwapMax=$MEM_SWAP_MAX
CPUQuota=$CPU_QUOTA
TasksMax=$TASKS_MAX
EOF
}

render_tmux_unit() {
  cat <<EOF
[Unit]
Description=tAIBE agents tmux server (tmux -L agents, inside agents.slice)
After=network.target

[Service]
Type=simple
User=$AGENTS_USER
Group=$AGENTS_USER
Slice=agents.slice
Environment=HOME=$AGENTS_HOME
Environment=TERM=xterm-256color
Environment=CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1
WorkingDirectory=$AGENTS_HOME
# Keep the team's windows alive without a login session.
ExecStart=/bin/sh -c 'exec /usr/bin/tmux -L agents -f /dev/null new-session -s ops -n control /bin/bash -l'
# The tmux server is the one process that must survive an OOM; the children
# (claude, tsc) carry oom_score_adj +500 from /etc/profile.d/agents-oom.sh.
OOMScoreAdjust=-500
OOMPolicy=continue
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
}

render_abpty_unit() {
  cat <<EOF
[Unit]
Description=ab-pty web terminal for tmux roles (OPS-82 phase 2)
After=network-online.target agents-tmux.service wg-quick@wg0.service
Wants=agents-tmux.service
# WireGuard-only: the daemon binds the wg0 address (AB_PTY_HOST) and refuses
# any non-loopback address that is not assigned to a wg*/utun* interface.

[Service]
Type=simple
User=$AGENTS_USER
Group=$AGENTS_USER
Slice=agents.slice
Environment=AB_PTY_HOST=wg0
Environment=AB_PTY_PORT=8421
Environment=AB_PTY_TMUX=1
Environment=AB_PTY_TMUX_SOCKET=agents
Environment=AB_PTY_DATABASE=$STATE_HOST/sessions.db
Environment=AB_PTY_JWT_SECRET_FILE=$SECRET_HOST
Environment=HOME=$AGENTS_HOME
ExecStart=$BIN_PATH
Restart=on-failure
RestartSec=5
# Ab-pty keeps its tmux attach clients; OOM must take claude/tsc, not the
# tmux server or the daemon.
OOMScoreAdjust=-500
OOMPolicy=continue
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=false
ReadWritePaths=$STATE_HOST

[Install]
WantedBy=multi-user.target
EOF
}

render_profile_env() {
  cat <<EOF
# Written by infra/agent-host/install.sh — children of role shells (claude, tsc)
# get oom_score_adj +500 so the OOM killer takes them, not the tmux server.
if [ -n "\${TMUX:-}" ] && [ -w /proc/self/oom_score_adj ]; then
  echo 500 > /proc/self/oom_score_adj 2>/dev/null || true
fi
EOF
}

if [ "$DRY_RUN" = 1 ]; then
  echo "== /etc/systemd/system/agents.slice =="
  render_slice
  echo
  echo "== /etc/systemd/system/agents-tmux.service =="
  render_tmux_unit
  echo
  echo "== /etc/systemd/system/ab-pty.service =="
  render_abpty_unit
  echo
  echo "== /etc/profile.d/agents-oom.sh =="
  render_profile_env
  exit 0
fi

write_file() {
  local path="$1" mode="$2" owner="$3"
  mkdir -p "$(dirname "$path")"
  cat > "$path"
  chmod "$mode" "$path"
  if [ -n "$owner" ] && [ -z "$ROOT" ]; then
    chown "$owner" "$path"
  fi
}

in_docker_group() {
  command -v id >/dev/null 2>&1 || return 1
  case " $(id -nG "$AGENTS_USER" 2>/dev/null) " in
    *" docker "*) return 0 ;;
    *) return 1 ;;
  esac
}

if [ "$UNINSTALL" = 1 ]; then
  if command -v systemctl >/dev/null 2>&1 && [ -z "$ROOT" ]; then
    systemctl disable --now ab-pty.service agents-tmux.service 2>/dev/null || true
    rm -f "$UNIT_DIR/ab-pty.service" "$UNIT_DIR/agents-tmux.service" "$UNIT_DIR/agents.slice"
    systemctl daemon-reload
  else
    rm -f "$UNIT_DIR/ab-pty.service" "$UNIT_DIR/agents-tmux.service" "$UNIT_DIR/agents.slice"
  fi
  echo "removed agent-host units; user $AGENTS_USER and $SECRET_FILE kept (pass nothing to reuse)"
  exit 0
fi

if [ "$CHECK" = 1 ]; then
  rc=0
  for f in "$UNIT_DIR/agents.slice" "$UNIT_DIR/agents-tmux.service" "$UNIT_DIR/ab-pty.service"; do
    if [ ! -f "$f" ]; then echo "missing: $f" >&2; rc=1; fi
  done
  if [ -f "$UNIT_DIR/ab-pty.service" ] && ! grep -q 'AB_PTY_HOST=wg0' "$UNIT_DIR/ab-pty.service"; then
    echo "ab-pty.service does not bind wg0" >&2; rc=1
  fi
  if [ -f "$UNIT_DIR/agents-tmux.service" ] && ! grep -q 'Slice=agents.slice' "$UNIT_DIR/agents-tmux.service"; then
    echo "agents-tmux.service is not in agents.slice" >&2; rc=1
  fi
  if [ -z "$ROOT" ] && in_docker_group; then
    echo "user $AGENTS_USER is in the docker group — access to docker.sock must be removed" >&2; rc=1
  fi
  if [ ! -f "$SECRET_FILE" ]; then echo "missing: $SECRET_FILE" >&2; rc=1; fi
  if [ -z "$ROOT" ] && command -v systemctl >/dev/null 2>&1; then
    for u in agents-tmux.service ab-pty.service; do
      systemctl is-enabled "$u" >/dev/null 2>&1 || { echo "$u is not enabled" >&2; rc=1; }
      systemctl is-active "$u" >/dev/null 2>&1 || { echo "$u is not active" >&2; rc=1; }
    done
  fi
  if [ "$rc" = 0 ]; then echo "agent-host: ok"; fi
  exit "$rc"
fi

if [ -z "$ROOT" ] && [ "$(id -u)" != 0 ]; then
  echo "install.sh: must run as root (or use --dry-run)" >&2
  exit 1
fi

if [ -z "$ROOT" ]; then
  if ! command -v tmux >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y
    apt-get install -y --no-install-recommends tmux ca-certificates
  fi
  if ! id -u "$AGENTS_USER" >/dev/null 2>&1; then
    useradd --system --create-home --home-dir "$AGENTS_HOME" --shell /bin/bash "$AGENTS_USER"
  fi
  # The agents must not reach the host's docker.sock (the prod daemon).
  if in_docker_group; then
    gpasswd -d "$AGENTS_USER" docker >/dev/null
    echo "removed $AGENTS_USER from the docker group"
  fi
fi

mkdir -p "$STATE_DIR" "$SECRET_DIR"
if [ -z "$ROOT" ]; then
  chown "$AGENTS_USER:$AGENTS_USER" "$STATE_DIR"
  chmod 0750 "$STATE_DIR"
fi

if [ ! -f "$SECRET_FILE" ]; then
  umask 077
  head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$SECRET_FILE"
  chmod 0640 "$SECRET_FILE"
  if [ -z "$ROOT" ]; then chown "root:$AGENTS_USER" "$SECRET_FILE"; fi
  echo "generated $SECRET_FILE (JWT secret, 48 bytes hex)"
fi

mkdir -p "$UNIT_DIR" "$ROOT/etc/profile.d"
render_slice > "$UNIT_DIR/agents.slice"
render_tmux_unit > "$UNIT_DIR/agents-tmux.service"
render_abpty_unit > "$UNIT_DIR/ab-pty.service"
render_profile_env > "$ROOT/etc/profile.d/agents-oom.sh"

if [ -n "$BINARY" ] && [ -f "$BINARY" ]; then
  install -m 0755 "$BINARY" "$ROOT$BIN_PATH"
fi

if [ -z "$ROOT" ]; then
  systemctl daemon-reload
  systemctl enable --now agents.slice agents-tmux.service ab-pty.service
fi
echo "agent-host installed (profile $PROFILE)"
