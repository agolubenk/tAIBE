#!/usr/bin/env python3
"""Главный исполнитель разработки (владелец 16.12): claude или glm-code — один процесс команды на любом.

  python3 -I eval/tools/harness.py get              текущий исполнитель (нет выбора — claude)
  python3 -I eval/tools/harness.py set glm-code     выбрать
  python3 -I eval/tools/harness.py ask              окно выбора (osascript; без экрана — вопрос в терминале), печать
  python3 -I eval/tools/harness.py bin              CLAUDE_BIN для spawn_session.sh: пусто — claude из PATH

Выбор делает ярлык «Разработка ВКЛ» (agents_up.py --harness ask) и хранит его в файле Mac (не в git): сторож команды,
наследники по handoff и подъём после сбоя берут тот же исполнитель. Всё остальное — роли, геномы, Нерв, линии, tmux,
merge-guard, очередь — общее: роль на GLM — тот же Claude Code с CLAUDE_CONFIG_DIR=~/.glm-code и моделями Z.AI
(обёртка glm_role.sh). Отличия glm-code — три: потолок ролей (GLM_ROLE_CAP, план Pro), обязательная адверсариальная
проверка и правила кредитов в системном промпте (process/prompts/GLM-ROLE.md), подъём после 429 — glm_wake.py.
"""
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import tmux_host as T  # noqa: E402

TOOLS = Path(__file__).resolve().parent
NAMES = ("claude", "glm-code")
LABELS = {"claude": "Claude", "glm-code": "GLM Code"}
DEFAULT = "claude"
GLM_ROLE_CAP = 4  # владелец 16.12: на GLM — до 4 ролей по приоритету команды (Pro: 12000 кредитов / 5 ч, 60000 / нед.)
ASK_WAIT = 120     # с: окно выбора без ответа — прошлый выбор


def state_path():
    return Path(os.environ.get("TAIBE_HARNESS_FILE") or T.conf_dir() / "harness")


def current():
    """Выбранный исполнитель; файла нет или в нём мусор — claude."""
    try:
        name = state_path().read_text(encoding="utf-8").strip()
    except OSError:
        return DEFAULT
    return name if name in NAMES else DEFAULT


def choose(name):
    if name not in NAMES:
        raise SystemExit(f"harness: {name!r} — не исполнитель ({', '.join(NAMES)})")
    state_path().parent.mkdir(parents=True, exist_ok=True)
    T.write_private(state_path(), name + "\n")
    return name


def bin_for(name):
    """Команда вместо `claude` в пусковом скрипте роли (CLAUDE_BIN); '' — сам claude."""
    return str(TOOLS / "glm_role.sh") if name == "glm-code" else ""


def role_cap(name):
    """Потолок ролей команды у исполнителя; None — потолок команды (instances/_shared.json, память)."""
    return GLM_ROLE_CAP if name == "glm-code" else None


def _dialog(default):
    """Окно macOS: кнопки «Отмена», «GLM Code», «Claude». (имя | None — отмена | False — окна нет)."""
    labels = [LABELS[n] for n in NAMES]
    script = (f'display dialog "Кто главный исполнитель разработки?\\n\\nClaude — роли на Claude Code.\\n'
              f'GLM Code — роли на GLM (Z.AI), до {GLM_ROLE_CAP} ролей, адверсариальная проверка обязательна." '
              f'with title "Разработка ВКЛ" buttons {{"Отмена", "{labels[1]}", "{labels[0]}"}} '
              f'default button "{LABELS[default]}" cancel button "Отмена" giving up after {ASK_WAIT}')
    try:
        r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=ASK_WAIT + 30)
    except (OSError, subprocess.TimeoutExpired):
        return False
    if r.returncode != 0:  # «Отмена» — код 1 и «User canceled» (-128); без экрана — другая ошибка
        return None if "-128" in r.stderr else False
    if "gave up:true" in r.stdout:
        return default
    for n in NAMES:
        if f"button returned:{LABELS[n]}" in r.stdout:
            return n
    return default


def _prompt(default):
    """Вопрос в терминале (SSH, нет окна). Пусто — прошлый выбор; q — отмена."""
    if not sys.stdin.isatty():
        return default
    marks = {n: " (по умолчанию)" if n == default else "" for n in NAMES}
    print("Кто главный исполнитель разработки?")
    for i, n in enumerate(NAMES, 1):
        print(f"  {i} — {LABELS[n]}{marks[n]}")
    try:
        got = input("Номер, Enter — по умолчанию, q — отмена: ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        return None
    if got == "q":
        return None
    if got in ("1", "2"):
        return NAMES[int(got) - 1]
    return default


def ask(gui=True):
    """Спросить исполнителя (по умолчанию — прошлый выбор) и сохранить. None — владелец отменил «ВКЛ»."""
    default = current()
    got = _dialog(default) if gui and sys.platform == "darwin" else False
    if got is False:
        got = _prompt(default)
    return choose(got) if got else None


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "get"
    if cmd == "get" and len(argv) <= 2:
        print(current())
    elif cmd == "set" and len(argv) == 3:
        print(choose(argv[2]))
    elif cmd == "ask" and len(argv) == 2:
        got = ask()
        if not got:
            return 1
        print(got)
    elif cmd == "bin" and len(argv) == 2:
        print(bin_for(current()))
    else:
        print((__doc__ or "").strip(), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
