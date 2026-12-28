# infra/agent-bridge — фаза 2 OPS-82: `ab-pty` / `ab-front` поверх tmux (только WireGuard)

> **Статус (2026-12-28):** ✅ фаза 2 — форки `ab-pty` (Go), `ab-back` (Python/FastAPI), `ab-front` (React/xterm) в
> `infra/agent-bridge/`; фаза 3 — установщик сервера в [`../agent-host/`](../agent-host/README.md).
> Разбор и приёмка — [`docs/integrations/agent-bridge/README.md`](../../docs/integrations/agent-bridge/README.md).
> Исходники и лицензии — [`UPSTREAM.md`](UPSTREAM.md) (MIT, `agent-bridges/ab*`).

Браузер и телефон видят окна ролей одним холстом; сессии живут в tmux-сервере ролей (`tmux -L agents`, фаза 1),
как и раньше, и остаются там, даже когда браузер или сам демон отключился.

```
browser/phone ──wg0/VPN──▶ ab-back :8420 (auth, JWT) ──▶ ab-pty 127.0.0.1:8421 ──▶ tmux -L agents attach (view)
```

## Что внутри

| Папка | Что это | Чего в форке нет / что изменено |
|---|---|---|
| `ab-pty/` | Go-демон PTY → WebSocket (форк `agent-bridges/ab-pty`) | см. раздел «Правки ab-pty» |
| `ab-back/` | Python/FastAPI: вход, реестр хостов, прокси PTY, статика `ab-front` | bind по умолчанию `127.0.0.1` (`AB_BACK_HOST`), `AB_BACK_JWT_SECRET_FILE`, отдача `ab-front/dist` |
| `ab-front/` | React + xterm.js: холст, мобильная клавиатура, тумбы | только активное окно на телефоне держит сокет; страница истории по запросу |

Лицензии — `LICENSE` в каждой папке (MIT). Точки входа апстрима и SHA — [`UPSTREAM.md`](UPSTREAM.md).

## Правки ab-pty против апстрима

- **Процессы без `/proc`** — `proc_linux.go` / `proc_darwin.go`: Linux читает `/proc`, macOS через
  `sysctl kern.proc.*` / `kern.procargs2` (`golang.org/x/sys/unix`), без вызова `ps`/`lsof` и без cgo
  (`GOOS=darwin CGO_ENABLED=0 go build`). `cwd` на macOS пуст (libproc требует cgo) — текущая папка сессии в
  tmux-режиме берётся из `#{pane_current_path}`.
- **tmux-хозяин** (`tmux.go`, `AB_PTY_TMUX=1` по умолчанию; `=0` — поведение апстрима):
  - демон не запускает `claude` и не создаёт новых окон — роли открывает `eval/tools/spawn_session.sh`
    (пропуск по памяти, доли, линейка — их контур); неизвестное имя окна → ошибка;
  - сессия = `tmux -L agents attach -t ab-<id>` через **свою grouped view-сессию** (`new-session -t =<session>`
    + `select-window -t <view>:<index>`): две вкладки на разные окна одного продукта не перетирают `current window`
    и размер друг друга; закрытие записи убивает только view-сессию (`kill-session -t <view>`), окно роли живёт;
  - `/api/pty` (список) показывает окна tmux живыми (`tmux:@N`), подключение к ним создаёт view на месте;
  - `restoreSessions` в tmux-режиме не вызывается: id окон после рестарта tmux-сервера повторяются, а список и
    так берётся из tmux;
  - статус «ждёт/работает/простой» — из `~/.claude/sessions/<pid>.json` (тот же источник, что у
    `team_status.py`), без forwarder хуков; `ensureHooksConfigured`/`ensureMCPConfigured`/`ensureAbSkillInstalled`
    выключены (`AB_PTY_MANAGE_HOST=1` их возвращает);
  - процессы сессии — дети `#{pane_pid}` (а не `tmux attach`).
- **Не берём `claudes`** и `--dangerously-skip-permissions`: запуск `claude` идёт без флага (иначе обходится
  merge-guard и хуки); `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1` для веб-терминала.
- **История — кольцо ≤ 256 КиБ на сессию** (`history.go`, `historyMaxBytes`): при подключении/`resize` клиент
  получает хвост ≤ 64 КиБ (`historyInitialBytes`) на границе UTF-8 и `history_meta` (`start/end/total/retained_start`);
  старше — по запросу `{"type":"history_request","before":<offset>,"limit":<bytes>}` → `{"type":"history",…}`.
  `ab-front` догружает чанк при прокрутке к верху (`onScroll`, `pendingBefore`).
- **permessage-deflate**: `Upgrader{EnableCompression: true}` + `EnableWriteCompression(true)`, а также
  `ws_per_message_deflate=True` в `ab-back` (uvicorn) и сжатие при проксировании.
- **Только WireGuard**: `AB_PTY_HOST` по умолчанию `127.0.0.1`; `wg0` (или `utunN` на macOS) разрешается в его IPv4;
  не-loopback адрес принимается только если он назначен `wg*`/`utun*` интерфейсу, `0.0.0.0`/`*` — отказ запуска
  (`bind.go`).
- **JWT из файла**: `AB_PTY_JWT_SECRET_FILE` (по умолчанию `/opt/ab/.jwt-secret`), файл 0600; `genjwt` тоже читает его
  из env. `admin/admin` в ab-pty нет; session-токены в tmux-режиме не инжектятся в attach.
