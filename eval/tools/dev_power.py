#!/usr/bin/env python3
"""Разработка на Mac: включить, выключить, ярлыки и автозагрузка (OPS-82, владелец 16.11).

Включить (`agents_up.py`, ярлык «Разработка ВКЛ» — `--attach`: роли в фоне, окно ярлыка становится окном ролей tmux;
вход в систему — без окна): службы launchd из system.dev.agents
(instances/_shared.json) загружаются, если их сняли; сервер tmux ролей и окна сервисов; приложения
system.dev.apps_on (Ollama); хаб MCP, если молчит; затем команда ролей по продуктам (team_plan.py up: 12 ролей,
доли — из очереди владельца, при нехватке памяти — 10). Docker не запускается — он для тестов. Сторож
space.hrhelper.team-keeper раз в 10 мин доводит команду до плана.
Выключить (`agents_up.py --down`, ярлык «Разработка ВЫКЛ»): ждёт конца git и evolve; те же службы снимаются
(launchctl bootout — до «ВКЛ» или следующего входа), хаб и serena останавливаются, приложения system.dev.apps_off
закрываются (Docker — только без работающих контейнеров или с подтверждением). Остаются memguard, резервные копии,
WireGuard и то, что запущено руками: сессии Claude вне tmux, claude-mem, VS Code — их список с памятью печатается.
Роли в tmux закрываются; «ВКЛ» открывает их снова по плану команды.
Код при входе — из основного checkout (как Нерв и хуки): доверие то же.

  python3 -I eval/tools/dev_power.py install     ярлыки, автозагрузка (space.hrhelper.dev-up) и сторож команды
  python3 -I eval/tools/dev_power.py uninstall   убрать ярлыки, автозагрузку и сторож (службы не трогаются)
"""
import os
import plistlib
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS))
import tmux_host as T  # noqa: E402

LABEL_UP = "space.hrhelper.dev-up"
LABEL_KEEPER = "space.hrhelper.team-keeper"  # в system.dev.agents: «ВЫКЛ» снимает его, «ВКЛ» возвращает
DESKTOP_ON, DESKTOP_OFF = "Разработка ВКЛ.command", "Разработка ВЫКЛ.command"
GLM_ON, GLM_OFF = "GLM Code ВКЛ.command", "GLM Code ВЫКЛ.command"
FIRST = "space.hrhelper.headroom"  # включение: сначала API сессий; выключение — он последним
LABEL_RE = re.compile(r"space\.hrhelper\.[a-z0-9-]+")
APPS = {"com.electron.ollama": "Ollama", "com.docker.docker": "Docker"}  # config только выбирает из них
WAIT_BUSY = 30  # с: ждать конца git и evolve перед выключением


def home():
    custom = os.environ.get("TAIBE_DEV_HOME") if os.environ.get("TAIBE_DEV_TEST") == "1" else None
    return Path(custom or Path.home())


def config():
    sys.path.insert(0, str(TOOLS.parent / "nerve"))
    try:
        import products as P
        dev = (P.load()[0].get("system") or {}).get("dev") or {}
    except Exception as exc:  # noqa: BLE001 — копия слоя без instances/
        print(f"dev_power: system.dev не прочитан ({exc.__class__.__name__}) — службы не трогаю", file=sys.stderr)
        dev = {}
    agents = [a for a in dev.get("agents") or [] if isinstance(a, str) and LABEL_RE.fullmatch(a)]
    agents.sort(key=lambda a: a != FIRST)
    apps = [[b for b in dev.get(k) or [] if b in APPS] for k in ("apps_on", "apps_off")]
    return agents, apps[0], apps[1]


