#!/usr/bin/env bash
# WireGuard on the VPS for t-boards (scheme A, R-006). Each device is a peer in
# one of two modes:
#   split — only 10.77.0.0/24 goes through the VPS (t-boards and nothing else);
#   full  — all traffic goes through the VPS and leaves to the internet from
#           its address, like an ordinary VPN.
# t-boards is reachable only through the tunnel in both modes; the product's
# public sites stay as they are and need no VPN.
# Idempotent: the first run creates wg0, later runs add a peer and upgrade the
# firewall rules of an older wg0. A new peer gets a preshared key, printed once
# with its config block; a peer that is already there keeps what it has.
# Usage: wg-setup.sh [PEER_PUBLIC_KEY [LABEL [split|full]]]   (asks for the key when omitted)
#        wg-setup.sh --rules   only rewrite and apply the firewall rules (no device key)
# SSH to the Mac from a phone (OPS-82): WG_MAC_SSH_FROM in /opt/t-boards/.env lists the
# tunnel addresses (space-separated) that may open TCP 22 on the Mac's tunnel address
# (CLAUDE_MEM_WORKER_HOST, 10.77.0.2 by default). Nothing else between devices is opened.
set -euo pipefail

WG_IF=wg0
WG_NET=10.77.0
WG_PORT=51820
TLS_PORT=8443
CONF=/etc/wireguard/$WG_IF.conf
RULES=/etc/wireguard/t-boards-rules.sh
RESTRICTED=/etc/wireguard/t-boards-restricted
SYSCTL=/etc/sysctl.d/99-t-boards-wg.conf
TB_ENV=/opt/t-boards/.env
# Bridge and app address of the t-boards compose network (compose.yml, networks.tb).
TB_BRIDGE=br-tboards
TB_APP_IP=10.78.0.2
FULL_DNS="1.1.1.1, 9.9.9.9"

log() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() {
  log "СТОП: $*"
  exit 1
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
# Список internet-профилей (OPS-85): метка и адрес пира, которого не пускают внутрь.
# Запрет привязан к адресу пира, а не к метке (OPS-157).
set_restricted() {
  local l="$1" ip="$2" on="${3:-}"
  [ ! -f "$RESTRICTED" ] || { awk -v ip="$ip" '$2 != ip' "$RESTRICTED" >"$RESTRICTED.tmp" && mv "$RESTRICTED.tmp" "$RESTRICTED"; }
  [ -z "$on" ] || printf '%s %s\n' "$l" "$ip" >>"$RESTRICTED"
  [ ! -f "$RESTRICTED" ] || chmod 0600 "$RESTRICTED"
}

[ "$(id -u)" = 0 ] || die "нужен root"

rules_only=0
if [ "${1:-}" = --rules ]; then
  rules_only=1
  set --
fi
peer_pub="${1:-}"
label="${2:-mac}"
mode="${3:-split}"
case "$mode" in
  internal | split) route=split ;;
  internet | full) route=full ;;
  *) die "режим — internal, internet, split или full, не «$mode»" ;;
esac
[[ "$label" =~ ^[A-Za-z0-9._-]{1,32}$ ]] || die "имя устройства — латиница, цифры, . _ -"
if [ "$rules_only" = 0 ]; then
  if [ -z "$peer_pub" ]; then
    read -r -p "Публичный ключ устройства (приложение WireGuard → Public key): " peer_pub </dev/tty
  fi
  peer_pub="$(printf '%s' "$peer_pub" | tr -d '[:space:]')"
  [[ "$peer_pub" =~ ^[A-Za-z0-9+/]{43}=$ ]] || die "это не публичный ключ WireGuard"
fi

if [ "$rules_only" = 0 ] && ! command -v wg >/dev/null 2>&1; then
  command -v apt-get >/dev/null 2>&1 || die "нет apt-get — поставьте wireguard-tools вручную"
  log "ставлю wireguard-tools"
  apt-get update -qq 2>&1 | tail -2
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq wireguard-tools 2>&1 | tail -2
fi

# Not $route: that holds the profile's mode (split|full) for the output below.
default_route="$(ip -4 route get 1.1.1.1)"
public_ip="$(awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}' <<<"$default_route")"
ext_if="$(awk '{for (i = 1; i < NF; i++) if ($i == "dev") print $(i + 1)}' <<<"$default_route")"
if [ -z "$public_ip" ] || [ -z "$ext_if" ]; then die "не нашёл публичный IP и внешний интерфейс"; fi
log "внешний интерфейс $ext_if, адрес $public_ip"

