#!/usr/bin/env bash
# Installs or updates t-boards on the VPS from an unpacked bundle (bundle.sh).
# Run from anywhere: bash /opt/t-boards/releases/<tag>/install.sh
# Every step prints what it did; any failure stops with the reason and the
# previous release keeps running (rollback: .env.prev, see README).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=/dev/null
. "$here/VERSION"
# shellcheck source=env-write.sh
. "$here/env-write.sh"
ROOT=/opt/t-boards
DOMAIN=d4dev.admin.hrhelper.space
WG_ADDR=10.77.0.1
TLS_PORT=8443
# The owner queue's schema lives in this database and points at postgres by this
# address on the shared oq_net (OQ_PG_URL in the HR stack's .env.contabo).
OQ_NET=oq_net
OQ_PG_IP=10.79.0.2
OQ_MOVED=""
compose=(docker compose -p t-boards --project-directory "$ROOT" -f "$ROOT/compose.yml")

log() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() {
  log "СТОП: $*"
  exit 1
}

preflight() {
  [ "$(id -u)" = 0 ] || die "нужен root"
  docker compose version >/dev/null 2>&1 || die "нет docker compose v2"
  command -v curl >/dev/null 2>&1 || die "нет curl"
  grep -q " $WG_ADDR/" <<<"$(ip -4 -o addr show wg0 2>/dev/null || true)" ||
    die "wg0 не поднят — сначала пункт s-tb-wg"
  local mem disk
  mem="$(awk '/MemAvailable/ {print int($2 / 1024)}' /proc/meminfo)"
  disk="$(df -Pm /opt | awk 'NR == 2 {print $4}')"
  log "свободно: память ${mem} МБ, диск /opt ${disk} МБ"
  [ "$mem" -ge 900 ] || die "меньше 900 МБ свободной памяти"
  [ "$disk" -ge 3000 ] || die "меньше 3 ГБ на диске"
}

# The product's certbot sidecar owns the webroot and the certificate volume;
# reusing both means its renew loop covers our certificate too.
find_certbot_volumes() {
  local cb
  cb="$(docker ps --format '{{.Names}} {{.Image}}' | awk '$2 ~ /^certbot\/certbot/ {print $1; exit}')"
  [ -n "$cb" ] || die "не нашёл контейнер certbot продукта"
  CERTBOT_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$cb")"
  LE_VOLUME="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/letsencrypt"}}{{.Name}}{{end}}{{end}}' "$cb")"
  WWW_VOLUME="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/www/certbot"}}{{.Name}}{{end}}{{end}}' "$cb")"
  if [ -z "$LE_VOLUME" ] || [ -z "$WWW_VOLUME" ]; then
    die "у $cb нет именованных томов /etc/letsencrypt и /var/www/certbot"
  fi
  log "certbot: $cb, тома $LE_VOLUME и $WWW_VOLUME"
}

ensure_certificate() {
  if docker run --rm --entrypoint test -v "$LE_VOLUME:/etc/letsencrypt:ro" "$CERTBOT_IMAGE" \
    -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem"; then
    log "сертификат $DOMAIN уже есть"
    return
  fi
  # Prove the ACME webroot answers for our name before asking Let's Encrypt.
  local probe answer
  probe="tb-probe-$RANDOM$RANDOM"
  docker run --rm --entrypoint sh -v "$WWW_VOLUME:/w" "$CERTBOT_IMAGE" -c \
    "mkdir -p /w/.well-known/acme-challenge && echo ok > /w/.well-known/acme-challenge/$probe"
  answer="$(curl -fsS --max-time 10 "http://$DOMAIN/.well-known/acme-challenge/$probe" 2>&1 || true)"
  docker run --rm --entrypoint rm -v "$WWW_VOLUME:/w" "$CERTBOT_IMAGE" -f "/w/.well-known/acme-challenge/$probe"
  [ "$answer" = "ok" ] || die "ACME webroot не отвечает для $DOMAIN: $answer"
  log "выпускаю сертификат $DOMAIN"
  docker run --rm -v "$LE_VOLUME:/etc/letsencrypt" -v "$WWW_VOLUME:/var/www/certbot" "$CERTBOT_IMAGE" \
    certonly --webroot -w /var/www/certbot -d "$DOMAIN" --non-interactive --agree-tos \
    --register-unsafely-without-email --keep-until-expiring 2>&1 | tail -6
  docker run --rm --entrypoint test -v "$LE_VOLUME:/etc/letsencrypt:ro" "$CERTBOT_IMAGE" \
    -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" || die "сертификат не появился"
}