def run(*cmd, timeout=60):
    try:
        return subprocess.run(list(cmd), capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as exc:
        return subprocess.CompletedProcess(cmd, 124, "", str(exc))


def domain():
    return f"gui/{os.getuid()}"


def plist(label):
    return home() / "Library" / "LaunchAgents" / f"{label}.plist"


def loaded(label):
    return run("launchctl", "print", f"{domain()}/{label}").returncode == 0


def plist_ok(label):
    """Свой plist: владелец — этот пользователь, не пишется группой и другими, Label = имя файла."""
    p = plist(label)
    try:
        st = p.stat()
        lab = plistlib.loads(p.read_bytes()).get("Label")
    except (OSError, ValueError, plistlib.InvalidFileException):
        return False
    return st.st_uid == os.getuid() and not st.st_mode & 0o022 and lab == label


def agents_on(log):
    ok = True
    for label in config()[0]:
        if loaded(label):
            continue
        if not plist_ok(label):
            log(f"  · {label}: нет своего plist — пропускаю")
            continue
        r = run("launchctl", "bootstrap", domain(), str(plist(label)))
        ok = ok and r.returncode == 0
        log(f"  {'✓' if r.returncode == 0 else '✗'} {label} загружена" + ("" if r.returncode == 0 else f": {r.stderr.strip()}"))
    return ok


def agents_off(log):
    for label in reversed(config()[0]):
        if loaded(label):
            r = run("launchctl", "bootout", f"{domain()}/{label}")
            log(f"  {'✓' if r.returncode == 0 else '✗'} {label} снята" + ("" if r.returncode == 0 else f": {r.stderr.strip()}"))


def osa(script, bundle, timeout=60):
    """AppleScript с bundle id аргументом, не в тексте скрипта."""
    return run("osascript", "-e", "on run argv", "-e", script, "-e", "end run", bundle, timeout=timeout)


def app_running(bundle):
    return osa("return (application id (item 1 of argv) is running) as text", bundle, 15).stdout.strip() == "true"


def apps_on(log):
    for b in config()[1]:
        if not app_running(b):
            r = run("open", "-g", "-b", b)
            log(f"  {'✓' if r.returncode == 0 else '✗'} {APPS[b]} запущено")


def docker_busy():
    r = run("docker", "ps", "-q", timeout=15)
    return r.returncode == 0 and bool(r.stdout.strip())


def apps_off(log, ask):
    for b in config()[2]:
        if not app_running(b):
            continue
        if b == "com.docker.docker" and docker_busy() and not ask("В Docker работают контейнеры (тесты, стенд HR) — закрыть Docker?"):
            log("  · Docker оставлен: работают контейнеры")
            continue
        osa("tell application id (item 1 of argv) to quit", b)
        gone = any(not app_running(b) or time.sleep(1) for _ in range(10))
        log(f"  {'✓' if gone else '✗'} {APPS[b]} " + ("закрыто" if gone else "не закрылось — закройте вручную"))


def busy():
    """Процессы, которые нельзя рвать: git (index.lock) и ночной evolve."""
    r = run("pgrep", "-fl", r"(^|/)git( |$)|evolve/daily\.py")
    return [ln for ln in r.stdout.splitlines() if ln.strip()]


def wait_quiet(log):
    for _ in range(WAIT_BUSY):
        b = busy()
        if not b:
            return []
        time.sleep(1)
    log(f"  ждал {WAIT_BUSY} с, работают: " + "; ".join(x[:80] for x in busy()))
    return busy()


def leftovers():
    """Что осталось после «ВЫКЛ» (запущено руками): имя → (число, МБ)."""
    r = run("ps", "-axo", "rss=,command=")
    groups = {"сессии Claude": r"(^|/)claude( |$)", "claude-mem": r"claude-mem|chroma-mcp",
              "VS Code": r"Visual Studio Code|Code Helper"}
    out = {}
    for ln in r.stdout.splitlines():
        rss, _, cmd = ln.strip().partition(" ")
        for name, pat in groups.items():
            if rss.isdigit() and re.search(pat, cmd):
                n, mb = out.get(name, (0, 0))
                out[name] = (n + 1, mb + int(rss) // 1024)
                break
    return out


def python():
    """Интерпретатор для ярлыков и входа: не из venv (его могут удалить)."""
    if sys.prefix != sys.base_prefix:
        base = Path(sys.base_prefix) / "bin" / "python3"
        if base.exists():
            return str(base)
    return sys.executable if os.path.isabs(sys.executable) else "/usr/bin/python3"


def desktop_text(down):
    up = T.layer_tools() / "agents_up.py"
    return "\n".join([
        "#!/bin/zsh",
        "# Пишет eval/tools/dev_power.py install — правка руками перезапишется.",
        f"echo 'Разработка: {'выключаю' if down else 'включаю — это окно станет окном ролей (tmux)'}…'",
        f"{shlex.quote(python())} -I {shlex.quote(str(up))}" + (" --down" if down else " --attach"),
        "echo; echo " + ("'Готово — окно можно закрыть.'" if down else "'Окно можно закрыть — роли работают дальше.'"),
        "",
    ])


def glm_desktop_text(down):
    """Ярлыки GLM Code: как «Разработка ВКЛ/ВЫКЛ», но поднимают glm-tmux (eval/tools/glm_tmux.sh).

    ВКЛ: glm-sync → карточка роли в системном промпте → квота → tmux glm-taibe с нонстоп-воркером
    (панель 0 — цикл --resume, панель 1 — консоль, + статус-панель квоты). ВЫКЛ: погасить сессию.
    """
    repo = Path(__file__).resolve().parents[2]
    if down:
        return "\n".join([
            "#!/bin/zsh",
            "# Пишет eval/tools/dev_power.py install — правка руками перезапишется.",
            "# GLM Code ВЫКЛ — остановить процесс tAIBE на GLM (сессия tmux glm-taibe).",
            "echo 'GLM Code: выключаю сессию glm-taibe…'",
            "if tmux kill-session -t '=glm-taibe' 2>/dev/null; then",
            "  echo 'Сессия glm-taibe закрыта. Веб-панель (glm-web) продолжает работать.'",
            "else",
            "  echo 'Сессии glm-taibe не было — уже выключено.'",
            "fi",
            "read -r -p \"Enter — закрыть окно. \" _",
            "",
        ])
    return "\n".join([
        "#!/bin/zsh",
        "# Пишет eval/tools/dev_power.py install — правка руками перезапишется.",
        "# GLM Code ВКЛ — полный процесс tAIBE на GLM; панель 0 — нонстоп-воркер (цикл --resume,",
        "# отравленную 400 [1210] сессию меняет на новую), панель 1 — консоль, + статус-панель квоты.",
        f"R={shlex.quote(str(repo))}",
        'cd "$R" || { echo "Нет папки $R"; read -r -p "Enter — закрыть окно. " _; exit 1; }',
        "",
        "echo 'GLM Code: переношу данные из Claude Code (правила, память, MCP, доверение)…'",
        "~/.local/bin/glm-sync",
        "",
        'cat process/prompts/GLM-HELPER.md process/prompts/WORK-LOOP.md > "$HOME/.glm-code/system-prompt.md" 2>/dev/null \\',
        "  && echo 'GLM Code: карточка роли и рабочий цикл — в системном промпте.' \\",
        "  || echo 'GLM Code: ВНИМАНИЕ — нет process/prompts/GLM-HELPER.md или WORK-LOOP.md.'",
        "",
        "python3 -I .claude/scripts/glm_quota.py quota 2>/dev/null || true",
        "",
        "# SE-233: Z.AI отвергает блоки tool_reference в истории сообщений (400 [1210]);",
        "# рерайт-прокси :8790 конвертирует их в text. GLM-контур идёт через него,",
        "# основной Claude Code и его headroom-прокси (:8787) не затронуты.",
        "if curl -fsS -m 2 http://127.0.0.1:8790/healthz >/dev/null 2>&1; then",
        "  export GLM_CODE_BASE_URL=http://127.0.0.1:8790",
        "else",
        '  nohup node "$HOME/.local/bin/glm-proxy.mjs" >>"$HOME/.glm-proxy.log" 2>&1 &',
        "  _ok=0",
        "  for _ in 1 2 3 4 5 6 7 8 9 10; do",
        "    sleep 0.5",
        "    curl -fsS -m 1 http://127.0.0.1:8790/healthz >/dev/null 2>&1 && { _ok=1; break; }",
        "  done",
        '  if [ "$_ok" = 1 ]; then',
        "    export GLM_CODE_BASE_URL=http://127.0.0.1:8790",
        "    echo 'GLM Code: рерайт-прокси :8790 поднят (SE-233, tool_reference -> text).'",
        "  else",
        "    echo 'GLM Code: ВНИМАНИЕ — прокси :8790 не поднялся; иду в Z.AI напрямую, возможны 400 [1210] (SE-233).'",
        "  fi",
        "fi",
        "",
        "export GLM_CODE_MODEL=glm-5.3 GLM_CODE_SMALL_FAST_MODEL=glm-5.3-flash",
        "export GLM_CODE_MAX_CONTEXT_TOKENS=256000 CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000",
        "# Контекст 256k, автокомпакт 200k (модель держит 1M; минимум харнесса — 100k). 13.12: окно 128k/100k",
        "# трэшилось — после каждого компакта харнесс возвращает ~40k токенов служебных attachment'ов",
        "# (skill_listing 61kB, списки инструментов/агентов, claude-mem), на работу оставалось ~50k — 3 хода",
        "# и снова лимит. 200k даёт накладным + единице работы + одному крупному tool-результату запас.",
        "# Лимит выдач MCP (12k) режет разовые дампы; крупные списки воркер берёт с brief/budget/limit (WORK-LOOP §2).",
        "export MAX_MCP_OUTPUT_TOKENS=12000 CLAUDE_CODE_MAX_MCP_OUTPUT_TOKENS=12000",
        "export GLM_TMUX_SESSION=glm-taibe",
        "export GLM_TMUX_LOOP=1",
        'export GLM_TMUX_ARGS="--append-system-prompt-file $HOME/.glm-code/system-prompt.md --name glm-helper"',
        'export GLM_TMUX_PROMPT="Продолжи работу по WORK-LOOP: проверь кредиты, сориентируйся (до 5 вызовов; MCP — только с brief/budget/limit), возьми одну задачу и доведи до артефакта."',
        'export GLM_TMUX_STATUS_CMD="python3 -I .claude/scripts/glm_quota.py quota"',
        "export GLM_TMUX_STATUS_PERIOD=300",
        "",
        "echo 'GLM Code: поднимаю tmux-сессию glm-taibe (панель 0 — нонстоп-воркер, панель 1 — консоль, + статус)…'",
        "~/.local/bin/glm-tmux 2",
        "echo; echo 'Окно можно закрыть — воркер продолжает сам (attach: этот же ярлык или tmux attach -t glm-taibe).'",
        "",
    ])


def agent_plist(label, script, args, log_name, **when):
    path = ":".join(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
                     str(home() / ".local" / "bin")])
    log = str(home() / "Library" / "Logs" / log_name)
    return plistlib.dumps({
        "Label": label,
        "ProgramArguments": [python(), "-I", str(T.layer_tools() / script), *args],
        "EnvironmentVariables": {"PATH": path, "LANG": "en_US.UTF-8"},
        **when,
        "StandardOutPath": log, "StandardErrorPath": log,
    })


def up_plist():
    # Один раз при входе: службы, затем команда ролей (team_plan.py up); сами службы держит launchd.
    return agent_plist(LABEL_UP, "agents_up.py", [], "taibe-dev-up.log", RunAtLoad=True)


def keeper_plist():
    # Сторож команды: раз в 10 мин открывает недостающие роли и меняет потолок 12/10 по памяти (team_plan.py).
    return agent_plist(LABEL_KEEPER, "team_plan.py", ["up", "4"], "taibe-team.log", StartInterval=600)


def trim_log(name, limit=1 << 20):
    """Журнал сторожа и входа пишется раз в 10 мин — больше 1 МБ обрезается до последних 256 КБ."""
    p = home() / "Library" / "Logs" / name
    try:
        if p.stat().st_size > limit:
            p.write_bytes(p.read_bytes()[-(limit // 4):])
    except OSError:
        pass


def write(path, data, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data if isinstance(data, bytes) else data.encode())
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def install(log=print):
    desk = home() / "Desktop"
    write(desk / DESKTOP_ON, desktop_text(False), 0o755)
    write(desk / DESKTOP_OFF, desktop_text(True), 0o755)
    log(f"ярлыки: «{DESKTOP_ON}», «{DESKTOP_OFF}» на рабочем столе")
    write(desk / GLM_ON, glm_desktop_text(False), 0o755)
    write(desk / GLM_OFF, glm_desktop_text(True), 0o755)
    glm_tmux = home() / ".local" / "bin" / "glm-tmux"
    write(glm_tmux, (Path(__file__).resolve().parent / "glm_tmux.sh").read_text(), 0o755)
    # SE-233: рерайт-прокси ставится копией в ~/.local/bin — живой контур не зависит от checkout'а/ворктри.
    glm_proxy = home() / ".local" / "bin" / "glm-proxy.mjs"
    repo_root = Path(__file__).resolve().parents[2]
    write(glm_proxy, (repo_root / "infra" / "glm-proxy" / "server.mjs").read_text(), 0o755)
    log(f"ярлыки GLM: «{GLM_ON}», «{GLM_OFF}»; скрипт: {glm_tmux}; прокси: {glm_proxy}")
    rc = 0
    for label, data, what in ((LABEL_KEEPER, keeper_plist(), "сторож команды: раз в 10 мин"),
                              (LABEL_UP, up_plist(), "автозагрузка: при каждом входе (и сейчас)")):
        write(plist(label), data, 0o600)
        if loaded(label):
            run("launchctl", "bootout", f"{domain()}/{label}")
        r = run("launchctl", "bootstrap", domain(), str(plist(label)), timeout=300)
        rc |= r.returncode
        log(f"{label}: " + (what if r.returncode == 0 else r.stderr.strip()))
    return 0 if rc == 0 else 1


def uninstall(log=print):
    for label in (LABEL_UP, LABEL_KEEPER):
        run("launchctl", "bootout", f"{domain()}/{label}")
    for p in (plist(LABEL_UP), plist(LABEL_KEEPER),
              home() / "Desktop" / DESKTOP_ON, home() / "Desktop" / DESKTOP_OFF,
              home() / "Desktop" / GLM_ON, home() / "Desktop" / GLM_OFF):
        p.unlink(missing_ok=True)
    # ~/.local/bin/glm-tmux убираем, только если он не правлен руками (совпадает с копией слоя).
    glm_tmux = home() / ".local" / "bin" / "glm-tmux"
    try:
        if glm_tmux.read_text() == (Path(__file__).resolve().parent / "glm_tmux.sh").read_text():
            glm_tmux.unlink()
    except OSError:
        pass
    glm_proxy = home() / ".local" / "bin" / "glm-proxy.mjs"
    try:
        if glm_proxy.read_text() == (Path(__file__).resolve().parents[2] / "infra" / "glm-proxy" / "server.mjs").read_text():
            glm_proxy.unlink()
    except OSError:
        pass
    log("ярлыки и автозагрузка убраны; службы не тронуты")
    return 0


def main(argv):
    if len(argv) != 2 or argv[1] not in ("install", "uninstall"):
        print((__doc__ or "").split("\n\n")[-1], file=sys.stderr)
        return 2
    return install() if argv[1] == "install" else uninstall()


if __name__ == "__main__":
    sys.exit(main(sys.argv))
