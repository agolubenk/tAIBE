#!/usr/bin/env bash
# Local proof of the VPS kit before a delivery (Mac + Docker, amd64 under
# emulation). Runs the real compose.yml as project tb-selftest on an empty
# database, so migrations run from scratch, unlike the dev database.
# Checks: health, migrations = journal, admin and products seed, TLS proxy with a
# self-signed certificate, a backup dump and its restore, the memory sampler.
# Cleans up after itself.
# Usage: deploy/vps/selftest.sh <image-tag> <scratch-dir>
set -euo pipefail

tag="${1:?image tag}"
scratch="${2:?scratch dir}"
vps="$(cd "$(dirname "$0")" && pwd)"
app="$(cd "$vps/../.." && pwd)"
domain=d4dev.admin.hrhelper.space
project=tb-selftest
le_volume=tb-selftest-le
root="$(mktemp -d "$scratch/tb-selftest-XXXXXX")"
compose=(docker compose -p "$project" --project-directory "$root" -f "$root/compose.yml")

log() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }
fail() {
  log "FAIL: $*"
  exit 1
}
cleanup() {
  "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  docker rm -f tb-selftest-tls tb-selftest-oq >/dev/null 2>&1 || true
  docker volume rm "$le_volume" >/dev/null 2>&1 || true
  [ -n "${created_oq_net:-}" ] && docker network rm oq_net >/dev/null 2>&1 || true
  rm -rf "$root"
}
trap cleanup EXIT

for port in 5180 5181; do
  lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 && fail "port $port is busy"
done

