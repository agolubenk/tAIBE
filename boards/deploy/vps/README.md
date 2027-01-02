# t-boards on the VPS (scheme A + public entry)

t-boards answers at `https://d4dev.admin.hrhelper.space` in two ways:

- **Public, without a tunnel** (owner `taibe-d-novpn-2311` = A, 23.11). The product's edge nginx owns `0.0.0.0:443`.
  With `BOARDS_DOMAIN` and `BOARDS_UPSTREAM` in its `.env.contabo` (HR `infra/nginx/boards-host.sh`), it proxies the
  name to the app port that `TB_EDGE_BIND` publishes here (the gateway address of the edge's Docker network and a
  port, e.g. `172.18.0.1:5181`; not reachable from outside). The edge adds HSTS and a second per-IP limit on sign-in
  POSTs. The app itself guards the entry: registration and guest access are off, sign-in is by password or sign-in
  key with a per-IP limit (TB-31 R-8), MCP needs a token. Off: drop `BOARDS_DOMAIN` on the edge and recreate its
  nginx; the tunnel entry below keeps working.
- **Inside WireGuard** (scheme A), from a device in the tunnel. The tunnel also carries the server ↔ Mac traffic: the
  memory proxy (`10.77.0.2:37702`) and the backup pull. A device that should use the public entry drops the
  `/etc/hosts` line below.

The public A record first existed only so Let's Encrypt can issue the certificate over HTTP-01. The product's other
subdomains stay public and need no tunnel.

Each device joins in one of two modes, chosen per peer:

- **split** — only `10.77.0.0/24` goes through the tunnel; everything else leaves the device as usual.
- **full** — all traffic goes through the VPS and reaches the internet from its address, like an ordinary VPN. The
  product's public sites on the same VPS still land on the edge nginx.

In both modes the device maps the subdomain to the tunnel address: `10.77.0.1 d4dev.admin.hrhelper.space` in
`/etc/hosts`. Public DNS points at the VPS's public address, where the edge nginx answers.

```
Mac ──WireGuard 10.77.0.2 → 10.77.0.1:51820/udp──▶ VPS
    https://d4dev…:443 ── wg0, -d 10.77.0.1, REDIRECT 443→8443 ──▶ tls (nginx, host network, 10.77.0.1:8443)
                                                    └─▶ app 127.0.0.1:5180 (kaneo image: nginx :5173 + API :1337)
                                                         └─▶ postgres 16 (own volume, no ports)
    full mode, everything else ── TB-WG chain ── MASQUERADE out of the external interface ──▶ internet
                                                    backup: pg_dump -Fc every 2 h → /opt/t-boards/backups
Mac LaunchAgent ── rsync по публичному адресу, rrsync -ro (OPS-173) ──▶ ~/t-boards-backups (copy off the VPS)
```

The product's edge nginx keeps `0.0.0.0:443`. That is why t-boards has its own TLS terminator on the tunnel address
and the redirect rule lives in the tunnel's rules script. The product's certbot sidecar renews every certificate in its volume,
ours included. The `tls` container reloads every 12 h to pick up the renewed certificate.

wg-quick runs `/etc/wireguard/t-boards-rules.sh up|down` on start and stop. The script holds every firewall rule of
the tunnel:

- 443 to `10.77.0.1` is redirected to 8443;
- tunnel traffic is NATed out of the external interface;
- nothing from outside may address `10.77.0.0/24`;
- the `TB-WG` chain is hooked into `FORWARD` and Docker's `DOCKER-USER` and rebuilt in order on every start. When wg0
  starts before Docker, the script creates `DOCKER-USER` and Docker keeps it. It lets
  the tunnel reach the internet and the product's published ports, the same reach the internet has, and drops the
  rest, so the VPS's internal Docker networks stay out of reach. Containers may not open connections into the
  tunnel. The one exception is the app (bridge `br-tboards`, address `10.78.0.2`, both fixed in `compose.yml`) to the
  Mac's claude-mem proxy (`CLAUDE_MEM_WORKER_HOST:PORT` from `/opt/t-boards/.env`), and only its replies come back.
  postgres and backup on the same bridge and other containers cannot reach it, nor the Mac's other ports. The VPS
  host and host-network containers cannot reach the proxy either (chain `TB-WG-OUT` in `OUTPUT`); the Mac's other
  ports stay open to them, as before. Behind the filter the proxy also asks for a token (see «Memory proxy token»).
  After changing that address in `.env`, re-run
  `wg-setup.sh` with the Mac's key; `install.sh` warns while the rules disagree and stops if the app did not get its
  address (subnet `10.78.0.0/28` taken).
- devices of the tunnel do not reach each other, with one exception (OPS-82): the addresses in `WG_MAC_SSH_FROM`
  (`/opt/t-boards/.env`, space-separated) may open TCP 22 on the Mac's tunnel address (`CLAUDE_MEM_WORKER_HOST`),
  and only the replies of that SSH come back; while the list is set, the VPS host itself may not reach the Mac's 22
  (`TB-WG-OUT`). `install.sh` keeps the variable when it rewrites `.env`. That is the owner's phone looking at the agent sessions —
  [`docs/guides/phone-access.md`](../../../docs/guides/phone-access.md). After changing it: `wg-setup.sh --rules`. `wg-issue.sh --revoke <device>` drops the device’s address from the list and rebuilds the rules, so a later device given the same address does not inherit SSH to the Mac (OPS-161).

`ip_forward` stays on through `/etc/sysctl.d/99-t-boards-wg.conf`.

## Files