# The app reads the Mac's claude-mem proxy through the tunnel; install.sh keeps
# its address in .env. Only that proxy may answer a container: every container
# on the VPS leaves the tunnel as 10.77.0.1, so a wider rule would hand all of
# them the Mac's other services.
mem_host="" mem_port=""
if [ -r "$TB_ENV" ]; then
  mem_host="$(sed -n 's/^CLAUDE_MEM_WORKER_HOST=//p' "$TB_ENV" | tail -1)"
  mem_port="$(sed -n 's/^CLAUDE_MEM_WORKER_PORT=//p' "$TB_ENV" | tail -1)"
fi
: "${mem_host:=$WG_NET.2}" "${mem_port:=37702}"
if ! [[ "${mem_host#"$WG_NET".}" =~ ^[0-9]{1,3}$ && "$mem_port" =~ ^[0-9]{1,5}$ ]]; then
  log "память $mem_host:$mem_port — не адрес туннеля, беру $WG_NET.2:37702"
  mem_host=$WG_NET.2 mem_port=37702
fi

# Phones that may reach the Mac's SSH (the owner's view of the agent sessions, tmux over SSH).
# Both directions are listed: the reply is wg0 → wg0 too, and the chain drops that by default.
# The VPS host itself (10.77.0.1, OUTPUT) is shut out of the Mac's SSH while it is open to a phone.
ssh_from="" ssh_rules="" ssh_out="" ssh_line=""
[ ! -r "$TB_ENV" ] || ssh_line="$(sed -n 's/^WG_MAC_SSH_FROM=//p' "$TB_ENV" | tail -1)"
ssh_from="$(printf '%s' "${ssh_line%%#*}" | tr -d "\"'\r" | tr ' \t' '\n\n' | grep -E . | sort -u || true)"
for ip in $ssh_from; do
  n="${ip#"$WG_NET".}"
  if ! [[ "$n" =~ ^[0-9]{1,3}$ ]] || [ "$n" -lt 2 ] || [ "$n" -gt 254 ] || [ "$ip" = "$mem_host" ]; then
    log "WG_MAC_SSH_FROM: $ip — не адрес устройства в $WG_NET.0/24, пропускаю"
    continue
  fi
  ssh_rules+="  ipt -A \"\$CHAIN\" -i \"\$wg_if\" -o \"\$wg_if\" -s $ip -d $mem_host -p tcp --dport 22 -j ACCEPT"$'\n'
  ssh_rules+="  ipt -A \"\$CHAIN\" -i \"\$wg_if\" -o \"\$wg_if\" -s $mem_host -d $ip -p tcp --sport 22 -m conntrack --ctstate ESTABLISHED -j ACCEPT"$'\n'
  log "SSH к Mac ($mem_host:22) с $ip"
done
if [ -n "$ssh_rules" ]; then
  ssh_out="  ipt -A \"\$CHAIN-OUT\" -o \"\$wg_if\" -d $mem_host -p tcp --dport 22 -j DROP"$'\n'
elif [ -n "$ssh_line" ]; then
  log "WG_MAC_SSH_FROM задан, но адресов устройств в нём нет — SSH к Mac закрыт"
fi

# Firewall rules live in one script that wg-quick runs on up and down, so an
# upgrade rewrites them in one place.
# - 443 to the tunnel address goes to the t-boards TLS terminator. Only that
#   address: in full mode the device reaches the product's public sites on the
#   same VPS through the tunnel, and they must keep landing on the edge nginx.
# - Full-tunnel devices leave through the external interface (NAT). The tunnel
#   may forward only there and to the product's published ports (Docker DNAT,
#   the same reach the internet has): its internal networks stay out of reach.
#   Containers may not open connections into the tunnel, except the t-boards
#   app (bridge and address fixed in compose.yml) to the claude-mem proxy; the
#   proxy's replies are the one way back in, and only to the app. The VPS host
#   and host-network containers do not pass FORWARD: OUTPUT shuts the proxy to them.
#   The forwarding rules sit in their own chain, rebuilt in order on every up.
# - Nothing from outside may address the tunnel network directly.
write_rules() {
  local tmp
  tmp="$(mktemp "$RULES.XXXXXX")"
  cat >"$tmp" <<EOF
#!/usr/bin/env bash
# Written by wg-setup.sh. Usage: $RULES up|down $WG_IF
set -u
action="\$1"
wg_if="\${2:-$WG_IF}"
ext_if=$ext_if
CHAIN=TB-WG
RESTRICTED_FILE=$RESTRICTED
restricted_ips() {
  [ -r "\$RESTRICTED_FILE" ] || return 0
  while read -r _label ip; do
    case "\$ip" in
      10.77.0.[0-9] | 10.77.0.[0-9][0-9] | 10.77.0.1[0-9][0-9] | 10.77.0.2[0-4][0-9] | 10.77.0.25[0-4]) printf '%s\n' "\$ip" ;;
    esac
  done < "\$RESTRICTED_FILE"
}
failed=""
# up: сбой правила копится и даёт ненулевой код выхода; down отсутствующим правилам рад.
ipt() {
  iptables -w 10 "\$@" && return 0
  if [ "\$action" = up ]; then
    printf 'СТОП: правило не добавилось: iptables %s\n' "\$*" >&2
    failed=1
  fi
  return 1
}
chain() {
  iptables -w 10 -N "\$1" 2>/dev/null || ipt -F "\$1" || true
}
rule() {
  if [ "\$action" = up ]; then
    iptables -w 10 "\$@" -C "\${spec[@]}" 2>/dev/null || ipt "\$@" -I "\${spec[@]}"
  else
    while iptables -w 10 "\$@" -D "\${spec[@]}" 2>/dev/null; do :; done
  fi
}
spec=(PREROUTING -i "\$wg_if" -d $WG_NET.1 -p tcp --dport 443 -j REDIRECT --to-ports $TLS_PORT)
rule -t nat
spec=(POSTROUTING -s $WG_NET.0/24 -o "\$ext_if" -j MASQUERADE)
rule -t nat
spec=(INPUT -i "\$ext_if" -d $WG_NET.0/24 -j DROP)
rule -t filter

if [ "\$action" = up ]; then
  chain "\$CHAIN"
  ipt -A "\$CHAIN" -i "\$wg_if" -o "\$ext_if" -j ACCEPT
  # internet-профили (OPS-85): выход в интернет есть, доступа к внутренним сервисам и хосту нет.
  while read -r _rip; do
    [ -n "\$_rip" ] && ipt -A "\$CHAIN" -i "\$wg_if" -s "\$_rip" -j DROP
  done < <(restricted_ips)
  ipt -A "\$CHAIN" -i "\$ext_if" -o "\$wg_if" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  ipt -A "\$CHAIN" -i $TB_BRIDGE -o "\$wg_if" -s $TB_APP_IP -d $mem_host -p tcp --dport $mem_port -m conntrack --ctstate NEW -j RETURN
${ssh_rules}  ipt -A "\$CHAIN" -o "\$wg_if" -m conntrack ! --ctstate RELATED,ESTABLISHED -j DROP
  ipt -A "\$CHAIN" -i "\$wg_if" -o $TB_BRIDGE -d $TB_APP_IP -s $mem_host -p tcp --sport $mem_port -m conntrack --ctstate ESTABLISHED -j RETURN
  ipt -A "\$CHAIN" -i "\$wg_if" -m conntrack --ctstate DNAT -j RETURN
  ipt -A "\$CHAIN" -i "\$wg_if" -j DROP
  # Its own chain too: a changed memory address must not leave the old rule.
  chain "\$CHAIN-OUT"
  ipt -A "\$CHAIN-OUT" -o "\$wg_if" -d $mem_host -p tcp --dport $mem_port -j DROP
${ssh_out}
  # internet-профили не пускают на этот хост: ни на 10.77.0.1, ни на опубликованные порты edge-nginx.
  chain "\$CHAIN-IN"
  while read -r _rip; do
    [ -n "\$_rip" ] && ipt -A "\$CHAIN-IN" -i "\$wg_if" -s "\$_rip" -j DROP
  done < <(restricted_ips)
fi
spec=(FORWARD -j "\$CHAIN")
rule -t filter
spec=(OUTPUT -j "\$CHAIN-OUT")
rule -t filter
spec=(INPUT -j "\$CHAIN-IN")
rule -t filter
# Docker evaluates DOCKER-USER before its own rules, also after it restarts. When wg0 comes
# up first (boot), the chain is made here: Docker keeps it and jumps to it ahead of its accepts.
# down leaves the chain itself, it belongs to Docker.
if [ "\$action" = up ]; then
  iptables -w 10 -N DOCKER-USER 2>/dev/null || true
fi
spec=(DOCKER-USER -j "\$CHAIN")
rule -t filter
if [ "\$action" = up ]; then
  sysctl -q -w net.ipv4.ip_forward=1
else
  iptables -w 10 -F "\$CHAIN" 2>/dev/null && iptables -w 10 -X "\$CHAIN" 2>/dev/null
  iptables -w 10 -F "\$CHAIN-OUT" 2>/dev/null && iptables -w 10 -X "\$CHAIN-OUT" 2>/dev/null
  iptables -w 10 -F "\$CHAIN-IN" 2>/dev/null && iptables -w 10 -X "\$CHAIN-IN" 2>/dev/null
fi
[ -z "\$failed" ] || exit 1
exit 0
EOF
  chmod 0755 "$tmp"
  mv "$tmp" "$RULES"
}