for script in "$vps"/*.sh "$vps"/mac/*.sh "$vps/../kaneo-entrypoint.sh"; do bash -n "$script"; done
log "bash -n: ok"

# Same layout install.sh builds in /opt/t-boards.
mkdir -p "$root/secrets" "$root/backups"
chmod 777 "$root/backups"
cp "$vps/compose.yml" "$vps/backup.sh" "$vps/db-roles.sql" "$root/"
# TB-207: the product registry the app derives its settings from; bundle.sh ships
# it next to the kit, so the kit stands in the repo at ../instances.
instances="$app/../instances"
[ -d "$instances" ] || fail "instances/ registry not found at $instances (TB-207: the app reads it)"
mkdir -p "$root/instances"
cp "$instances"/*.json "$root/instances/"
for name in postgres_password postgres_owner_password postgres_app_password auth_secret settings_key; do
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' >"$root/secrets/$name"
done
printf 'TB_IMAGE=t-boards:%s\nTB_DOMAIN=%s\nTB_LE_VOLUME=%s\nNOTION_MIRROR_WORKSPACE_ID=\nNOTION_MIRROR_DATABASES=\n' \
  "$tag" "$domain" "$le_volume" >"$root/.env"

# Self-signed certificate where Let's Encrypt would put the real one.
mkdir -p "$root/cert"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$domain" \
  -keyout "$root/cert/privkey.pem" -out "$root/cert/fullchain.pem" >/dev/null 2>&1
docker volume create "$le_volume" >/dev/null
docker run --rm -v "$le_volume:/le" -v "$root/cert:/src:ro" --entrypoint sh nginx:1.27-alpine -c \
  "mkdir -p /le/live/$domain && cp /src/*.pem /le/live/$domain/"

"${compose[@]}" config --quiet || fail "compose config"
log "compose config: ok"
# postgres joins the owner queue's oq_net at a fixed address; install.sh makes
# the network when it is missing, and so does this kit.
if ! docker network inspect oq_net >/dev/null 2>&1; then
  docker network create --internal --subnet 10.79.0.0/28 oq_net >/dev/null
  created_oq_net=1
fi
# GL-2: a foreign container (queue-rust during the 29.12 incident) may hold the
# address postgres is pinned to. install.sh moves it out of oq_net and returns
# it; run the real functions against a scratch container that takes 10.79.0.2.
if docker network inspect oq_net --format '{{range .Containers}}{{.IPv4Address}}{{println}}{{end}}' |
  grep -q '^10\.79\.0\.2/'; then
  log "oq_net: 10.79.0.2 is busy, skipping the foreign-container move"
else
  docker run -d --name tb-selftest-oq --network oq_net --ip 10.79.0.2 \
    --entrypoint sleep nginx:1.27-alpine 300 >/dev/null
  sed -n '/^oq_net_has() {/,/^}/p; /^free_oq_net_ip() {/,/^}/p; /^restore_oq_net() {/,/^}/p' \
    "$vps/install.sh" >"$root/oq.sh"
  # shellcheck source=/dev/null
  . "$root/oq.sh"
  OQ_NET=oq_net
  OQ_PG_IP=10.79.0.2
  OQ_MOVED=""
  free_oq_net_ip
  oq_net_has tb-selftest-oq && fail "free_oq_net_ip left the foreign container in oq_net"
  [ -n "$OQ_MOVED" ] || fail "free_oq_net_ip did not record tb-selftest-oq"
  restore_oq_net
  oq_net_has tb-selftest-oq || fail "restore_oq_net did not return tb-selftest-oq"
  OQ_MOVED=tb-selftest-oq
  restore_oq_net
  oq_net_has tb-selftest-oq || fail "restore_oq_net dropped the container it had returned"
  docker rm -f tb-selftest-oq >/dev/null
  log "oq_net: foreign container on 10.79.0.2 moved out and returned"
fi
# backup starts after the seeds, so its first dump carries the seeded data.
# TB-150: roles first, then the migrator, then the app.
"${compose[@]}" up -d postgres >/dev/null
pg_id="$("${compose[@]}" ps -q postgres)"
pg_status=starting
for _ in $(seq 1 60); do
  pg_status="$(docker inspect -f '{{.State.Health.Status}}' "$pg_id")"
  [ "$pg_status" = healthy ] && break
  sleep 2
done
[ "$pg_status" = healthy ] || fail "postgres is $pg_status"
"${compose[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -q -U t_boards -d t_boards <"$vps/db-roles.sql"
for role in t_boards_owner t_boards_app; do
  sup="$("${compose[@]}" exec -T postgres psql -U t_boards -d t_boards -Atc \
    "select rolsuper from pg_roles where rolname = '$role'")"
  [ "$sup" = f ] || fail "role $role is superuser"
done
log "roles: owner and app are not superusers"
"${compose[@]}" up -d app 2>&1 | tail -3 || true

app_id="$("${compose[@]}" ps -q app)"
status=starting
for _ in $(seq 1 90); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$app_id")"
  [ "$status" = healthy ] && break
  sleep 5
done
[ "$status" = healthy ] || {
  "${compose[@]}" logs --tail 30 app
  fail "app is $status"
}
log "app healthy"
# TB-207: the app reads the product registry from /app/instances; a kit without
# it starts but derives no product settings.
want="$(ls -1 "$root/instances"/*.json | grep -c . || true)"
seen="$("${compose[@]}" exec -T app node -e \
  'const fs = require("node:fs"); console.log(fs.readdirSync("/app/instances").filter((f) => f.endsWith(".json")).length)')"
[ "$seen" = "$want" ] || fail "app sees $seen of $want product registry files in /app/instances (TB-207)"
log "product registry: $seen files in /app/instances"

# TB-124: the memory sampler reads this project's containers and their limits.
mem="$(TB_COMPOSE_PROJECT="$project" TB_MEM_STATS_DIR="$root/mem-stats" bash "$vps/mem-stats.sh" sample 0 2>/dev/null)"
grep -qE $'\tapp\t[0-9]+\.[0-9]\t1024$' "$mem" || fail "mem-stats: no app row with the 1g limit in $mem"
log "mem-stats: $(cut -f2 "$mem" | sort | tr '\n' ' ')"

journal="$(node -e "process.stdout.write(String(require(process.argv[1]).entries.length))" \
  "$app/apps/api/drizzle/meta/_journal.json")"
applied="$("${compose[@]}" exec -T postgres psql -U t_boards -d t_boards -Atc \
  'select count(*) from drizzle.__drizzle_migrations')"
[ "$applied" = "$journal" ] || fail "migrations: applied $applied, journal $journal"
log "migrations from scratch: $applied = journal $journal"
owner="$("${compose[@]}" exec -T postgres psql -U t_boards -d t_boards -Atc \
  "select tableowner from pg_tables where schemaname = 'public' and tablename = 'task'")"
[ "$owner" = t_boards_owner ] || fail "task table owner: $owner"
if "${compose[@]}" exec -T postgres sh -c \
  'PGPASSWORD="$(cat /run/tb-secrets/postgres_app_password)" psql -U t_boards_app -d t_boards -v ON_ERROR_STOP=1 -q -c "CREATE TABLE tb150_probe (id int)"' \
  >/dev/null 2>&1; then
  fail "t_boards_app can create a table (DDL is allowed)"
fi
app_role="$("${compose[@]}" exec -T app node -e 'console.log(process.env.POSTGRES_USER)')"
[ "$app_role" = t_boards_app ] || fail "app connects as: $app_role"
log "roles: app runs as t_boards_app, DDL refused"

"${compose[@]}" exec -T app node /app/apps/api/dist/seed-local-admin.js 2>&1 | tail -2
"${compose[@]}" exec -T app node /app/apps/api/dist/seed-local-admin.js 2>&1 | tail -1
admins="$("${compose[@]}" exec -T postgres psql -U t_boards -d t_boards -Atc \
  "select count(*) from \"user\" where email = 'admin@t-boards.local'")"
[ "$admins" = 1 ] || fail "admin rows: $admins"
log "seed: one admin after two runs"

"${compose[@]}" exec -T app node /app/apps/api/dist/seed-products.js <"$vps/seed/products.json" 2>&1 | tail -1
again="$("${compose[@]}" exec -T app node /app/apps/api/dist/seed-products.js <"$vps/seed/products.json" 2>&1 | tail -1)" || fail "second products seed failed: $again"
printf '%s\n' "$again"
[[ "$again" == "products: +0 "*"cards: +0 "*"links: +0 "* ]] || fail "second products seed changed something: $again"
log "seed: products and links added once, kept on the second run"

# mirror-setup.sh picks the workspace with these exact lines: the HR Helper
# product first, the admin's only workspace otherwise.
eval "$(grep -E '^(MIRROR_SLUG|OWNED_SQL|PRODUCT_SQL)=' "$vps/mirror-setup.sh")"
if [ -z "${PRODUCT_SQL:-}" ] || [ -z "${OWNED_SQL:-}" ]; then fail "lookup SQL not found in mirror-setup.sh"; fi
product="$("${compose[@]}" exec -T postgres psql -U t_boards -d t_boards -At -F ' | ' -c "$PRODUCT_SQL")"
[[ "$product" =~ ^[a-z0-9]+\ \|\ HR\ Helper\ /\ Lavaeon$ ]] || fail "mirror-setup product lookup returned: $product"
owned="$("${compose[@]}" exec -T postgres psql -U t_boards -d t_boards -At -F ' | ' -c "$OWNED_SQL" | grep -c . || true)"
[ "$owned" = 3 ] || fail "admin owns $owned workspaces, expected the 3 products"
log "mirror-setup lookup: HR Helper product, admin owns 3 products"

signup="$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
  -d '{"email":"intruder@example.test","password":"intruder-pass-1","name":"x"}' \
  http://127.0.0.1:5180/api/auth/sign-up/email)"
[ "$signup" != 200 ] || fail "sign-up is open"
[ "$signup" != 404 ] || fail "sign-up path not found; the check proves nothing"
log "sign-up refused: HTTP $signup"

# The VPS runs tls with host networking on the WireGuard address; here the
# same rendered config listens in a bridge container and reaches the app on
# the host port.
bash "$vps/render-tls.sh" "$vps/tls.conf.template" "$root/tls.conf" \
  8443 "$domain" host.docker.internal:5180 || fail "tls.conf not rendered"
docker run -d --name tb-selftest-tls -p 127.0.0.1:18443:8443 \
  -v "$root/tls.conf:/etc/nginx/nginx.conf:ro" -v "$le_volume:/etc/letsencrypt:ro" \
  nginx:1.27-alpine >/dev/null
sleep 2
docker exec tb-selftest-tls nginx -t 2>&1 | tail -1
health="$(curl -sk --resolve "$domain:18443:127.0.0.1" "https://$domain:18443/api/health")"
[ -n "$health" ] || fail "no answer through tls"
hsts="$(curl -skI --resolve "$domain:18443:127.0.0.1" "https://$domain:18443/" | grep -ci '^strict-transport-security' || true)"
[ "$hsts" -ge 1 ] || fail "no HSTS header"
# OPS-65/OPS-68: env.sh renders the enforced CSP at start; the tls proxy passes it through.
csp="$(curl -skI --resolve "$domain:18443:127.0.0.1" "https://$domain:18443/" | grep -ci "^content-security-policy: default-src 'self'" || true)"
[ "$csp" -ge 1 ] || fail "no Content-Security-Policy header"
log "tls proxy: $health, HSTS and CSP present"

"${compose[@]}" up -d backup 2>&1 | tail -1 || true
for _ in $(seq 1 30); do
  [ -s "$root/backups/latest.dump" ] && break
  sleep 2
done
[ "$(head -c 5 "$root/backups/latest.dump")" = PGDMP ] || fail "no backup dump"
log "backup: $(wc -c <"$root/backups/latest.dump" | tr -d ' ') bytes"
restored="$(sh "$vps/mac/restore-check.sh" "$root/backups/latest.dump")" || fail "restore-check"
printf '%s\n' "$restored"
printf '%s\n' "$restored" | grep -qx "migrations $journal" || fail "restored dump lacks $journal migrations"
cards="$(grep -c -E '"key": "[A-Z]{2,5}-[0-9]{3}"' "$vps/seed/products.json" || true)"
for row in "users 1" "workspaces 3" "tasks $cards" "oq_guards 3"; do
  printf '%s\n' "$restored" | grep -qx "$row" || fail "restored dump lacks $row"
done
log "restore: $journal migrations, the admin, 3 products, $cards cards and the 3 owner-queue write guards back"

log "selftest: all checks passed"