| File | Where it runs | What it does |
|---|---|---|
| `wg-setup.sh` | VPS | `wg-setup.sh <public key> <device> split\|full`; `wg-setup.sh --rules` only rewrites and applies the firewall rules (after a change of `.env`). The first run creates wg0 (10.77.0.0/24, UDP 51820) and the rules script. Later runs add a peer and upgrade a wg0 from the first kit. Prints the config block for the device with `MTU = 1380`. A new peer gets a PresharedKey, printed once in that block; a peer that is already there is never given one, since that would cut off the device |
| `wg-issue.sh` | VPS | `wg-issue.sh <device> internal\|internet\|split\|full` makes the keypair and the PresharedKey on the VPS and prints a ready profile (stdout) and a QR (stderr). `internal` (alias of `split`) routes only the tunnel subnet — access to ops, admin, queue and d4dev; `internet` is a full-tunnel internet profile that `t-boards-rules.sh` keeps away from the host and its internal services (`/etc/wireguard/t-boards-restricted`, OPS-85); `full` and `split` are the older names of the same two profiles, so `full` is restricted the same way. Both carry the device's private key and PresharedKey: save the profile as `(umask 077; ssh root@VPS 'bash /opt/t-boards/wg-issue.sh phone internal' > phone.conf)` and delete it after the import, never redirect stderr to a file or a log, and do not run it through an agent, whose transcript would keep the keys. `--revoke <device>` removes the peer, its restriction and its address in `WG_MAC_SSH_FROM`, then rebuilds the rules |
| `wg-psk.sh` | VPS | Sets or removes the PresharedKey of one peer by its tunnel address. The address is required. The key never goes into argv or shell history: `ssh -t root@VPS 'bash /opt/t-boards/wg-psk.sh 10.77.0.2'` asks for it with hidden input, or `wg genpsk \| tee >(pbcopy) \| ssh root@VPS 'bash /opt/t-boards/wg-psk.sh 10.77.0.2'`; clear the clipboard after pasting it on the device. Rollback `bash wg-psk.sh --remove 10.77.0.2`. Not through `base64 -d \| bash`: there stdin is the script itself, and wg-psk.sh would read its tail as the key. A failed run leaves `wg0.conf.bak-psk` and prints the rollback, which clears that peer's live key first (an older `wg syncconf` keeps it); the next run stops and prints it again until it is used |
| `wg-selftest.sh` | Mac | Runs the three scripts above in a privileged container with real iptables. Covers split, full, a re-run, PresharedKey and MTU, the shared lock in all three, wg-psk.sh on the live interface and its refusals, backup retention (idle re-runs, several edits in one second, a clock set back, the stop at the 99th) and file modes, live packets to the memory proxy (only the app gets through, also after a Docker restart and when wg0 starts before Docker), the `install.sh` check of those rules, the first-kit upgrade and stop |
| `bundle.sh` | Mac | Packs the amd64 image and these files into `t-boards-<tag>.tar` and writes its sha256 |
| `install.sh` | VPS | Preflight, certificate, secrets, `docker load`, a dump before the update, postgres, DB roles (`db-roles.sql`), `up` (the migrator runs before the app), health, migrations = journal, admin seed, products seed, a smoke check through TLS |
| `../kaneo-entrypoint.sh` | image (`Dockerfile.kaneo`) | Container entry: derives `KANEO_API_URL` and `DATABASE_URL`, checks the `POSTGRES_PASSWORD_FILE`/`AUTH_SECRET_FILE` secrets, generates `AUTH_SECRET` when none is set, starts the API on 1337, nginx once `/api/health` answers, and exits with the first of the two that dies |
| `seed/products.json` | VPS, app container | The products (workspaces), their projects and the starting cards. Re-running adds only what is missing and never changes an existing card |
| `seed/apply-plan.mjs` | Mac, against a live board | Dry run by default (`--apply` writes): brings an existing board to `products.json` by the plan key — adds the cards it lacks, leaves a status changed on the board alone (the board owns status), grows the description only while the board still holds the planned text's beginning, leaves edited cards alone; waits and retries on 429 |
| `compose.yml` | VPS | postgres (also on the shared `oq_net` at `10.79.0.2` for the owner queue), migrate (schema owner, one-shot), app (`t_boards_app`, no DDL), tls, backup |
| `db-roles.sql` | VPS | TB-150: creates `t_boards_owner` (migrations) and `t_boards_app` (DML only), moves existing objects to the owner and grants the app. Run by `install.sh` as the bootstrap superuser; safe to re-run |
| `tls.conf.template` | VPS | `install.sh` renders it into `/opt/t-boards/tls.conf` |
| `env-write.sh` | VPS (`install.sh`, `wg-issue.sh`, `mirror-setup.sh`) | OPS-162/OPS-164: `write_env_file <path>` reads the new `.env` into a `mktemp` file under `umask 077` and moves it over the old one only when it is whole; on any failure (write, mode, move) the previous file stays, the temporary one is removed and `ENV_WRITE_ERR` names the cause |
| `render-tls.sh` | install.sh, selftest.sh | Fills the three `${TLS_*}` placeholders of `tls.conf.template`, writes aside and moves the result only when no placeholder is left: a failed render leaves the running `tls.conf` and its temporary file gone |
| `backup.sh` | VPS, backup container | Dumps every 2 h and checks each dump with `pg_restore --list`. Keeps 3 days, the five newest `pre-<tag>-*.dump` of `install.sh`, and drops `*.dump.part` after a day; `latest.dump` points at the newest |
| `mem-stats.sh` | VPS | TB-124: `sample [minutes] [step_s]` writes `docker stats` of the project's containers (used and limit, MiB) into `mem-stats/mem-<UTC>.tsv`, default 24 h every 60 s; `report` prints samples, p95, peak, the current limit and a suggested one (peak × 1.5, a multiple of 32 MiB, at least 64), then restarts and OOM kills. Reads only names and memory numbers |
| `mirror-setup.sh` | VPS | Turns the Notion mirror on: asks for the token, checks it reads every database, writes the workspace and databases into `.env`, recreates the app |
| `backup-key.sh` | VPS | Adds the old tunnel pull key with `restrict`, `from="10.77.0.2"` and `command="cat latest.dump"`; `--revoke` убирает его из `authorized_keys` root после перехода на забор снаружи (OPS-173) |
| `offsite-encrypt.sh` | VPS, systemd-timer | OPS-173: раз в сутки шифрует `latest.dump` открытым ключом age в `/opt/t-boards/offsite`, публикует файл атомарно (`.part` → `mv`), рядом кладёт `sha256`, держит 3 дня, обновляет `latest.dump.age` |
| `offsite-setup.sh` | VPS | OPS-173: ставит `age`, кладёт ключ Mac в `offsite-recipient`, создаёт учётную запись `tb-offsite` без оболочки с `restrict,command="rrsync -ro /opt/t-boards/offsite"` и таймер `tb-offsite-encrypt.timer` |
| `mac/backup-agent.sh` | Mac | `key` / `install` / `remove` for the pull key, the age key and the LaunchAgent, which runs every 2 h; `key` prints both public halves for `offsite-setup.sh` |
| `mac/pull-backup.sh` | Mac, launchd | OPS-173: забирает `latest.dump.age` с публичного адреса (`tb-offsite@d4dev.admin.hrhelper.space`), проверяет sha256 и расшифровку, проверяет `PGDMP`, пропускает дубли, держит 14 дней; сбой — уведомлением macOS |
| `mac/restore-check.sh` | Mac | AC-004: restores a dump into a throwaway Postgres and prints the row counts. It creates the roles `oq_owner` and `oq_console` before `pg_restore` (a dump does not carry roles) and prints `oq_guards` — the owner-queue write triggers that came back (3 since migration 0085) |
| `mac/memory-agent.sh` | Mac | `token` / `install` / `check` / `remove` for the read-only claude-mem proxy `mac/memory-proxy.mjs` (LaunchAgent). The proxy listens on the tunnel address and `127.0.0.1` (the Mac does not route its own tunnel address, TB-259); `check` probes loopback. `token` makes `~/.t-boards-memory/proxy_token` once (600, directory 700) and never prints it. `check` expects 401 without the header, 200 with it and 405 for POST; without the token file, 200 and 405 |
| `mac/memory-proxy.mjs` | Mac, launchd | The read-only claude-mem proxy behind the tunnel (R-040): accepts the d4dev peer and loopback only, forwards the GET routes `packages/claude-mem-reader` calls, needs `x-cmem-proxy-token` when the token file exists, retries every 30 s while the tunnel address is missing |
| `mac/card-memory-db.mjs` | Mac, from the proxy | Reads `claude-mem.db` itself for `GET /api/card-memory` (TB-113): read-only, 1 to 6 exact keys, counts and the 5 newest titles, at most 4 `project=<root>` boundaries |
| `mac/memory-token-push.sh` | Mac | `memory-token-push.sh <vps host>` sends that token to `secrets/claude_mem_proxy_token` on ssh's stdin (never argv, stdout or history), then `up -d app` |
| `mac/notebook-agent.sh` | Mac | `config` / `key` / `workspaces` / `check` / `sync` / `install` / `remove` for the notebook LaunchAgents: the embedding worker always on and the document sync daily at 04:17; a second product gets its own `~/.t-boards-notebook-<name>` home with only a sync at 04:47 |
| `mac/notebook-client.mjs` | Mac, imported | Config from `~/.t-boards-notebook` (or `$T_BOARDS_NOTEBOOK_HOME`), the workspace API calls, the extra-root lookup and the old/new ref mapping shared by the worker and the sync |
| `mac/notebook-sync.mjs` | Mac, launchd | Uploads the git-tracked documents whose sha256 differs from the server's copy, then prunes sources whose file is gone; refuses a listing that lost more than half of the corpus. `--dry-run` prints the plan instead |
| `mac/notebook-worker.mjs` | Mac, launchd | Long-polls the notebook API over the tunnel, embeds what it gets with the local Ollama one request at a time and posts the vectors back; one poll per workspace in `config.workspaceIds` (`--once`: one round) |
| `mac/ssr-sync.mjs` | Mac | Uploads the SSR corpus (skills, rules, agents, genomes, prompts, nerve, ai-council config, product prompts, templates), listed and read from HEAD (a staged file outside HEAD stays out): only content the server does not know by sha256 travels; the corpus allowlist lives on the server |
| `selftest.sh` | Mac | Proves the whole kit locally before a delivery: both published ports free, the `instances/` product registry copied into the kit and read by the app |
| `../check-dist-esm.mjs` | CI (build job), Mac | After `pnpm build`: every relative import in `packages/*/dist` of an ESM package names a file, and every library entry imports under plain Node. Without it an extensionless import (`./index`) passes vitest and typecheck and crash-loops the image |
| `../check-dockerfile-deps.mjs` | CI (build job), Mac | Static, no docker build: each `Dockerfile.kaneo` stage that copies `apps/<app>` also copies every workspace package the app needs (direct, and through `packages/*`). Without it a missing package (`@kaneo/forms` in web-builder, TB-234) fails only in the image build before a deploy |

