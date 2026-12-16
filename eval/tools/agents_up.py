#!/usr/bin/env python3
"""Сервисы сессий одной командой (OPS-82): MCP-хаб, сервер tmux ролей, окна сервисов в tmux, сводка.

  python3 -I eval/tools/agents_up.py            включить разработку: службы, хаб, tmux, окна сервисов, Ollama, роли
  python3 -I eval/tools/agents_up.py --attach   то же, роли — в фоне, а это окно Terminal — окно ролей (ярлык «ВКЛ»)
  python3 -I eval/tools/agents_up.py --status   только сводка
  python3 -I eval/tools/agents_up.py --down     выключить разработку (спросит, если живы сессии Claude; --yes — нет)
  … --harness ask|claude|glm-code               главный исполнитель ролей (harness.py; ярлык «ВКЛ» — окно выбора)
Ярлыки «Разработка ВКЛ/ВЫКЛ» на рабочем столе и автозагрузка — dev_power.py install.

Процессы держит launchd (подъём после сбоя), а не tmux: окна сессии `ops` в сервере `tmux -L agents` только
показывают сервисы — журналы хаба, Нерва и memguard, проверку headroom раз в 15 с. Владелец видит роли и сервисы
в одном окне (`tmux -L agents attach`, `Ctrl-b s` — сессии продуктов и ops), в том числе с телефона по SSH.
Роли не открываются и не снимаются: это spawn_session.sh. Повторный запуск ничего не дублирует.
Исполнитель (владелец 16.12): роли идут на claude или на glm-code одним процессом; «ВЫКЛ» гасит оба контура — сервер
ролей, прокси GLM (:8788, :8792) и tmux-сессии прежних ярлыков GLM Code (glm, glm-taibe).
"""
import argparse
import hashlib
import os
import shlex
import socket as sock
import subprocess
import time
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import tmux_host as T  # noqa: E402
import dev_power as D  # noqa: E402
import harness as H  # noqa: E402
import team_status as TS  # noqa: E402
import team_plan as TP  # noqa: E402

OPS = "ops"
CANCEL = 3  # окно выбора исполнителя закрыто «Отмена»: ничего не включено (ярлык печатает это, а не «роли работают»)
GLM_PORTS = {8792: "glm-proxy"}  # прокси GLM (~/.local/bin/glm-headroom): рерайт и подмена ключа; headroom — общий :8787
# «ВЫКЛ» снимает и прежние: 8790 — рерайт до 16.12 (порт занят UI консилиума), 8788 — свой headroom GLM до варианта А
GLM_OLD_PORTS = {8790: "glm-proxy до 16.12", 8788: "headroom GLM до 16.12"}
GLM_TMUX = ("glm-taibe", "glm")  # сессии сервера tmux по умолчанию от прежних ярлыков «GLM Code ВКЛ» и glm-tmux


def hub_script():
    """infra/scripts/dev-ai/mcp-hub.sh основного checkout (хаб обслуживает только его, from_main_only)."""
    f = T.layer_tools().parents[1] / "infra" / "scripts" / "dev-ai" / "mcp-hub.sh"
    return f if f.is_file() else None


def ops_windows():
    """Окно → команда. Только чтение: журналы и проверка порта; процессы сервисов здесь не запускаются."""
    logs = Path.home() / "Library" / "Logs"
    nerve = T.layer_tools().parent / "nerve" / "state" / "nerve.log"
    health = ("while :; do printf '\\033[2J\\033[H'; date '+%H:%M:%S'; "
              "curl -s -m 3 -o /dev/null -w 'headroom :8787 /readyz → %{http_code}\\n' http://127.0.0.1:8787/readyz; "
              "curl -s -m 3 -o /dev/null -w 'MCP-хаб  :3050 /health → %{http_code}\\n' http://127.0.0.1:3050/health; "
              "lsof -nP -iTCP:8787 -sTCP:LISTEN | tail -n +2; sleep 15; done")
    return [("health", health),
            ("hub", f"tail -n 40 -F {shlex.quote(str(logs / 'hr-helper-mcp-hub' / 'hub.log'))}"),
            ("nerve", f"tail -n 40 -F {shlex.quote(str(nerve))}"),
            ("memguard", f"tail -n 40 -F {shlex.quote(str(Path.home() / '.claude' / 'memguard' / 'memguard.err.log'))}"),
            ("team", f"tail -n 40 -F {shlex.quote(str(logs / 'taibe-team.log'))}")]  # роли открываются: что и почему