umask 077
mkdir -p /etc/wireguard
# wg-issue.sh and wg-psk.sh take the same lock: one edit of wg0.conf at a time.
exec 9>"$CONF.lock"
flock -w 60 9 || die "$CONF занят другим скриптом дольше минуты"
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
write_rules
printf 'net.ipv4.ip_forward = 1\n' >"$SYSCTL"
if [ "$rules_only" = 1 ]; then
  [ -f "$CONF" ] || die "нет $CONF — сначала wg-setup.sh с ключом устройства"
  ip link show "$WG_IF" >/dev/null 2>&1 || die "$WG_IF не поднят — правила применятся при его старте"
  "$RULES" up "$WG_IF" || rules_failed
  log "правила применены: SSH к Mac — $(printf '%s' "$ssh_rules" | grep -c -- '--dport 22' || true) устройств"
  exit 0
fi

if [ ! -f "$CONF" ]; then
  if grep -q " $WG_NET\." <<<"$(ip -4 -o addr show)" ||
    grep -q "^$WG_NET\." <<<"$(ip -4 route show)"; then
    die "сеть $WG_NET.0/24 уже занята на VPS — нужна другая подсеть"
  fi
  log "создаю $CONF"
  private="$(wg genkey)"
  cat >"$CONF" <<EOF