## Secrets

All secrets live in `/opt/t-boards/secrets` (directory mode 0711). They are passed only as `*_FILE`, never as
environment variables (N-007).

| File | Mode and owner |
|---|---|
| `postgres_password` | 0440, owner 70:70. The bootstrap superuser `t_boards`: postgres reads it as uid 70, `db-roles.sql` and the backup use it. The app never does |
| `postgres_owner_password` | 0440, owner 70:1000. `t_boards_owner`: the migrate service (`user: 1001:1000`, group 1000) owns the schema and runs DDL; `db-roles.sql` applies it. The app (1001:1001) cannot read it |
| `postgres_app_password` | 0440, owner 70:1001. `t_boards_app`: the app's login with DML only; `db-roles.sql` applies it |
| `auth_secret` | 0400, owner 1001 |
| `settings_key` | 0400, owner 1001. Seals the notebook model key an instance admin saves in the settings |
| `notification_secret_key` | 0400, owner 1001. Seals the ntfy / Gotify tokens and webhook signing secrets a user saves (TB-19). `install.sh` makes it once and never replaces it; a `NOTIFICATION_SECRET_ENCRYPTION_KEY` still in `.env` goes into the file as it is. A new key leaves the saved ones unreadable: users enter them again. The app reads it on first use and keeps it until a restart; a file it could not read is tried again on the next use |
| `notion_token` | 0400, owner 1001. Optional: the owner puts it there |
| `notebook_llm_key` | 0400, owner 1001. Optional: the model key for the server's own API address |
| `oq_token` | 0400, owner 1001. The owner-queue agent token of t-boards (TB-102, «Owner queue» below). The owner issues it in the ops-console; `install.sh` never makes it. Read on every call |
| `ssr_push_github_token` | 0400, owner 1001. Optional: the GitHub token of SSR push-back (TB-116, «SSR push-back» below). The owner puts it there; `install.sh` never makes it and logs one line while it is missing. Read on every push |
| `smtp_password` | 0400, owner 1001. Optional: the SMTP password («Sign-in limits and mail» below). `install.sh` never makes it |
| `claude_mem_proxy_token` | 0400, owner 1001. The Mac memory proxy token (OPS-19). The Mac owns it: `mac/memory-agent.sh token` makes it, `mac/memory-token-push.sh` delivers it. `install.sh` never makes it and warns while it is missing. The app reads it on every request |