- **SO_REUSEPORT** — `unix.SO_REUSEPORT` (15 на Linux, 0x200 на macOS), а не литерал 15.
- **SQLite** — `modernc.org/sqlite` (чистый Go) вместо cgo-`mattn/go-sqlite3`: кросс-сборка darwin проходит,
  бинарь ~18 МБ.

### Приёмка фазы 2 — чем проверено

| Пункт README | Замер/тест |
|---|---|
| история 64 КиБ при подключении, старше по запросу | `bridge_test.go`: `TestWebSocketAttachSendsTailAndServesOlder` (64 КиБ + `history_request`), `TestHistoryRingCapsAt256K` |
| кольцо ≤ 256 КиБ | `TestHistoryRingCapsAt256K`, `TestHistoryTailDropsPartialUTF8` |
| permessage-deflate | `TestUpgraderNegotiatesPerMessageDeflate` |
| на телефоне сокет только окна в фокусе | `ab-front`: `suspendAllExcept` в `MobileWindows.tsx` + `PtyConnection.suspend()` |
| `ab-pty` < 50 МБ RSS при 12 сессиях | живой замер: 12 `tmux attach`-сессий → `VmRSS` процесса `ab-pty` **15,5 МБ** (отдельные процессы `tmux attach` ~5 МБ каждый — это не RSS демона) |
| бандл `ab-front` ≤ 300 КиБ gzip | `check_bundle.py`: **209,1 КиБ** (npm ci + build) |
| процессы через sysctl/libproc, без `ps`/`lsof` | `proc_darwin.go`, сборка `GOOS=darwin` в CI |
| tmux attach изолирован по вкладкам, окно остаётся после detach | `bridge_test.go`: `TestTmuxAttachUsesIsolatedViewSession` (живой tmux) |
| неизвестное окно не создаётся | `TestTmuxFindWindowRefusesMissing` |
| статус без forwarder хуков | `TestTeamStatusFromClaudeSessionFile` |

## Запуск на Mac без Docker (Go-бинарь, статика, `uv`)

```bash
cd infra/agent-bridge/ab-pty
go build -o ab-pty .                                   # или CGO_ENABLED=0 GOOS=darwin go build

export AB_PTY_TMUX=1 AB_PTY_TMUX_SOCKET=agents
export AB_PTY_HOST=wg0                                 # или 127.0.0.1
export AB_PTY_JWT_SECRET_FILE=~/.config/taibe/ab-pty.jwt
test -f "$AB_PTY_JWT_SECRET_FILE" || { mkdir -p "$(dirname "$AB_PTY_JWT_SECRET_FILE")"; \
  head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$AB_PTY_JWT_SECRET_FILE"; chmod 600 "$AB_PTY_JWT_SECRET_FILE"; }
./ab-pty                                               # 127.0.0.1:8421 (AB_PTY_PORT)

cd ../ab-front && bash build.sh                        # npm ci && build && проверка ≤300 КиБ gzip
cd ../ab-back
export AB_BACK_DB_PATH=~/.config/taibe/ab-back.db AB_BACK_PORT=8420
export AB_BACK_PTY_URL=http://127.0.0.1:8421 AB_BACK_PTY_WS_URL=ws://127.0.0.1:8421
export AB_DEFAULT_USERNAME=owner AB_DEFAULT_PASSWORD='<придумайте>'   # без этих env сервер не стартует
uv sync --frozen && .venv/bin/python server.py         # 127.0.0.1:8420, отдаёт ../ab-front/dist
```

Локально: `http://127.0.0.1:8420`; с телефона — только через WireGuard (адрес `wg0`/TLS-терминатор `ab-back`,
наружу порты не публикуются).

## Тесты

```bash
(cd infra/agent-bridge/ab-pty && go test ./... && GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -o /tmp/ab-pty-darwin .)
(cd infra/agent-bridge/ab-front && npm ci && npm run build && python3 -I check_bundle.py)
(cd infra/agent-bridge/ab-back && uv sync --frozen && .venv/bin/python -I test_server.py)
python3 -I infra/agent-host/test_install.py
```

## Модель доверия и остаточные риски

- Периметр — WireGuard: `ab-pty` слушает `wg0`/loopback, `ab-back` по умолчанию loopback; вход в `ab-back` —
  пароль из env (`AB_DEFAULT_USERNAME`/`AB_DEFAULT_PASSWORD`), `admin/admin` не существует.
- Роли и демон на сервере живут под одним uid `agents` (как на Mac — один пользователь); секрет лежит в
  `/etc/ab-pty/jwt-secret` (0640 `root:agents`). Изоляция ролей друг от друга — доверие хоста + merge-guard:
  агенту запрещены `tmux send-keys/capture-pane/kill-*` и `ab-pty client sessions write|…`/`ab-pty kill`
  (`.claude/hooks/merge_guard_tmux.py`, `ABPTY`). Полное разделение uid демона и ролей (отдельный пользователь +
  ACL на сокет tmux) — следующий шаг, если периметр перестанет быть доверенным.
- DNS resolver mismatch в `Space` и mTLS-еплоки апстрима (`client-cert`) в этой фазе не включались.
- `ab-back` хранит JWT-секрет в SQLite, если `AB_BACK_JWT_SECRET_FILE` не задан; на сервере его задаёт
  `infra/agent-host/install.sh`.