def open_ops():
    """Сессия ops с окном на сервис. Окно с этим именем и той же командой не трогается (повторный запуск не множит
    окна); с другой командой (пути сменились после мёржа) — перезапускается на месте."""
    # Команду окна tmux хранит с экранированием — сравнивается хеш в опции окна @cmd.
    out = T.tmux("list-windows", "-t", f"={OPS}", "-F", "#{window_id}\t#{window_name}\t#{@cmd}").stdout
    have = {r[1]: (r[0], r[2]) for r in (ln.split("\t") for ln in out.splitlines()) if len(r) == 3}
    shell = shlex.quote(os.environ.get("SHELL") or "/bin/zsh")
    for name, cmd in ops_windows():
        run = f"exec {shell} -l -c {shlex.quote(cmd)}"
        tag = hashlib.sha1(run.encode()).hexdigest()[:12]
        if name in have:
            wid, old = have[name]
            if old != tag:
                T.tmux("respawn-window", "-k", "-t", wid, run)
                T.tmux("set-option", "-w", "-t", wid, "@cmd", tag)
            continue
        fmt = ("-P", "-F", "#{window_id}")
        if T.tmux("has-session", "-t", f"={OPS}").returncode == 0:
            r = T.tmux("new-window", "-d", *fmt, "-t", f"={OPS}:", "-n", name, run)
        else:
            r = T.tmux("new-session", "-d", *fmt, "-s", OPS, "-n", name, "-x", "200", "-y", "50", run)
        if r.returncode == 0 and r.stdout.strip():
            T.tmux("set-option", "-w", "-t", r.stdout.strip(), "@cmd", tag)


def port_open(port):
    with sock.socket() as s:
        s.settimeout(1)
        return s.connect_ex(("127.0.0.1", port)) == 0


def loaded(label):
    return subprocess.run(["launchctl", "print", f"gui/{os.getuid()}/{label}"], capture_output=True).returncode == 0


def summary():
    # headroom не ставится отсюда: переключение снимает процесс на :8787 — это решение, а не подъём (install).
    hr = "python3 -I infra/headroom/developer/headroom_launchd.py " + (
        "status" if loaded("space.hrhelper.headroom") else "install — сейчас не под launchd")
    agents, apps_on, _ = D.config()
    rows = [("сервер tmux ролей", T.server_info() is not None, f"tmux -L {T.socket()} attach"),
            ("MCP-хаб :3050", port_open(3050), "infra/scripts/dev-ai/mcp-hub.sh status"),
            ("headroom :8787", port_open(8787) and loaded("space.hrhelper.headroom"), hr),
            ("Нерв", loaded("space.hrhelper.nerve"), "spawn_session.sh --status")]
    rest = [a for a in agents if a not in ("space.hrhelper.headroom", "space.hrhelper.agents-tmux",
                                           "space.hrhelper.nerve")]
    rows += [(a.split(".")[-1], loaded(a), "launchctl print gui/$(id -u)/" + a) for a in rest]
    rows += [(D.APPS[b], D.app_running(b), f"open -b {b}") for b in apps_on]
    if H.current() == "glm-code":
        rows += [(f"GLM {what} :{port}", port_open(port), "~/.local/bin/glm-headroom") for port, what in GLM_PORTS.items()]
    print(f"  · исполнитель ролей: {H.LABELS[H.current()]} — сменить: «Разработка ВЫКЛ», затем «ВКЛ»")
    for name, ok, hint in rows:
        print(f"  {'✓' if ok else '✗'} {name:<24} {hint}")
    print("  · Docker не запускается (тесты) — открыть вручную")
    wins = T.tmux("list-windows", "-a", "-F", "#{session_name}").stdout.split()
    print(f"  окна: ролей {sum(1 for s in wins if s != OPS)}, сервисов {wins.count(OPS)}")
    return 0 if all(ok for _, ok, _ in rows) else 1


def mem():
    free = TS.Sys().mem_free()
    return "—" if free is None else f"{free}%"