`install.sh` generates the database passwords and the two keys once and never overwrites them. The database passwords
are applied by `db-roles.sql` on every run, so all three roles work on an existing volume too. A replaced `settings_key` leaves the saved model key unreadable: the admin enters it again.
The app reads `settings_key` once at start, so a new one needs `docker compose -p t-boards up -d app`; anything shorter
than 32 characters counts as no key.

## Database roles (TB-150)

The app does not connect as a superuser:

- `t_boards` — the bootstrap superuser (`POSTGRES_USER`) for `db-roles.sql`, the pre-update dump and the every-2-h
  `pg_dump`. It never serves the API.
- `t_boards_owner` — owns the database, schema `public`, `drizzle` and every object migration 0085 left outside `oq`.
  `install.sh` runs `db-roles.sql` as `t_boards` (safe to re-run), then the one-shot `migrate` service starts as
  `t_boards_owner` and runs `dist/migrate-database.js` (Drizzle, drift check, the startup fixes and role seeds) before
  the app. The app starts with `SKIP_DB_MIGRATIONS=true` and only runs `initializePlugins`/scheduler. The migrate
  service runs as `1001:1000`, the only reader of `postgres_owner_password`: the app mounts the whole secrets
  directory as `1001:1001`, so the DDL password and the bootstrap password stay closed to it.
- `t_boards_app` — the app's login: `SELECT, INSERT, UPDATE, DELETE` on tables, sequences and functions of `public`
  (and `SELECT` on `drizzle`), with default privileges for objects the owner creates later. It has no `CREATE` on the
  schema, so a SQL injection in the API ends at the row, not in `COPY … TO PROGRAM`.

The owner queue's roles (`oq_owner`, `oq_console`) are separate: the app role has no grant on schema `oq`. To move an
existing cluster to these roles, run `install.sh`; the roles step runs before the app and the old app image keeps
working until then.

Upgrading an instance that predates this split: run `install.sh`, not just `docker compose -p t-boards up -d`. The
owner of `secrets/postgres_owner_password` on disk changes from `70:1001` to `70:1000`, and the migrate service now
starts as `1001:1000`; without `install.sh` it gets `EACCES` on that file and the log says to re-run `install.sh`.

## Card memory route (TB-113)

The proxy answers one route of its own: `GET /api/card-memory?key=<k>&key=<k>`, after the peer, token and GET checks.
It is the one exception to R-040 (owner decision d-tb113-r040-1311): the worker's search is semantic and has no
exact-key mode, so `mac/card-memory-db.mjs` reads `claude-mem.db` itself, read-only (WAL, `readOnly`, 0.3 s lock
timeout). 1 to 6 keys, each a card id (24 lowercase letters and digits), a card key (`TB-108`, `Q-12`: a project key of 1 to 10 Latin capitals and digits) or a queue item id
(`d-tb113-mem-1311`); anything else is 400. Per key: `count` (exact matches, at most 500, `capped` above), the 5 newest
`{id, title ≤ 120, project, createdAt}`, never the text. Up to 4 `project=<root>` parameters (a repo folder name such
as `tAIBE`: Latin letters, digits, `.`, `_`, `-`, no slash) keep the count and the 5 newest inside those claude-mem
projects and their worktrees `<root>/<topic>`, filtered in the SQL before the 500 window (R-002, TB-58); `tAIBE-old`
is not `tAIBE`. Without them every project is read. The app sends the workspace's roots derived from its product in
`WORKSPACE_PRODUCTS` through the registry (`instances/<slug>.json`, mounted at `/app/instances`) and, for a workspace
without them, asks nothing and answers `reason: "no-product-map"`. The old `CLAUDE_MEM_PROJECTS` is still read as an
override for one more release (TB-207) and logs one line that it is deprecated; its compose default keeps only
Financial terminal, whose product has no entry in `instances/` yet.
10 requests a second, then 429. 503 `{error}` with
`unavailable` (no database yet), `schema_changed` (the file is not a database, or claude-mem changed its tables) or
`busy` (locked). The database is
`CMEM_PROXY_DB`, else `claude-mem.db` in `CLAUDE_MEM_DATA_DIR` of `~/.claude-mem/settings.json`, else
`~/.claude-mem/claude-mem.db`. Keys and titles are never logged. The app keeps an answer a minute, does not ask again for 10 s after a
failure (1.5 s timeout) and shows the last one as stale for up to 24 hours. `memory-agent.sh install` copies both files; a new route needs that reinstall.

