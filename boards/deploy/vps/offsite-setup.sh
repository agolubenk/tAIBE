#!/usr/bin/env bash
# OPS-173: копия досок уезжает с VPS без WireGuard.
# Ставит на VPS раз в суточное шифрование дампа ключом Mac и учётную запись,
# которая отдаёт зашифрованный каталог только на чтение (rrsync -ro, без
# оболочки). Образец — infra/scripts/prod/backup-offsite-setup.sh в HR_Helper-v2.
#
# Usage: offsite-setup.sh <age1… открытый ключ Mac> ["ssh-ed25519 AAAA… ключ Mac"]
#
# На Mac ключи делают так (печатают обе открытые половины):
#   boards/deploy/vps/mac/backup-agent.sh key
# Первый запуск — с обоими ключами; повторный — хотя бы с age-ключом.
set -euo pipefail

ROOT="${TB_ROOT:-/opt/t-boards}"
DIR="${TB_OFFSITE_DIR:-$ROOT/offsite}"
RECIPIENT_FILE="${TB_OFFSITE_RECIPIENT_FILE:-$ROOT/offsite-recipient}"
ACCOUNT="${TB_OFFSITE_USER:-tb-offsite}"
HOME_DIR="${TB_OFFSITE_HOME:-/home/$ACCOUNT}"
UNIT_DIR="${TB_SYSTEMD_DIR:-/etc/systemd/system}"
HERE="$(cd "$(dirname "$0")" && pwd)"

log() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() {
  log "СТОП: $*"
  exit 1
}

[ "$(id -u)" = 0 ] || die "нужен root"

recipient="${1:-}"
if [ -z "$recipient" ]; then
  read -r -p "Открытый ключ age с Mac (age1…): " recipient </dev/tty
fi
case "$recipient" in age1*) ;; *) die "это не ключ age (ждём age1…)" ;; esac
ssh_key="${2:-}"

command -v rsync >/dev/null 2>&1 || die "нет rsync (apt-get install -y rsync)"
rrsync=""
for candidate in /usr/lib/rsync/rrsync /usr/bin/rrsync /usr/share/doc/rsync/scripts/rrsync; do
  [ -f "$candidate" ] || continue
  if [ ! -x "$candidate" ]; then
    install -d -m 0755 /usr/local/lib/tb-rrsync
    install -m 0755 "$candidate" /usr/local/lib/tb-rrsync/rrsync
    candidate=/usr/local/lib/tb-rrsync/rrsync
  fi
  rrsync="$candidate"
  break
done
[ -n "$rrsync" ] || die "в пакете rsync нет rrsync (нужен rsync 3.2+)"

if ! command -v age >/dev/null 2>&1; then
  log "ставлю age"
  DEBIAN_FRONTEND=noninteractive apt-get install -y age >/dev/null || die "age не установился"
fi

install -d -m 0755 "$ROOT"
umask 077
printf '%s\n' "$recipient" >"$RECIPIENT_FILE"
chmod 0600 "$RECIPIENT_FILE"
umask 022

id "$ACCOUNT" >/dev/null 2>&1 ||
  useradd --system --home-dir "$HOME_DIR" --create-home --shell /usr/sbin/nologin "$ACCOUNT"
install -d -m 0700 -o "$ACCOUNT" -g "$ACCOUNT" "$HOME_DIR/.ssh"
install -d -m 0750 -o root -g "$ACCOUNT" "$DIR"

# Строка authorized_keys для ключа Mac: без оболочки, pty и переадресаций,
# единственная команда — rrsync -ro по зашифрованному каталогу.
authorized_key_line() { # rrsync путь_к_каталогу "ssh-ed25519 AAAA…"
  printf 'restrict,command="%s -ro %s" %s t-boards-offsite\n' "$1" "$2" "$3"
}

if [ -z "$ssh_key" ]; then
  log "ключ Mac не передан — authorized_keys не меняю"
else
  read -r type blob _ <<<"$ssh_key"
  [ "$type" = "ssh-ed25519" ] || die "это не ключ ssh-ed25519"
  keys="$HOME_DIR/.ssh/authorized_keys"
  touch "$keys"
  chown "$ACCOUNT:$ACCOUNT" "$keys"
  chmod 0600 "$keys"
  if grep -qF "$blob" "$keys"; then
    log "ключ Mac уже в $keys"
  else
    authorized_key_line "$rrsync" "$DIR" "$type $blob" >>"$keys"
    log "ключ Mac добавлен: только rrsync -ro $DIR"
  fi
fi

install -m 0644 "$HERE/offsite-encrypt.sh" "$ROOT/offsite-encrypt.sh"
cat >"$UNIT_DIR/tb-offsite-encrypt.service" <<EOF
[Unit]
Description=t-boards: шифрованный дамп для забора снаружи (OPS-173)

[Service]
Type=oneshot
ExecStart=/bin/sh $ROOT/offsite-encrypt.sh
EOF
cat >"$UNIT_DIR/tb-offsite-encrypt.timer" <<EOF
[Unit]
Description=t-boards: шифровать дамп раз в сутки (OPS-173)

[Timer]
OnCalendar=*-*-* 03:30:00 UTC
Persistent=true
RandomizedDelaySec=900

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now tb-offsite-encrypt.timer
systemctl start tb-offsite-encrypt.service || die "первое шифрование не прошло: journalctl -u tb-offsite-encrypt"

log "таймер: $(systemctl is-active tb-offsite-encrypt.timer)"
log "каталог забора: $DIR (чтение: $ACCOUNT через $rrsync -ro)"
[ -s "$DIR/latest.dump.age" ] && log "последний дамп: $(stat -c '%y %s байт' "$DIR/latest.dump.age")"
log "дальше на Mac: backup-agent.sh install, затем backup-key.sh --revoke (старый ключ root@WireGuard)"