random_hex() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }

# notification_secret_key seals the ntfy / Gotify tokens and webhook secrets a
# user saves (TB-19). A file that is there is never replaced: a new key leaves
# the saved ones unreadable. A key still in .env goes into the file as it is,
# so whatever it sealed opens; this script drops it from .env right after.
ensure_notification_key() {
  local file="$ROOT/secrets/notification_secret_key" key=""
  [ -s "$file" ] && return 0
  [ -f "$ROOT/.env" ] && key="$(sed -n 's/^NOTIFICATION_SECRET_ENCRYPTION_KEY=//p' "$ROOT/.env" | tail -1)"
  case "$key" in \"*\" | \'*\') key="${key:1:${#key}-2}" ;; esac # as compose reads .env
  (
    umask 077
    if [ -n "$key" ]; then printf '%s' "$key"; else random_hex; fi >"$file"
  )
  if [ -n "$key" ]; then log "секрет notification_secret_key перенесён из .env"; else log "создан секрет notification_secret_key"; fi
}

db_secret_owner() {
  case "$1" in
    postgres_password) echo 70:70 ;;
    postgres_owner_password) echo 70:1000 ;;
    postgres_app_password) echo 70:1001 ;;
    *)
      echo "db_secret_owner: неизвестный секрет postgres_*: $1" >&2
      return 1
      ;;
  esac
}

ensure_secrets() {
  install -d -m 0711 "$ROOT/secrets"
  local name file
  # settings_key seals the model key an admin saves (TB-67); replacing it
  # later makes that key unreadable until it is entered again.
  # postgres_owner_password runs migrations, postgres_app_password is the app's
  # login (TB-150); both are applied by db-roles.sql.
  for name in postgres_password postgres_owner_password postgres_app_password auth_secret settings_key; do
    file="$ROOT/secrets/$name"
    if [ ! -s "$file" ]; then
      (
        umask 077
        random_hex >"$file"
      )
      log "создан секрет $name"
    fi
  done
  # Postgres and the pre-update backup run as 70, the migrate service as
  # 1001:1000 (compose.yml), the app as 1001:1001. The app mounts the whole
  # secrets directory, so a 1001 group on the bootstrap or DDL password would
  # let it open a superuser login and defeat TB-150.
  for name in postgres_password postgres_owner_password postgres_app_password; do
    chown "$(db_secret_owner "$name")" "$ROOT/secrets/$name"
    chmod 0440 "$ROOT/secrets/$name"
  done
  for name in auth_secret settings_key; do
    chown 1001:1001 "$ROOT/secrets/$name"
    chmod 0400 "$ROOT/secrets/$name"
  done
  ensure_notification_key
  for optional in notion_token notebook_llm_key oq_token claude_mem_proxy_token notification_secret_key ssr_push_github_token smtp_password postgres_owner_password postgres_app_password; do
    if [ -f "$ROOT/secrets/$optional" ]; then
      case "$optional" in
        postgres_*)
          chown "$(db_secret_owner "$optional")" "$ROOT/secrets/$optional"
          chmod 0440 "$ROOT/secrets/$optional" ;;
        *)
          chown 1001:1001 "$ROOT/secrets/$optional"
          chmod 0400 "$ROOT/secrets/$optional" ;;
      esac
    fi
  done
  # The Mac owns the memory proxy token (OPS-19): it is delivered, never made here.
  [ -s "$ROOT/secrets/claude_mem_proxy_token" ] ||
    log "ВНИМАНИЕ: нет secrets/claude_mem_proxy_token — app читает память без токена, это работает, только пока прокси Mac в режиме раскатки; доставка — mac/memory-token-push.sh"
  # The owner delivers the SSR push-back token (TB-116); without it push-back stays off.
  [ -s "$ROOT/secrets/ssr_push_github_token" ] ||
    log "push-back SSR выключен: нет secrets/ssr_push_github_token (TB-116, README «SSR push-back»)"
}