## Memory proxy token

The tunnel filter lets only the app open connections to the Mac's claude-mem proxy, but it cannot see past the VPS
host: root there, or anything with a raw socket in the host's network, can still talk to the proxy. So the proxy
also wants the header `x-cmem-proxy-token` (OPS-19). It compares it in constant time and answers 401 with an empty
body when the header is missing or wrong. The peer allowlist and the GET-only rule stay as they were. The proxy reads
`~/.t-boards-memory/proxy_token` (`CMEM_PROXY_TOKEN_FILE`) at start. Without that file it runs as before and logs one
warning (rollout mode). A file that is there but unreadable or shorter than 32 characters stops it. The app reads
`/run/tb-secrets/claude_mem_proxy_token` (`CLAUDE_MEM_PROXY_TOKEN_FILE`) on every request and sends no header while it
is missing. Neither side logs the token.

Rollout, in this order (the app must send the header before the proxy asks for it):

1. Mac: `boards/deploy/vps/mac/memory-agent.sh token`. The running proxy does not change yet.
2. Mac: `boards/deploy/vps/mac/memory-token-push.sh <vps host>`.
3. Deploy the b16 bundle (`install.sh`). The app sends the header, and the proxy still accepts reads without it.
4. Mac: `memory-agent.sh install`. The proxy restarts and now requires the token; its `check` prints 401 / 200 / 405.
5. Acceptance, on the VPS in `/opt/t-boards`:
   - `docker inspect t-boards-tls-1 --format '{{.HostConfig.CapDrop}}'` shows `[NET_RAW]`. Every host-network container
     and its dropped capabilities:
     `docker ps -q | xargs docker inspect --format '{{.Name}} {{.HostConfig.NetworkMode}} {{.HostConfig.CapDrop}}' | awk '$2 == "host"'`;
   - from the host, `curl -s -m 5 -o /dev/null -w '%{http_code}\n' http://10.77.0.2:37702/api/health` prints `000`,
     because `TB-WG-OUT` drops it. If it ever gets an answer, that answer must be 401;
   - from the app without the header, 401:
     `docker compose -p t-boards exec -T app node -e 'fetch("http://10.77.0.2:37702/api/health").then(r => console.log(r.status))'`;
   - the app reads memory, 200:
     `docker compose -p t-boards exec -T app node -e 'const t = require("fs").readFileSync(process.env.CLAUDE_MEM_PROXY_TOKEN_FILE, "utf8").trim(); fetch("http://10.77.0.2:37702/api/health", { headers: { "x-cmem-proxy-token": t } }).then(r => console.log(r.status))'`.
     A card's memory is no longer marked stale.
   - A repeated `install.sh` leaves the file in `secrets/` as it is.

Rollback: on the Mac `rm ~/.t-boards-memory/proxy_token && boards/deploy/vps/mac/memory-agent.sh install`. The
proxy is back in rollout mode, and the app's header no longer matters. Rotation: delete the Mac file, then run
`token`, `memory-token-push.sh` and `install` again. Between the push and the restart, reads get 401 for a few seconds.

## Notion mirror

The mirror is off until `NOTION_MIRROR_WORKSPACE_ID` and `NOTION_MIRROR_DATABASES` are filled in
`/opt/t-boards/.env` and the token file exists. `bash /opt/t-boards/mirror-setup.sh` does all three. It mirrors into
the HR Helper / Lavaeon product, which `install.sh` creates. By default it mirrors «Задачи» and «Ошибки» only; `all`,
every other database shared with the integration (… → Connections in Notion), is opt-in via `mirror-setup.sh <ids>,all`,
and then those databases are looked up on each run and mirrored after them (discovery was turned off 04.11: a stray
shared database produced duplicate projects).
If the connect form refuses a database, it now names it: open that database in Notion → ⋯ → Connections and add the
integration. A wrong token gets its own message.

## Owner queue (TB-102)

t-boards puts every pending «да» request into the owner queue (ops-console) as an item `d-tba-<id>-<nonce>` and
applies the owner's answer itself. It is off until all four are set:

1. In the ops-console, issue an agent token named `t-boards` (scope `agent`, products `hr-helper,taibe`). The queue
   files a doc by its id prefix: a taibe doc is `taibe-…` (the plan due decision `taibe-d-due-<date>`, its state
   `taibe-due`). Without `taibe` the token cannot write them, and the journal shows a 404 per taibe decision. The name is
   `OQ_TOKEN_NAME`: an item whose last writer has another name is treated as edited by someone else (R-4). The queue
   journal writes the author as `token:<name>`; t-boards adds the prefix itself, so `t-boards` and `token:t-boards` both
   work (TB-111).
