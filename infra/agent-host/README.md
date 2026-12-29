# infra/agent-host — фаза 3 OPS-82: подготовка сервера (Debian/Ubuntu)

Установщик готовит VPS под роли агентов: tmux, пользователь `agents` без доступа к `docker.sock` прода, slice с
лимитами, tmux-сервер в slice и `ab-pty` на WireGuard-интерфейсе. Сам сервер выбирается позже (решение владельца
16.11) — скрипт проверен в Linux-контейнере (dry-run и установка в отдельный корень).

```bash
sudo bash infra/agent-host/install.sh --profile 8g --binary /usr/local/bin/ab-pty
sudo bash infra/agent-host/install.sh --check
sudo bash infra/agent-host/install.sh --uninstall
bash infra/agent-host/install.sh --dry-run --profile 4g        # только печать юнитов, ничего не меняет
```

Профили (`docs/integrations/agent-bridge/README.md`, фаза 3):

| Профиль | VPS | MemoryHigh | MemoryMax | MemorySwapMax | CPUQuota | TasksMax | max_sessions |
|---|---|---|---|---|---|---|---|
| `4g` | 4 ГБ, 2 vCPU | 2.8G | 3.2G | 512M | 150% | 2048 | 8, тяжёлые гейты запрещены |
| `8g` | 8 ГБ, 4 vCPU | 6G | 6.8G | 1G | 300% | 4096 | 12 и один гейт |

## Что создаёт

| Файл | Что |
|---|---|
| `/etc/systemd/system/agents.slice` | `MemoryHigh/MemoryMax/MemorySwapMax/CPUQuota/TasksMax` по профилю |
| `/etc/systemd/system/agents-tmux.service` | tmux-сервер ролей (`tmux -L agents`) под `User=agents`, `Slice=agents.slice`, `OOMScoreAdjust=-500`, `OOMPolicy=continue` |
| `/etc/systemd/system/ab-pty.service` | `ab-pty`: `AB_PTY_HOST=wg0`, `AB_PTY_TMUX=1`, `AB_PTY_TMUX_SOCKET=agents`, `AB_PTY_DATABASE=/var/lib/ab-pty/sessions.db`, `AB_PTY_JWT_SECRET_FILE=/etc/ab-pty/jwt-secret`, `After=wg-quick@wg0.service`, `Slice=agents.slice`, `OOMScoreAdjust=-500` |
| `/etc/ab-pty/jwt-secret` | 48 байт hex, 0640 `root:agents`, генерируется, если файла нет |
| `/etc/profile.d/agents-oom.sh` | в TMUX-сессии выставляет `oom_score_adj` +500 детям (claude/tsc) — OOM снимает их, не tmux-сервер |
| пользователь `agents` | `--system`, home `/home/agents`, shell `/bin/bash`; при установке и в `--check` из группы `docker` исключается/проверяется (доступа к `docker.sock` прода нет) |

Отличие от буквы README: tmux-сервер поднимается **системным** юнитом с `Slice=agents.slice`, а не
`systemd-run --user --slice=agents.slice` — юниты `--user` живут под `user-<uid>.slice` и лимитов системного
`agents.slice` не наследовали бы (линза ресурсов). Лимиты и `OOMScoreAdjust` те же.

## Порядок на сервере

1. WireGuard поднят (`wg-quick@wg0`), интерфейс `wg0` с IPv4 есть — `ab-pty` разрешает `AB_PTY_HOST=wg0` в этот адрес
   и отказывается стартовать, если адрес не на WireGuard-интерфейсе.
2. `install.sh --profile 8g --binary <путь к ab-pty>`; бинарь собирается из `infra/agent-bridge/ab-pty`
   (`CGO_ENABLED=1 go build` или готовый linux-артефакт).
3. Роли открывает `spawn_session.sh`/`tmux_host.py` в сессии `tmux -L agents` под тем же пользователем `agents`.
4. `ab-back` — отдельным юнитом/процессом (loopback, `AB_BACK_PTY_URL=http://<wg0-ip>:8421` или loopback-прокси),
   вход по паролю из env, наружу — только через WireGuard/TLS.

## Проверка

```bash
python3 -I infra/agent-host/test_install.py                         # dry-run, установка в temp-корень, --check
AGENT_HOST_DOCKER_TEST=1 python3 -I infra/agent-host/test_install.py  # + debian:bookworm в docker
```
