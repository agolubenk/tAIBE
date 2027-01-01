#!/usr/bin/env bash
# Issues a ready WireGuard config for one more device of the t-boards tunnel
# (wg0 from wg-setup.sh). The keypair and the preshared key are made here; the
# private key goes only to the output and is not kept on the VPS. The preshared
# key goes into both the server peer and the output, the same channel that
# already carries the private key.
# stdout carries the config alone, so it can go straight into a file on the Mac:
#   ssh root@VPS 'bash wg-issue.sh LABEL full' > ~/Downloads/t-boards-LABEL.conf
# (no ssh -t: a terminal would mix the log into the file). The log and a QR code
# for the phone app go to stderr.
# Usage: wg-issue.sh LABEL [internal|internet|split|full]  ·  wg-issue.sh --revoke LABEL
#   internal — доступ к ops, admin, queue и d4dev через туннель (как split); internet — выход в интернет
#   через VPS без доступа к ним: пир получает 0.0.0.0/0, но файрвол хоста его не пускает внутрь (OPS-85).
set -euo pipefail

WG_IF=wg0
WG_NET=10.77.0
WG_PORT=51820
CONF=/etc/wireguard/$WG_IF.conf
RULES=/etc/wireguard/t-boards-rules.sh
RESTRICTED=/etc/wireguard/t-boards-restricted
TB_ENV=/opt/t-boards/.env
FULL_DNS="1.1.1.1, 9.9.9.9"

exec 3>&1 1>&2
log() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() {
  log "СТОП: $*"
  exit 1
}

[ "$(id -u)" = 0 ] || die "нужен root"
revoke=""
if [ "${1:-}" = --revoke ]; then
  revoke=1
  shift
fi
label="${1:-}"
mode="${2:-split}"
[[ "$label" =~ ^[A-Za-z0-9._-]{1,32}$ ]] || die "имя устройства — латиница, цифры, . _ - (до 32)"
case "$mode" in
  internal | split) route=split ;;
  internet | full) route=full ;;
  *) die "режим — internal, internet, split или full, не «$mode»" ;;
esac
if [ "$route" = full ]; then
  grep -q "restricted_ips" "$RULES" 2>/dev/null ||
    die "правила $RULES старые (нет restricted_ips) — обновите wg-setup.sh, иначе доступ к ops/admin/queue/d4dev не закроется"
fi
[ -f "$CONF" ] && systemctl is-active --quiet "wg-quick@$WG_IF" || die "$WG_IF не поднят — сначала wg-setup.sh"