2. Put the token into `/opt/t-boards/secrets/oq_token` (0400, owner 1001), never on the command line:
   `install -m 0400 -o 1001 /dev/stdin /opt/t-boards/secrets/oq_token`, then paste and Ctrl-D.
3. Add to `/opt/t-boards/.env`: `OQ_URL=https://ops.admin.hrhelper.space`, `OQ_TOKEN_NAME=t-boards`, and one
   `WORKSPACE_PRODUCTS=<workspaceId>=<product>,…` map (TB-207; defaults on prod are aiBoards&eval → `taibe`,
   Lavaeon → `hr-helper`; a workspace not listed gets no items, only the t-boards UI). Everything else follows the
   product: its plan rows `w-<product>-*` (`taibe` plans under `w-taibe-*`, its off-plan row is `w-taibe-unplanned`;
   TB-106), its push-back repo and branch and its claude-mem roots from the registry. The old `OQ_WORKSPACE_PRODUCTS`,
   `OQ_PLAN_PRODUCTS`, `SSR_PUSH_TARGETS` and `CLAUDE_MEM_PROJECTS` still override for one more release, each logging
   one line that it is deprecated. Links to the queue (the panel, the «Ход работ» link in the plan item) go to the
   short address `queue.hrhelper.space`; set `OQ_PUBLIC_URL` to override it, or `QUEUE_DOMAIN`(empty — `OPS_DOMAIN`).
4. `cd /opt/t-boards && docker compose -p t-boards up -d app`.

`install.sh` keeps the `OQ_*` lines of `.env` on every update. Off again: remove the three lines and `up -d app`.
While it is off, the journal has one `queue.skip` row per start and «да» works in the t-boards UI.

## SSR push-back (TB-160, TB-116)

The registry pushes approved versions back into the repo of their product (spec RU-9): at night (scheduler
`10 3 * * *`), and at once after a rollback. Each workspace's repo and branch follow its product in the product
registry (`instances/<slug>.json`: `github.repo`, its guard branch or `main`); there is no default repo. A workspace
that is not mapped is not pushed, and its versions stay served. The old `SSR_PUSH_TARGETS` overrides one more release
(TB-207). It is off until the token file and a product with a repo are set:

1. On GitHub, make a fine-grained token: repository access — only the product repos in `instances/` (or the old
   `SSR_PUSH_TARGETS`); permission Contents — read and write. Nothing else.
2. Put it into `/opt/t-boards/secrets/ssr_push_github_token` (0400, owner 1001), never on the command line or the
   screen. In bash on the VPS run the line below, paste the token (it is not echoed) and press Enter:
   `read -rs T && printf '%s\n' "$T" | install -m 0400 -o 1001 /dev/stdin /opt/t-boards/secrets/ssr_push_github_token; unset T`.
   `printf` is a bash builtin, so the token is not in any process's arguments.
3. Map the workspace in `WORKSPACE_PRODUCTS` (see above); its product's entry in `instances/` names the repo and
   branch. The old form `SSR_PUSH_TARGETS=<workspaceId>=<owner>/<repo>@<branch>,…` still overrides for one more
   release; a malformed entry or a workspace named twice is left out, with one log line.
4. `cd /opt/t-boards && docker compose -p t-boards up -d app`.
5. Check, without printing the token:
   `docker compose -p t-boards exec -T app node -e 'let t = "", e = ""; try { t = require("fs").readFileSync(process.env.SSR_PUSH_GITHUB_TOKEN_FILE, "utf8").trim(); } catch (x) { e = x.code; } console.log(t ? "token: present" : "token: missing " + e, "| targets:", process.env.SSR_PUSH_TARGETS || "(none)")'`.
   `EACCES` means the file is not owned by 1001: run the `install` line of step 2 again.
   That the token may write to a repo (201; 401 — a wrong token, 403 or 404 — no write access to this repo). A read
   check is not enough: a public repo answers 200 to any token. The call makes one empty blob, which nothing refers to:
   `docker compose -p t-boards exec -T app node -e 'const t = require("fs").readFileSync(process.env.SSR_PUSH_GITHUB_TOKEN_FILE, "utf8").trim(); fetch("https://api.github.com/repos/<owner>/<repo>/git/blobs", { method: "POST", headers: { Authorization: "Bearer " + t }, body: JSON.stringify({ content: "", encoding: "utf-8" }) }).then(r => console.log(r.status))'`.
6. If a token was ever put into `.env` by the earlier instructions, revoke it on GitHub: a copy stays in `.env.prev`
   until the next `install.sh`.

The app reads the token file on every push, so a rotation is a new file, with no restart. Without the file the nightly
job logs one line `SSR push-back skipped: no GitHub token: …` and a rollback answers `push.reason: "not_configured"`.
A file that is not one token line (a second line, a space or a control character inside, over 255 characters) counts
as no token, with the same line.
`install.sh` keeps the `WORKSPACE_PRODUCTS` and `SSR_PUSH_TARGETS` lines of `.env` on every update, ships
`instances/` to `/opt/t-boards/instances`, and logs one line while the token file is missing. The old
`SSR_PUSH_GITHUB_TOKEN` variable is ignored (the token is in the file only), and so are `SSR_PUSH_GITHUB_REPO` and
`SSR_PUSH_GITHUB_BRANCH` (one repo for every workspace), each with a log line. Off again: delete the token file.

## Sign-in limits and mail (TB-31)