[Interface]
Address = $WG_NET.1/24
ListenPort = $WG_PORT
PrivateKey = $private
PostUp = $RULES up %i
PostDown = $RULES down %i
EOF
  unset private
else
  backup
  if ! grep -q "^PostUp = $RULES up %i\$" "$CONF"; then
    # wg0 from the first kit: its 443 redirect matched any destination.
    log "обновляю правила $CONF"
    iptables -w 10 -t nat -D PREROUTING -i "$WG_IF" -p tcp --dport 443 -j REDIRECT --to-ports "$TLS_PORT" 2>/dev/null || true
    sed -i -e '/^PostUp = /d' -e '/^PostDown = /d' -e '/^# The edge nginx of the product owns/d' \
      -e '/^# goes to the t-boards TLS terminator/d' "$CONF"
    sed -i "/^PrivateKey = /a PostUp = $RULES up %i\nPostDown = $RULES down %i" "$CONF"
  fi
fi

psk=""
if grep -q "^PublicKey = $peer_pub\$" "$CONF"; then
  peer_ip="$(awk -v k="$peer_pub" '$1 == "PublicKey" && $3 == k {found = 1} found && $1 == "AllowedIPs" {split($3, a, "/"); print a[1]; exit}' "$CONF")"
  log "устройство уже есть: $peer_ip"
  # Имя устройства — то, что записано в wg0.conf: по нему устройство отзывают (OPS-157).
  conf_label="$(awk -v k="$peer_pub" '/^\[/ {name = ""} /^# / {name = $2} $1 == "PublicKey" && $3 == k {print name; exit}' "$CONF")"
  if [ -n "$conf_label" ] && [ "$conf_label" != "$label" ]; then
    log "имя «$label» не применено: в $CONF устройство записано как «$conf_label»"
    label="$conf_label"
  fi
  # Повторный запуск с тем же ключом тоже приводит запрет в соответствие с режимом.
  set_restricted "$label" "$peer_ip" "$([ "$route" = full ] && echo 1)"
  # A key added here would cut off a device that does not have it yet; wg-psk.sh changes it.
  if awk -v k="$peer_pub" '/^\[/ {found = 0} $1 == "PublicKey" {found = ($3 == k)} found && $1 == "PresharedKey" {exit 1}' "$CONF"; then
    log "PresharedKey у устройства нет. Добавить: ssh -t root@<VPS> 'bash /opt/t-boards/wg-psk.sh $peer_ip' (ввод ключа скрыт)"
    log "и та же строка PresharedKey = <ключ> в туннеле на устройстве (README, wg-psk.sh)"
  else
    log "PresharedKey у устройства уже есть: строку PresharedKey на устройстве не трогайте"
  fi