# .env.prev is the rollback target (README «Rollback»): it takes the .env of
# the last release whose install ran to the end (OPS-163). main marks that tag
# in .release-ok; a stand from before OPS-163 has no mark and keeps the old
# behaviour, with a line in the log.
save_prev_env() {
  local cur last_ok
  cur="$(sed -n 's/^TB_IMAGE=t-boards://p' "$ROOT/.env" | tail -1)"
  # A re-run of the same tag, after a failure or a success, must not make a
  # release its own rollback target.
  [ "$cur" != "$TB_TAG" ] || return 0
  last_ok="$(cat "$ROOT/.release-ok" 2>/dev/null || true)"
  if [ -n "$last_ok" ] && [ "$cur" != "$last_ok" ]; then
    log "ОТКАТ: последний завершённый релиз — $last_ok, а в .env ${cur:-нет тега}: .env.prev не меняю"
    return 0
  fi
  [ -n "$last_ok" ] || log "ОТКАТ: отметки успешного релиза нет — .env.prev обновлён как раньше"
  cp -a "$ROOT/.env" "$ROOT/.env.prev"
}

write_files() {
  install -d -m 0755 "$ROOT"
  install -d -m 0750 -o 70 -g 70 "$ROOT/backups"
  install -m 0644 "$here/compose.yml" "$ROOT/compose.yml"
  if [ -d "$here/instances" ]; then
    install -d -m 0755 "$ROOT/instances"
    install -m 0444 "$here"/instances/*.json "$ROOT/instances/"
  fi
  install -m 0644 "$here/backup.sh" "$ROOT/backup.sh"
  install -m 0644 "$here/db-roles.sql" "$ROOT/db-roles.sql"
  install -m 0700 "$here/backup-key.sh" "$ROOT/backup-key.sh"
  install -m 0700 "$here/wg-setup.sh" "$ROOT/wg-setup.sh"
  install -m 0700 "$here/wg-issue.sh" "$ROOT/wg-issue.sh"
  install -m 0700 "$here/wg-psk.sh" "$ROOT/wg-psk.sh"
  install -m 0700 "$here/mirror-setup.sh" "$ROOT/mirror-setup.sh"
  install -m 0700 "$here/mem-stats.sh" "$ROOT/mem-stats.sh"
  install -m 0644 "$here/env-write.sh" "$ROOT/env-write.sh"
  install -m 0644 "$here/offsite-encrypt.sh" "$ROOT/offsite-encrypt.sh"
  install -m 0700 "$here/offsite-setup.sh" "$ROOT/offsite-setup.sh"
  bash "$here/render-tls.sh" "$here/tls.conf.template" "$ROOT/tls.conf" \
    "$WG_ADDR:$TLS_PORT" "$DOMAIN" 127.0.0.1:5180 || die "tls.conf не отрендерился"

  # Keep the mirror, notebook, claude-mem, owner-queue, mail, sign-in limit,
  # edge entry, workspace products and SSR push-back target settings the
  # owner already filled in.
  local kept="" env_src="" env_new
  if [ -f "$ROOT/.env" ] && grep -q '^TB_IMAGE=' "$ROOT/.env"; then
    env_src="$ROOT/.env"
    save_prev_env
  elif [ -f "$ROOT/.env.prev" ]; then
    env_src="$ROOT/.env.prev"
    log "настройки владельца читаю из .env.prev: в .env нет TB_IMAGE"
  fi
  if [ -n "$env_src" ]; then
    kept="$(grep -E '^((NOTION_MIRROR|NOTEBOOK_LLM|CLAUDE_MEM|OQ|WG_MAC_SSH|SMTP)_|(DISABLE_AUTH_RATE_LIMIT|TB_EDGE_BIND|SSR_PUSH_TARGETS|WORKSPACE_PRODUCTS)=)' "$env_src" || true)"
  fi
  env_new="$(
    echo "TB_IMAGE=t-boards:$TB_TAG"
    echo "TB_DOMAIN=$DOMAIN"
    echo "TB_LE_VOLUME=$LE_VOLUME"
    if [ -n "$kept" ]; then printf '%s\n' "$kept"; fi
    for var in NOTION_MIRROR_WORKSPACE_ID NOTION_MIRROR_DATABASES SSR_PUSH_TARGETS WORKSPACE_PRODUCTS; do
      grep -q "^$var=" <<<"$kept" || echo "$var="
    done
    # The read-only claude-mem proxy of the Mac listens on its tunnel address
    # (no apostrophe here: bash 3.2 on the Mac cannot parse one inside $( )).
    grep -q "^CLAUDE_MEM_WORKER_HOST=" <<<"$kept" || echo "CLAUDE_MEM_WORKER_HOST=10.77.0.2"
    grep -q "^CLAUDE_MEM_WORKER_PORT=" <<<"$kept" || echo "CLAUDE_MEM_WORKER_PORT=37702"
  )"
  # One write with one exit code: a disk that fills up halfway must not leave
  # a cut file that then replaces .env.
  write_env_file "$ROOT/.env" < <(printf '%s\n' "$env_new") ||
    die ".env не записался во временный файл ($ENV_WRITE_ERR)"
}

# The app's fixed address and its bridge, the pair the tunnel lets through to the memory proxy.
app_ip() { sed -n '/^  app:/,/^  [a-z]/s/^ *ipv4_address: //p' "$ROOT/compose.yml"; }
app_bridge() { sed -n 's/^ *com\.docker\.network\.bridge\.name: //p' "$ROOT/compose.yml"; }

# wg-setup.sh lets the t-boards app reach the claude-mem proxy at the address
# in .env (OPS-19: only the app); this script does not re-run it.
check_tunnel_rules() {
  local host port app bridge rules=/etc/wireguard/t-boards-rules.sh
  host="$(sed -n 's/^CLAUDE_MEM_WORKER_HOST=//p' "$ROOT/.env" | tail -1)"
  port="$(sed -n 's/^CLAUDE_MEM_WORKER_PORT=//p' "$ROOT/.env" | tail -1)"
  app="$(app_ip)"
  bridge="$(app_bridge)"
  { grep -qF -e "-i $bridge -o \"\$wg_if\" -s $app -d $host -p tcp --dport $port " "$rules" &&
    grep -qF -e "-i \"\$wg_if\" -o $bridge -d $app -s $host -p tcp --sport $port " "$rules"; } 2>/dev/null ||
    log "ВНИМАНИЕ: туннель не пускает t-boards ($app, мост $bridge) к памяти $host:$port — перезапустите $ROOT/wg-setup.sh с ключом Mac"
}

load_image() {
  log "загружаю образ t-boards:$TB_TAG"
  docker load -i "$here/image.tar.gz" | tail -1
  local arch
  arch="$(docker image inspect -f '{{.Architecture}}' "t-boards:$TB_TAG")"
  [ "$arch" = "amd64" ] || die "образ собран под $arch, нужен amd64"
}

backup_before_update() {
  [ -n "$("${compose[@]}" ps -q postgres 2>/dev/null)" ] || return 0
  local file
  file="$ROOT/backups/pre-$TB_TAG-$(date +%Y%m%d-%H%M%S).dump"
  "${compose[@]}" exec -T postgres pg_dump -Fc -U t_boards t_boards >"$file"
  chown 70:70 "$file"
  log "бэкап перед обновлением: $file ($(wc -c <"$file") байт)"
}

wait_postgres() {
  local pg status _
  pg="$("${compose[@]}" ps -q postgres)"
  for _ in $(seq 1 60); do
    status="$(docker inspect -f '{{.State.Health.Status}}' "$pg" 2>/dev/null || echo missing)"
    [ "$status" = healthy ] && return 0
    sleep 2
  done
  die "postgres не стал healthy за 2 минуты (статус $status)"
}

# TB-150: roles and grants before the migrator and the app come up. Re-running
# is safe; the bootstrap superuser is the only one that changes roles.
ensure_db_roles() {
  "${compose[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -q -U t_boards -d t_boards <"$ROOT/db-roles.sql"
  log "роли БД готовы: t_boards_owner (миграции), t_boards_app (приложение)"
}

# TB-150: the migrator (t_boards_owner) and the app (t_boards_app) log in with
# their own roles, and pg_hba lets only t_boards in from the tb subnet
# (docs/ops/owner-queue-move-runbook.md). Without these lines the migrate
# service is refused with «no encryption».
ensure_pg_hba() {
  local hba=/var/lib/postgresql/data/pg_hba.conf role line
  for role in t_boards_owner t_boards_app; do
    line="host t_boards $role 10.78.0.0/28 scram-sha-256"
    if ! "${compose[@]}" exec -T postgres grep -qxF "$line" "$hba"; then
      if "${compose[@]}" exec -T postgres grep -q '^host all all all reject' "$hba"; then
        "${compose[@]}" exec -T postgres sed -i "/^host all all all reject/i $line" "$hba"
      else
        "${compose[@]}" exec -T postgres sh -c "printf '%s\n' '$line' >> $hba"
      fi
      log "pg_hba: добавлена строка роли $role"
    fi
  done
  "${compose[@]}" exec -T postgres psql -q -U t_boards -d t_boards -c 'SELECT pg_reload_conf()' >/dev/null
}

# The owner queue stack joins oq_net and keeps its connection string in
# .env.contabo; on a recreate it can grab the address postgres is pinned to, so
# free the address before compose up and put the tenant back afterwards.
ensure_oq_net() {
  docker network inspect "$OQ_NET" >/dev/null 2>&1 && return 0
  docker network create --internal --subnet 10.79.0.0/28 "$OQ_NET" >/dev/null
  log "сеть $OQ_NET создана"
}

oq_net_has() {
  local names
  names="$(docker network inspect "$OQ_NET" \
    --format '{{range .Containers}}{{.Name}}{{println}}{{end}}' 2>/dev/null || true)"
  grep -qx "$1" <<<"$names"
}

free_oq_net_ip() {
  docker network inspect "$OQ_NET" >/dev/null 2>&1 || return 0
  local name ip
  while read -r name ip; do
    [ -n "$name" ] || continue
    case "$name" in t-boards-*) continue ;; esac
    [ "${ip%%/*}" = "$OQ_PG_IP" ] || continue
    if ! docker network disconnect "$OQ_NET" "$name" 2>/dev/null; then
      log "ВНИМАНИЕ: не отключил $name от $OQ_NET — адрес $OQ_PG_IP всё ещё занят"
      continue
    fi
    OQ_MOVED="$OQ_MOVED $name"
    log "адрес $OQ_PG_IP освобождён: $name отключён от $OQ_NET до подъёма postgres"
  done < <(docker network inspect "$OQ_NET" --format '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{println}}{{end}}')
}

# The foreign container is not ours: a failed connect must not block the
# deploy (it may be recreated by its own stack right now). Retry briefly, then
# warn and let the operator reconnect it.
restore_oq_net() {
  local name _
  for name in $OQ_MOVED; do
    for _ in 1 2 3; do
      oq_net_has "$name" && break
      docker network connect "$OQ_NET" "$name" 2>/dev/null && break
      sleep 2
    done
    if oq_net_has "$name"; then
      log "$name возвращён в $OQ_NET"
    else
      log "ВНИМАНИЕ: $name не вернулся в $OQ_NET — подключите вручную: docker network connect $OQ_NET $name"
    fi
  done
  OQ_MOVED=""
}

# An interrupted run (Ctrl-C, a dropped ssh) must still put the foreign
# container back: the next run finds the address free and would not know.
trap 'restore_oq_net' EXIT
trap 'exit 130' INT TERM

start_and_wait() {
  # Postgres first: the roles must exist before the migrate service connects.
  ensure_oq_net
  free_oq_net_ip
  if ! "${compose[@]}" up -d postgres >/dev/null; then
    restore_oq_net
    die "postgres не поднялся"
  fi
  restore_oq_net
  wait_postgres
  ensure_pg_hba
  ensure_db_roles
  # up waits for app health (backup depends on it) and fails if the app never
  # gets there; the loop below then prints the logs and the reason.
  "${compose[@]}" up -d --remove-orphans 2>&1 | tail -8 || true
  local app status _
  app="$("${compose[@]}" ps -q app)"
  for _ in $(seq 1 60); do
    status="$(docker inspect -f '{{.State.Health.Status}}' "$app" 2>/dev/null || echo missing)"
    [ "$status" = healthy ] && break
    sleep 5
  done
  if [ "$status" != healthy ]; then
    "${compose[@]}" logs --tail 40 migrate 2>&1 || true
    "${compose[@]}" logs --tail 40 app 2>&1
    die "app не стал healthy за 5 минут (статус $status)"
  fi
  log "app healthy"
  # The tunnel lets only this address reach the claude-mem proxy (OPS-19). up
  # fails without recreating anything when the subnet is taken; the app then
  # still runs on its old network.
  local want got
  want="$(app_ip)"
  got="$(docker inspect -f '{{with index .NetworkSettings.Networks "t-boards_tb"}}{{.IPAddress}}{{end}}' "$app")"
  [ "$got" = "$want" ] || die "app не в сети t-boards_tb с адресом $want (сейчас «$got»): подсеть занята? docker network ls"
  # Before OPS-19 the stack ran on the default network; it is empty now, and an
  # older compose.yml recreates it.
  docker network rm t-boards_default >/dev/null 2>&1 || true
}

check_migrations() {
  local applied
  applied="$("${compose[@]}" exec -T postgres psql -U t_boards -d t_boards -Atc \
    'select count(*) from drizzle.__drizzle_migrations' 2>&1)"
  log "миграции: в базе $applied, в образе $TB_MIGRATIONS"
  [ "$applied" = "$TB_MIGRATIONS" ] || die "число миграций не совпало"
}

seed_admin() {
  "${compose[@]}" exec -T app node /app/apps/api/dist/seed-local-admin.js 2>&1 | tail -3
}

# Products and their starting cards (seed/products.json). Adds what is missing
# and brings cards nobody has edited to the plan; an edit made in the UI stays.
seed_products() {
  [ -f "$here/seed/products.json" ] || {
    log "нет seed/products.json — продукты не трогаю"
    return
  }
  "${compose[@]}" exec -T app node /app/apps/api/dist/seed-products.js <"$here/seed/products.json" 2>&1 | tail -3
}

smoke() {
  local health tls_state
  health="$(curl -fsS --max-time 10 --resolve "$DOMAIN:$TLS_PORT:$WG_ADDR" \
    "https://$DOMAIN:$TLS_PORT/api/health" 2>&1 || true)"
  tls_state="$(docker inspect -f '{{.State.Status}}' "$("${compose[@]}" ps -q tls)" 2>&1)"
  log "tls: $tls_state; https://$DOMAIN/api/health через туннель: $health"
  if [ -z "$health" ] || [[ "$health" == curl:* ]]; then die "TLS не отвечает: docker compose -p t-boards logs tls"; fi
  log "кто слушает $TLS_PORT: $(ss -ltnH "sport = :$TLS_PORT" | awk '{print $4}' | tr '\n' ' ')"
}

main() {
  log "t-boards $TB_TAG ($TB_COMMIT)"
  preflight
  find_certbot_volumes
  ensure_certificate
  ensure_secrets
  load_image
  backup_before_update
  write_files
  check_tunnel_rules
  start_and_wait
  check_migrations
  seed_admin
  seed_products
  smoke
  printf '%s\n' "$TB_TAG" >"$ROOT/.release-ok"
  log "готово: https://$DOMAIN (через WireGuard; без него — если задан TB_EDGE_BIND и edge-nginx продукта), вход admin / admin"
  log "откат: cd $ROOT && cp .env.prev .env && docker compose -p t-boards up -d"
}

main "$@"