**Limiter.** Sign-in, sign-up, magic link and the fresh sign-in window (`/tb/reauth/*`) are limited per client IP on
every install: for example, 5 sign-ins per minute from one address, then `429` with `Retry-After`. The client IP is
read from `X-Forwarded-For` only when the peer is in `TRUSTED_PROXIES`. In `compose.yml` it is a constant:
`10.78.0.1/32,127.0.0.0/8,::1/128` — the `tb` bridge gateway, which is the peer of every request from `tls`, and
loopback. The rest of the `tb` subnet is not trusted, so postgres or backup cannot choose an address.

- If `TRUSTED_PROXIES` is empty, the app trusts only loopback and writes a warning at start. Behind any other proxy all
  clients then share one bucket: the 6th sign-in in a minute is refused for everybody. Another install behind a proxy
  sets `TRUSTED_PROXIES` to that proxy's address or subnet.
- The VPS host is trusted: any process on it that calls `127.0.0.1:5180` arrives as `10.78.0.1` and can set
  `X-Forwarded-For` to choose its bucket. Clients from the tunnel cannot: `tls` replaces their `X-Forwarded-For` with
  `$remote_addr` (`tls.conf.template`).
- One tunnel peer is one bucket: the Mac (`10.77.0.2`) shares its limits with everything behind it.
- Off: `DISABLE_AUTH_RATE_LIMIT=true` in `/opt/t-boards/.env`, then `docker compose -p t-boards up -d app`. The app
  warns at start while it is off. `install.sh` keeps the line.

**Mail.** Off until `SMTP_HOST` and `SMTP_FROM` are set; without it there are no sign-in codes, magic links or
password resets by mail.