def hub_cmd(verb, timeout):
    """mcp-hub.sh start|stop; таймаут не обрывает остальное включение и выключение."""
    hub = hub_script()
    if not hub:
        return False
    try:
        r = subprocess.run(["bash", str(hub), verb], cwd=str(hub.parents[3]), timeout=timeout,
                           stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    except subprocess.TimeoutExpired:
        print(f"  ✗ хаб MCP: {verb} дольше {timeout} с — infra/scripts/dev-ai/mcp-hub.sh status")
        return False
    return r.returncode == 0


def down(yes):
    """Выключить разработку (dev_power): что закроется и что останется — до вопроса."""
    def ask(q):
        if yes:
            return True
        if not sys.stdin.isatty():
            print(f"{q} — не из терминала, нужен --yes")
            return False
        return input(f"{q} [y/N] ").strip().lower() in ("y", "yes", "д", "да")

    n = TS.live_sessions(TS.Sys())
    roles = [w for w in T.tmux("list-windows", "-a", "-F", "#{session_name}:#{window_name}").stdout.split()
             if not w.startswith(OPS + ":")]
    print("Будет закрыто: " + (f"роли в tmux ({', '.join(roles)}), " if roles else "")
          + "headroom, хаб MCP и serena, Нерв, службы досок, Docker, Ollama, контур GLM (прокси, tmux glm).")
    if n:
        print(f"Сессий Claude сейчас: {n}. Те, что вне tmux, не закроются: они держат память и до «ВКЛ» останутся "
              "без API (headroom) и MCP. Роли «ВКЛ» откроет снова по плану команды (12, доли — из очереди).")
    if (n or roles) and not ask("Выключить разработку?"):
        print("отменено")
        return 1
    if D.wait_quiet(print) and not ask("Работают git или evolve — выключить всё равно?"):
        print("отменено")
        return 1
    before = mem()
    D.agents_off(print)  # первым снимается сторож команды — он не откроет роли заново
    glm_off(print)
    stopped = hub_cmd("stop", 120) and not port_open(3050)
    print(f"  {'✓' if stopped else '✗'} хаб MCP и serena " + ("остановлены" if stopped else "не остановились"))
    D.apps_off(print, ask)
    time.sleep(3)  # Docker и Ollama отдают память не сразу
    print(f"Разработка выключена. Свободно памяти: {before} → {mem()}.")
    left = D.leftovers()
    if left:
        print("Осталось (запущено руками): " + ", ".join(f"{k} {n} шт. ~{mb} МБ" for k, (n, mb) in left.items())
              + ". Для кино закройте их сами.")
    print("Остались службы: memguard, резервные копии, WireGuard. Включить — «Разработка ВКЛ» или вход в систему.")
    return 0


def glm_off(log):
    """Контур GLM — при любом исполнителе: tmux-сессии прежних ярлыков (сервер по умолчанию), GLM-помощник (`tmux -L
    glm-helper`) и прокси :8792/:8788 (и прежний :8790).
    Процесс порта снимается, только если это наш прокси (команда glm-proxy/server.mjs или headroom proxy)."""
    for name in GLM_TMUX:
        if D.run(T.tmux_bin(), "kill-session", "-t", f"={name}").returncode == 0:
            log(f"  ✓ tmux-сессия {name} (GLM) закрыта")
    if D.run(T.tmux_bin(), "-L", D.HELPER_TMUX, "kill-server").returncode == 0:  # ярлык «GLM-помощник»
        log("  ✓ GLM-помощник остановлен")
    for port, what in {**GLM_PORTS, **GLM_OLD_PORTS}.items():
        for pid in D.run("lsof", "-nP", "-t", f"-iTCP:{port}", "-sTCP:LISTEN").stdout.split():
            cmd = D.run("ps", "-o", "command=", "-p", pid).stdout
            if pid.isdigit() and any(k in cmd for k in ("glm-proxy", "server.mjs", "headroom")):
                D.run("kill", pid)
                log(f"  ✓ GLM {what} :{port} остановлен (pid {pid})")


def glm_on(log):
    """Исполнитель glm-code: прокси-контур до ролей (glm-headroom идемпотентен: живой — не трогает)."""
    tool = Path.home() / ".local" / "bin" / "glm-headroom"
    if not os.access(tool, os.X_OK):
        log(f"  ✗ нет {tool} — роли GLM пойдут в Z.AI напрямую, возможны 400 [1210] (SE-233)")
        return
    r = D.run(str(tool), timeout=60)  # 1 — glm-proxy :8792 жив (маршрут через :8787 решает glm-code), 2 — прямо в Z.AI
    if r.returncode > 2:
        log(f"  ✗ прокси GLM не поднялся ({r.returncode}) — glm-code поднимет его сам при старте роли")
        return
    log(f"  {'✓' if r.returncode <= 1 else '✗'} GLM API через {r.stdout.strip() or '?'}")


def live_roles():
    return [w for w in T.tmux("list-windows", "-a", "-F", "#{session_name}").stdout.split() if w != OPS]


def pick(want):
    """Исполнитель на это включение: ask — окно выбора (прошлый выбор по умолчанию), имя — сразу. None — отмена.
    Роли уже работают — ask не спрашивает (повторный «ВКЛ» только открывает окно ролей): команда не смешивает
    исполнителей; сменить — «ВЫКЛ», затем «ВКЛ». Явное имя при живых ролях: они доработают на прежнем."""
    before, roles = H.current(), live_roles()
    if want == "ask" and roles:
        print(f"исполнитель: {H.LABELS[before]} (роли работают: {len(roles)}) — сменить: «Разработка ВЫКЛ», затем «ВКЛ»")
        return before
    got = H.ask() if want == "ask" else H.choose(want)
    if got and got != before:
        print(f"исполнитель: {H.LABELS[before]} → {H.LABELS[got]}"
              + (f". Живые роли ({len(roles)}) доработают на {H.LABELS[before]}; сменить сразу — «Разработка ВЫКЛ», "
                 "затем «ВКЛ»" if roles else ""))
    return got


def team_bg():
    """Команда ролей в фоне (ярлык «ВКЛ»): окно сразу становится окном tmux, роли появляются в нём по мере открытия.
    Роли открывает задача launchd входа (dev-up: этот же файл без --attach, все роли без предела): release, открытый
    задачей, получает Контроль (lineage seat ждёт задачу launchd, SE-155). Задача не запустилась — прежний фон: роли
    откроются, Контроль — s-пунктом владельцу. Запуск, заставший сторожа за работой, выходит по замку team.lock."""
    r = D.run("launchctl", "kickstart", f"{D.domain()}/{D.LABEL_UP}")  # работает — kickstart без -k ничего не делает
    if r.returncode == 0:
        print(f"  роли открываются в фоне — появятся окнами tmux; ход — {D.home() / 'Library' / 'Logs'}"
              "/taibe-dev-up.log")
        return
    log = D.home() / "Library" / "Logs" / "taibe-team.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    with open(log, "a", encoding="utf-8") as out:
        subprocess.Popen([sys.executable, "-I", "-u", str(Path(__file__).resolve().parent / "team_plan.py"), "up"],
                         stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
    print(f"  задача {D.LABEL_UP} не запустилась ({(r.stderr or '').strip() or r.returncode}): роли открываются в "
          f"фоне, Контроль новому release — s-пунктом владельцу; ход — {log}")


def attach(ok):
    """Это окно Terminal становится окном ролей (`tmux -L agents attach`). Сводка с ✗ — сначала Enter: иначе tmux
    закроет её экраном ролей. Возврат — окно ролей не открыто или из него вышли; ярлык допечатает строку о закрытии."""
    if T.server_info() is None:
        print("  сервер tmux не отвечает — окно ролей не открыть; роли откроются окнами Terminal")
        return 1
    if os.environ.get("TMUX"):
        print("  это окно уже внутри tmux: все окна — Ctrl+b, затем w")
        return 0
    if not ok and sys.stdin.isatty():
        try:
            input("  выше ✗ — что не поднялось. Enter — открыть окно ролей: ")
        except (EOFError, KeyboardInterrupt):
            print("\n  окно ролей не открыто — открыть: tmux -L agents attach")
            return 1
    print("  окно ролей: Ctrl+b, затем w — все окна; Ctrl+b, затем d — выйти (роли работают дальше)")
    cmd = [T.tmux_bin(), "-L", T.socket(), "attach"]
    T.claim_attach()  # отметка свежая: ожидание Enter могло быть дольше ATTACH_GAP
    try:
        os.execvp(cmd[0], cmd)
    except OSError:
        print(f"  окно ролей не открылось — открыть вручную: {' '.join(cmd)}")
    return 1


def main(argv=None):
    ap = argparse.ArgumentParser(prog="agents_up.py", description=(__doc__ or "").split("\n", 1)[0])
    ap.add_argument("--status", action="store_true", help="только сводка")
    ap.add_argument("--down", action="store_true", help="выключить разработку (dev_power.py)")
    ap.add_argument("--yes", action="store_true", help="с --down: не спрашивать про живые сессии")
    ap.add_argument("--no-team", action="store_true", help="только службы, без команды ролей")
    ap.add_argument("--attach", action="store_true", help="роли в фоне, затем это окно — окно ролей tmux (ярлык «ВКЛ»)")
    ap.add_argument("--harness", choices=("ask",) + H.NAMES, help="главный исполнитель ролей; ask — окно выбора")
    a = ap.parse_args(argv)
    if a.down:
        return down(a.yes)
    if a.harness and not a.status and not pick(a.harness):
        print("Разработка не включена — исполнитель не выбран.")
        return CANCEL
    if not a.status:
        if a.attach:
            T.claim_attach()  # роль, открытая сторожем до подключения окна, не откроет второе окно Terminal
        D.agents_on(print)  # снятые «ВЫКЛ» службы — обратно (headroom первым)
        if T.ensure() == 0:
            open_ops()
        D.apps_on(print)
        if not port_open(3050):  # последним: старт хаба с serena — до минуты, остальное его не ждёт
            hub_cmd("start", 300)
        if H.current() == "glm-code":
            glm_on(print)
        D.trim_log("taibe-dev-up.log")
        D.trim_log("taibe-team.log")
        if a.attach and not a.no_team:
            team_bg()
        elif not a.no_team:
            TP.up(log=print)  # роли по продуктам: 12 (доли — из очереди владельца), при нехватке памяти — 10
    rc = summary()
    return attach(rc == 0) if a.attach and not a.status else rc


if __name__ == "__main__":
    sys.exit(main())