else
  grep -qF "# $label (" "$CONF" && die "устройство «$label» уже есть — другое имя или сначала wg-issue.sh --revoke $label"
  last="$({ grep -E "^AllowedIPs = $WG_NET\.[0-9]+/32" "$CONF" || true; } | sed -E 's|.*\.([0-9]+)/32|\1|' | sort -n | tail -1)"
  next=$((${last:-1} + 1))
  [ "$next" -le 254 ] || die "в $WG_NET.0/24 кончились адреса"
  peer_ip="$WG_NET.$next"
  psk="$(wg genpsk)"
  printf '\n[Peer]\n# %s (%s)\nPublicKey = %s\nPresharedKey = %s\nAllowedIPs = %s/32\n' \
    "$label" "$mode" "$peer_pub" "$psk" "$peer_ip" >>"$CONF"
  set_restricted "$label" "$peer_ip" "$([ "$route" = full ] && echo 1)"
  log "добавлено устройство $label ($mode): $peer_ip"
fi

if grep -q "Status: active" <<<"$(ufw status 2>/dev/null || true)"; then
  ufw allow "$WG_PORT/udp" >/dev/null
  ufw allow in on "$WG_IF" >/dev/null
  log "ufw: открыт $WG_PORT/udp и вход через $WG_IF"
else
  log "ufw не активен; политика INPUT: $(iptables -w 10 -S INPUT 2>&1 | head -1)"
fi

systemctl enable "wg-quick@$WG_IF" >/dev/null 2>&1
# Правила ставятся до подъёма wg0: PostUp с ненулевым кодом не даст wg0 подняться,
# и туннель без запретов (недобавленный DROP) лучше не поднимать вовсе.
"$RULES" up "$WG_IF" || rules_failed
if systemctl is-active --quiet "wg-quick@$WG_IF"; then
  wg syncconf "$WG_IF" <(wg-quick strip "$WG_IF")
else
  systemctl start "wg-quick@$WG_IF"
fi

grep -q " $WG_NET.1/" <<<"$(ip -4 -o addr show "$WG_IF")" ||
  die "$WG_IF не поднялся: systemctl status wg-quick@$WG_IF"
iptables -w 10 -t nat -C PREROUTING -i "$WG_IF" -d "$WG_NET.1" -p tcp --dport 443 -j REDIRECT --to-ports "$TLS_PORT" ||
  die "нет правила 443 → $TLS_PORT на $WG_IF"
iptables -w 10 -t nat -C POSTROUTING -s "$WG_NET.0/24" -o "$ext_if" -j MASQUERADE || die "нет NAT для туннеля"
iptables -w 10 -C FORWARD -j TB-WG || die "нет цепочки правил TB-WG в FORWARD"
iptables -w 10 -C OUTPUT -j TB-WG-OUT || die "нет цепочки правил TB-WG-OUT в OUTPUT"
iptables -w 10 -C INPUT -j TB-WG-IN || die "нет цепочки правил TB-WG-IN в INPUT"
iptables -w 10 -C TB-WG -i "$WG_IF" -j DROP || die "нет запрета по умолчанию в TB-WG"
[ "$(sysctl -n net.ipv4.ip_forward)" = 1 ] || die "ip_forward выключен"
if [ -n "$psk" ]; then
  wg show "$WG_IF" preshared-keys | awk -v k="$peer_pub" '$1 == k && $2 != "(none)" { found = 1 } END { exit !found }' ||
    die "у нового пира в $WG_IF нет PresharedKey"
fi

if [ "$route" = full ]; then
  allowed="0.0.0.0/0, ::/0"
  dns="DNS = $FULL_DNS"
else
  allowed="$WG_NET.0/24"
  dns=""
fi
vps_pub="$(wg show "$WG_IF" public-key)"
psk_line=""
[ -z "$psk" ] || psk_line="PresharedKey = $psk"$'\n'
log "wg0 поднят. Вставьте в туннель на устройстве сразу под строкой PrivateKey (её не трогайте):"
[ -z "$psk" ] || log "В блоке секрет (PresharedKey): только в WireGuard на устройстве, не в очередь, чат и заметки"
# MTU 1380, as on the Mac since OPS-012: room for paths narrower than 1500.
cat <<EOF

Address = $peer_ip/32
MTU = 1380
$dns

[Peer]
PublicKey = $vps_pub
${psk_line}Endpoint = $public_ip:$WG_PORT
AllowedIPs = $allowed
PersistentKeepalive = 25

EOF
unset psk psk_line
log "Проверка с устройства: ping $WG_NET.1; в режиме full ещё — внешний IP должен стать $public_ip"
log "Откат: systemctl disable --now wg-quick@$WG_IF && mv $CONF $CONF.off && rm -f $SYSCTL"