1. Add to `/opt/t-boards/.env`: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_FROM`. An empty `SMTP_SECURE` means TLS
   from the first byte (port 465). A provider on 587 with STARTTLS needs `SMTP_SECURE=false`; STARTTLS stays required
   unless `SMTP_REQUIRE_TLS=false` (a local relay only).
2. Put the password into `/opt/t-boards/secrets/smtp_password` (0400, owner 1001), never on the command line:
   `install -m 0400 -o 1001 /dev/stdin /opt/t-boards/secrets/smtp_password`, then paste and Ctrl-D.
3. `cd /opt/t-boards && docker compose -p t-boards up -d app`.

The app waits at most 10 s for the connection and the greeting and 30 s on the socket. It never logs the SMTP
dialogue. `install.sh` keeps the `SMTP_*` lines and the password file on every update.

## Agents' MCP on the Mac (TB-105)

The agents reach t-boards through the MCP hub on the Mac. The hub runs `boards/packages/mcp/dist` of the main tAIBE
checkout (`infra/scripts/dev-ai/mcp-t-boards.sh`), not the image. A delivery updates only the server. If the delivery
changes `boards/packages/mcp` (a new tool or field), do this after it on the Mac:

1. `git pull` in the main tAIBE checkout, then `(cd boards/packages/mcp && pnpm run build)`.
2. Restart the t-boards child of the hub: `pkill -TERM -f 'node <tAIBE>/boards/packages/mcp/dist/index.js'`. The hub
   starts it again in a few seconds. Other hub servers keep running.
3. Sessions with a cached tool schema reconnect the hub (`/mcp`).

`npm run mcp-hub:status` and `mcp-hub:check` warn when the source is newer than the build or the running process is
older than the build. On 12.11 a stale build dropped `doneRef`, and no agent could request `close_task`.

## Products

`install.sh` seeds three products owned by the admin: HR Helper / Lavaeon, aiBoards&eval and Financial terminal.
aiBoards&eval carries the plan of t-boards, supertick-eval, the infrastructure, the admin host, ideas and goals as a
tree of cards (`TB-…`, `SE-…`, `OPS-…`, `ADM-…`, `IDEA-…`, `GL-…`) with their links and agent fields.
The card key is stored as the card's backlog id, so a later bundle adds new cards and links, brings cards nobody has
edited to the plan (journaled under `seed:products`, undone from the card's history) and leaves edited ones alone.

## Забор бэкапа без туннеля (OPS-173)

Туннель на Mac выключен с 22.12, и старая тяга `root@10.77.0.1` перестала работать. Теперь копия дампа уезжает
с VPS по публичному адресу и в зашифрованном виде:

- `offsite-encrypt.sh` (таймер `tb-offsite-encrypt.timer`, раз в сутки в 03:30 UTC) шифрует проверенный
  `/opt/t-boards/backups/latest.dump` открытым ключом age Mac в `/opt/t-boards/offsite`: `t-boards-<дата>.dump.age`
  и `latest.dump.age`, рядом `*.sha256`. Файл появляется под своим именем только целиком (`.part` → `mv`),
  старые суточные копии живут 3 дня.
- Каталог отдаёт учётная запись `tb-offsite`: оболочка `nologin`, в `authorized_keys` —
  `restrict,command="rrsync -ro /opt/t-boards/offsite"`. Она не даёт ни оболочки, ни записи, ни открытого дампа.
- На Mac `mac/pull-backup.sh` (LaunchAgent `space.hrhelper.t-boards-backup`, раз в 2 ч) забирает `latest.dump.age`
  и его sha256 с `d4dev.admin.hrhelper.space`, сверяет sha256, расшифровывает `~/.t-boards-backup/age.key`,
  проверяет `PGDMP` и кладёт `~/t-boards-backups/t-boards-<дата>.dump` (14 дней). Сбой забора виден владельцу
  уведомлением macOS, не чаще раза в сутки.

Порядок:

1. На Mac: `boards/deploy/vps/mac/backup-agent.sh key` — печатает ssh-ключ и `age1…`.
2. На VPS: `bash /opt/t-boards/offsite-setup.sh <age1…> "<ssh-ed25519 …>"`.
3. На Mac: `backup-agent.sh install`, дождаться первой строки `ok` в `~/t-boards-backups/pull.log`, затем
   `sh boards/deploy/vps/mac/restore-check.sh` на свежем дампе.
4. Только после этого старый ключ туннеля убрать: `bash /opt/t-boards/backup-key.sh --revoke`.

Проверка отказа: `ssh -i ~/.t-boards-backup/id_ed25519 -o IdentitiesOnly=yes tb-offsite@d4dev.admin.hrhelper.space "id"`
не даёт оболочки (`bad command`), а `rsync` может только читать каталог.

## Rollback

- **Release:** `cd /opt/t-boards && cp .env.prev .env && docker compose -p t-boards up -d`. `.env.prev` keeps the `.env`
  of the last release whose install ran to the end: `install.sh` writes that tag to `/opt/t-boards/.release-ok` at its
  last step and copies `.env` to `.env.prev` only when `.env` carries that tag (OPS-163). A release that fails after
  `write_files` never becomes `.env.prev`, and neither does the next failed release. A stand installed before OPS-163 has
  no `.release-ok`; its first update copies `.env` to `.env.prev` as before and the log says so. A dump taken before every
  update lies in `backups/pre-<tag>-*.dump`.
- **Stop everything:** `docker compose -p t-boards down`. Never add `-v`: the database volume is the only live copy.
- **WireGuard:** `systemctl disable --now wg-quick@wg0 && mv /etc/wireguard/wg0.conf /etc/wireguard/wg0.conf.off && rm -f /etc/sysctl.d/99-t-boards-wg.conf`.
  Stopping wg0 removes every rule. Each change by `wg-setup.sh` or `wg-issue.sh` keeps the previous config as
  `wg0.conf.bak-<time>`; only the newest three stay, since they hold the server PrivateKey. A re-run that changes nothing makes no copy. The three scripts take one
  lock, `wg0.conf.lock`, so they never rewrite the file over each other.
- **Backup key:** `bash /opt/t-boards/backup-key.sh --revoke` (или `sed -i '/t-boards-backup$/d' /root/.ssh/authorized_keys`) — ключ старой тяги по туннелю, OPS-173.
- **Restore from a dump** (since migration 0085, TB-28): roles are cluster-wide and a dump does not carry them, so
  create `oq_owner` and `oq_console` first (`NOLOGIN`, the `DO … IF NOT EXISTS` block of
  `apps/api/drizzle/0085_t_boards_oq_schema.sql`, also in `mac/restore-check.sh`), then `pg_restore` **without**
  `--no-owner`, so the schema `oq`, its tables and its function stay `oq_owner`'s. With `--no-owner` (as
  `mac/restore-check.sh` does on a throwaway container) they become `t_boards`'; the write guards still hold, since
  they check `session_user`. A full restore loads data before it creates the triggers. A data-only restore of the
  schema `oq` needs `--disable-triggers`: its triggers refuse every writer but `oq_console`. Then the runbook step of
  card (c) gives `oq_console` its `LOGIN` and password again. After any restore run `db-roles.sql` as `t_boards`
  (TB-150) so the restored objects belong to `t_boards_owner` and `t_boards_app` gets its grants again.
- **The owner queue in the backups** (from phase 2, TB-28): the boards dump carries `oq.*` — the owner's items, notes
  and answers. The Mac keeps the pulled dumps for 14 days (`mac/pull-backup.sh`), the same Mac and owner as the
  console's `ops.db` (assumed acceptable, coordinator 14.11). A rehearsal uses a synthetic base, never a copy of a prod
  dump (`docs/specs/owner-queue-move.md` §7).
- **Migration 0085 on a release rollback:** the previous image keeps the schema `oq` (drizzle has no down
  migrations). An empty `oq` is harmless; with data it stays the console's, and the previous image never reads it.

## Known limits

- Image uploads need S3 (`isStorageConfigured`). None is configured, so uploads are off. All data lives in Postgres
  and is covered by the dump.
- Memory limits (app 1 GB, postgres 256 MB, tls 64 MB, backup 128 MB) are provisional until the first day on the VPS
  is measured (R-005, TB-124). The day after a deploy: `systemd-run --unit=tb-mem-stats --collect
  /opt/t-boards/mem-stats.sh sample` (detached from SSH; stop early with `systemctl stop tb-mem-stats`), then
  `bash /opt/t-boards/mem-stats.sh report`. The report goes to the TB-124 card, and the new limits in `compose.yml`
  are the owner's decision. A local reference: app 237 MB idle and 337 MB at peak on 120 synthetic cards
  (`boards/docs/impl/impl-k6-measurements.md`).
- A device without `/etc/hosts` (a phone) needs a DNS override for the subdomain. There is no DNS server in the
  tunnel yet.
- The old tunnel backup pull key accepts only `10.77.0.2`, the first peer. The Mac has to be added first. Забор
  снаружи (OPS-173) в туннеле не нуждается и работает, пока sshd слушает публичный адрес; ключ `tb-offsite`
  читает только зашифрованный каталог.
- The memory proxy token travels as plain HTTP inside the tunnel. Whoever can listen on wg0 on the VPS can read it:
  root on the host, or a host-network container with `NET_RAW`. The `tls` container drops `NET_RAW`. The product's
  own host-network containers are outside this kit; the acceptance command above lists them. Root on the VPS can also
  read the secret file itself.
- From the VPS itself, `10.77.0.1:443` reaches the edge nginx: Docker's OUTPUT DNAT takes it. Local clients on the
  VPS (bot, runner) use `10.77.0.1:8443` or `127.0.0.1:5180`.