umask 077
# wg-setup.sh and wg-psk.sh take the same lock: one edit of wg0.conf at a time.
exec 9>"$CONF.lock"
flock -w 60 9 || die "$CONF занят другим скриптом дольше минуты"
tag="# $label ("
# The ban belongs to the peer address, not to the label (OPS-157), as in wg-setup.sh.
unrestrict() {
  [ -n "$1" ] && [ -f "$RESTRICTED" ] || return 0
  awk -v ip="$1" '$2 != ip' "$RESTRICTED" >"$RESTRICTED.tmp" && mv "$RESTRICTED.tmp" "$RESTRICTED"
}
has_label() { grep -qF -- "$tag" "$CONF"; }
apply() { wg syncconf "$WG_IF" <(wg-quick strip "$WG_IF"); }
# OPS-161: WG_MAC_SSH_FROM admits a tunnel address to the Mac's SSH, and the next
# device takes the address of a revoked one. Drops it from the list in .env:
# 0 — the line changed, 1 — the address is not there, 2 — .env was not written and
# stays as it was. Callers test the code, so set -e is off in here (OPS-164).
drop_ssh_from() {
  local ip="$1" line comment="" out="" t changed=""
  local -a tokens
  [ -r "$TB_ENV" ] || return 1
  line="$(sed -n 's/^WG_MAC_SSH_FROM=//p' "$TB_ENV" | tail -1 | tr -d '\r')"
  [ -n "$line" ] || return 1
  if [[ "$line" == *"#"* ]]; then
    comment=" #${line#*#}"
    line="${line%%#*}"
  fi
  line="${line//\"/}"
  line="${line//\'/}"
  read -r -a tokens <<<"$line"
  for t in "${tokens[@]}"; do
    if [ "$t" = "$ip" ]; then changed=1; else out="${out:+$out }$t"; fi
  done
  [ -n "$changed" ] || return 1
  tmp="$(mktemp "$TB_ENV.XXXXXX")" || return 2
  # cp -p first: the new file keeps the mode and the owner of .env.
  if cp -p "$TB_ENV" "$tmp" &&
    awk -v new="WG_MAC_SSH_FROM=$out$comment" '/^WG_MAC_SSH_FROM=/ { print new; next } { print }' "$TB_ENV" >"$tmp" &&
    mv -f "$tmp" "$TB_ENV"; then
    return 0
  fi
  rm -f "$tmp"
  return 2
}
# The chains are cleared before they are filled, so a rule that fails leaves a running
# tunnel without a part of its denials: say so and name the way to close it.
rules_failed() {
  local open=""
  if ip link show "$WG_IF" >/dev/null 2>&1; then
    open=". Туннель $WG_IF работает без части запретов: internet-устройства могут попасть на сервер. Закрыть до исправления: systemctl stop wg-quick@$WG_IF"
  fi
  die "правила туннеля не применились — строка СТОП выше называет правило${1:-}$open"
}
# Backups hold the server PrivateKey: only the newest three stay.
backup() {
  local old=("$CONF".bak-[0-9]*) last dst base n=0
  last="${old[${#old[@]}-1]}"
  # A re-run that changes nothing must not push the last real state out.
  [ -e "$last" ] && cmp -s "$CONF" "$last" && return 0
  dst="$CONF.bak-$(date +%Y%m%d-%H%M%S)"
  # The copy has to sort after every kept one, or the pruning below drops it first: an edit
  # within the same second, or after the clock went back, takes the newest name plus -01, -02.
  if [ -e "$last" ] && [[ ! "$dst" > "$last" ]]; then
    base="${last%-[0-9][0-9]}"
    [ "$base" = "$last" ] || n="${last##*-}"
    # Past -99 the next name would sort first and be pruned at once.
    [ $((10#$n)) -lt 99 ] || die "копии $CONF с одним временем дошли до -99 — проверьте часы (date) и лишние $CONF.bak-*"
    printf -v dst '%s-%02d' "$base" $((10#$n + 1))
  fi
  cp -a "$CONF" "$dst"
  old=("$CONF".bak-[0-9]*)
  [ "${#old[@]}" -le 3 ] || rm -f -- "${old[@]:0:${#old[@]}-3}"
}

if [ -n "$revoke" ]; then
  has_label || die "устройства «$label» нет в $CONF"
  revoked_ip="$(awk -v tag="$tag" '
    /^\[/ { found = 0 }
    index($0, tag) == 1 { found = 1 }
    found && $1 == "AllowedIPs" { split($3, a, "/"); print a[1]; exit }
  ' "$CONF")"
  backup
  peer_ip="$(awk -v tag="$tag" '
    $0 == "[Peer]" { want = 1; next }
    want { want = 0; if (index($0, tag) == 1) found = 1; next }
    found && /^\[/ { found = 0 }
    found && /^AllowedIPs = / { sub(/\/32$/, "", $3); print $3; exit }
  ' "$CONF")"
  # Drops the [Peer] block whose first line is the device comment.
  awk -v tag="$tag" '
    /^\[Peer\]$/ { held = $0; next }
    held != "" { if (index($0, tag) == 1) skip = 1; else print held; held = "" }
    skip && /^$/ { skip = 0; next }
    skip && /^\[/ { skip = 0 }
    !skip { print }
  ' "$CONF" >"$CONF.new"
  mv "$CONF.new" "$CONF"
  ! has_label || die "блок «$label» не удалился, $CONF не тронут сверх бэкапа"
  unrestrict "$revoked_ip"
  apply
  ssh_left=1
  [ -z "$peer_ip" ] || { ssh_left=0; drop_ssh_from "$peer_ip" || ssh_left=$?; }
  if [ "$ssh_left" = 0 ]; then
    # The SSH ACCEPT rules are written into $RULES by wg-setup.sh --rules from .env.
    # It takes the same lock, so let it have ours first.
    exec 9>&-
    setup="$(dirname "$0")/wg-setup.sh"
    [ -x "$setup" ] || die "ключ $label отозван, адрес $peer_ip убран из WG_MAC_SSH_FROM, но $setup не найден — правила не переписаны, запустите wg-setup.sh --rules"
    "$setup" --rules || die "ключ $label отозван, адрес $peer_ip убран из WG_MAC_SSH_FROM, но правила не переписаны — причина выше, затем wg-setup.sh --rules"
  else
    [ ! -x "$RULES" ] || "$RULES" up "$WG_IF" || rules_failed "; ключ $label уже отозван"
    [ "$ssh_left" = 1 ] || die "ключ $label отозван, но $TB_ENV не записался (место на диске?): адрес $peer_ip остался в WG_MAC_SSH_FROM, и следующее устройство с ним получит SSH к Mac. Уберите адрес и запустите wg-setup.sh --rules"
  fi
  log "устройство $label отозвано, туннель с его ключом больше не пускает"
  exit 0
fi

has_label && die "устройство «$label» уже есть — другое имя или сначала --revoke $label"
public_ip="$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')"
[ -n "$public_ip" ] || die "не нашёл публичный IP"

last="$({ grep -E "^AllowedIPs = $WG_NET\.[0-9]+/32" "$CONF" || true; } | sed -E 's|.*\.([0-9]+)/32|\1|' | sort -n | tail -1)"
next=$((${last:-1} + 1))
[ "$next" -le 254 ] || die "в $WG_NET.0/24 кончились адреса"
peer_ip="$WG_NET.$next"

private="$(wg genkey)"
public="$(printf '%s' "$private" | wg pubkey)"
psk="$(wg genpsk)"
backup
printf '\n[Peer]\n# %s (%s)\nPublicKey = %s\nPresharedKey = %s\nAllowedIPs = %s/32\n' \
  "$label" "$mode" "$public" "$psk" "$peer_ip" >>"$CONF"
# full-tunnel пиры (internet и full, OPS-85) не пускаются к внутренним сервисам хоста — список читает t-boards-rules.sh.
unrestrict "$peer_ip"
if [ "$route" = full ]; then
  printf '%s %s\n' "$label" "$peer_ip" >>"$RESTRICTED"
  chmod 0600 "$RESTRICTED"
fi
# Сначала правила (DROP для internet-пира), потом живой пир: иначе окно без запрета.
[ ! -x "$RULES" ] || "$RULES" up "$WG_IF" || rules_failed "; отзыв: wg-issue.sh --revoke $label"
apply
wg show "$WG_IF" peers | grep -qxF "$public" || die "пир не появился в $WG_IF; отзыв: wg-issue.sh --revoke $label"
wg show "$WG_IF" preshared-keys | awk -v k="$public" '$1 == k && $2 != "(none)" { found = 1 } END { exit !found }' ||
  die "у пира в $WG_IF нет PresharedKey; отзыв: wg-issue.sh --revoke $label"

if [ "$route" = full ]; then
  allowed="0.0.0.0/0, ::/0"
  dns="DNS = $FULL_DNS"$'\n'
else
  allowed="$WG_NET.0/24"
  dns=""
fi
# MTU 1380, as on the Mac since OPS-012: room for paths narrower than 1500.
conf="[Interface]
PrivateKey = $private
Address = $peer_ip/32
MTU = 1380
${dns}
[Peer]
PublicKey = $(wg show "$WG_IF" public-key)
PresharedKey = $psk
Endpoint = $public_ip:$WG_PORT
AllowedIPs = $allowed
PersistentKeepalive = 25"
unset private psk
printf '%s\n' "$conf" >&3
log "устройство $label ($mode): $peer_ip, конфиг выведен"

if ! command -v qrencode >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq qrencode >/dev/null 2>&1 || true
fi
if command -v qrencode >/dev/null 2>&1; then
  log "QR для телефона (WireGuard → + → Сканировать QR-код):"
  qrencode -t ansiutf8 <<<"$conf"
else
  log "qrencode не поставился — QR не будет, файл конфига готов"
fi
unset conf
log "Mac: WireGuard → Импорт туннелей из файла. Проверка: ping $WG_NET.1; в full внешний IP станет $public_ip"
log "Отзыв: bash $0 --revoke $label"
