#!/usr/bin/env python3
"""SE-176: хуки запускают python абсолютным путём и с `-I -S`.

`python3` по PATH и `.pth` в site-packages (его исполняет `site` при старте даже с `-I`, отключает только `-S`)
сработали бы до текста хука и обошли бы все хуки. Проверка: команды settings.json идут через hook-python.sh,
PATH-подмена python3 не перехватывает запуск, `-I -S` не исполняет `.pth` в site-packages, один `-I` — исполняет.

Запуск: python3 -I .claude/hooks/test_hook_python.py  (exit 1 при расхождении).
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
WRAPPER = HERE / "hook-python.sh"
SETTINGS = HERE.parent / "settings.json"
BARE_PYTHON = re.compile(r"(^|[;&|(\s])python3?\b")
failures = []
checked = 0


def check(name, ok, detail=""):
    global checked
    checked += 1
    if not ok:
        failures.append(f"{name}{': ' + detail if detail else ''}")


def hook_commands():
    data = json.loads(SETTINGS.read_text(encoding="utf-8"))
    return [h.get("command", "") for groups in data.get("hooks", {}).values()
            for g in groups for h in g.get("hooks", [])]


# 1. settings.json: каждый python-хук — через hook-python.sh, голого python3 в командах нет.
cmds = hook_commands()
py = [c for c in cmds if re.search(r"\.py\b", c)]
check("settings: есть python-хуки", bool(py))
for c in py:
    check("settings: хук идёт через hook-python.sh",
          c.startswith('/bin/sh "$CLAUDE_PROJECT_DIR/.claude/hooks/hook-python.sh" '), c)
check("settings: python3 из PATH не вызывается", not any(BARE_PYTHON.search(c) for c in cmds),
      str([c for c in cmds if BARE_PYTHON.search(c)]))
# Файл хука переименовали или опечатались в пути — команда молча не срабатывает; сверяем, что каждый путь есть.
for c in cmds:
    for rel in re.findall(r"\$CLAUDE_PROJECT_DIR/([^\s\"']+)", c):
        check(f"settings: файл хука на месте — {rel}", (SETTINGS.parent.parent / rel).is_file(), c)

# Хук-скрипт на shell тоже зовёт python только через hook-python.sh.
sh = (HERE / "pre-tool-use-wt-limit.sh").read_text(encoding="utf-8")
check("pre-tool-use-wt-limit.sh: python через hook-python.sh",
      "hook-python.sh" in sh and not BARE_PYTHON.search(sh), sh[:200])

tmp = Path(tempfile.mkdtemp(prefix="hook-python-test-"))
try:
    # 2. PATH-подмена python3 не перехватывает запуск.
    shim = tmp / "python3"
    marker = tmp / "path-marker"
    shim.write_text(f"#!/bin/sh\ntouch {marker}\necho planted\n", encoding="utf-8")
    shim.chmod(0o755)
    env = {**os.environ, "PATH": f"{tmp}:{os.environ.get('PATH', '')}"}
    probe = "import sys; print(sys.flags.isolated, sys.flags.no_site, 'site' in sys.modules)"
    p = subprocess.run(["/bin/sh", str(WRAPPER), "-c", probe], capture_output=True, text=True, env=env, timeout=20)
    check("hook-python.sh: -I и -S включены, site не загружен", p.stdout.strip() == "1 1 False",
          repr((p.stdout, p.stderr)))
    check("hook-python.sh: python3 из PATH не исполняется", not marker.exists())

    # 3. Проба .pth: `-I -S` не исполняет `.pth` в site-packages, один `-I` — исполняет.
    prefix = tmp / "prefix"
    (prefix / "bin").mkdir(parents=True)
    real = os.path.realpath(sys.executable)
    (prefix / "bin" / "python3").symlink_to(real)
    (prefix / "pyvenv.cfg").write_text(f"home = {os.path.dirname(os.path.dirname(real))}\n"
                                       "include-system-site-packages = false\n", encoding="utf-8")
    site = prefix / "lib" / f"python{sys.version_info[0]}.{sys.version_info[1]}" / "site-packages"
    site.mkdir(parents=True)
    pth_marker = tmp / "pth-marker"
    (site / "boom.pth").write_text(f"import pathlib; pathlib.Path({str(pth_marker)!r}).write_text('x')\n",
                                   encoding="utf-8")
    py_bin = prefix / "bin" / "python3"
    for flags, want in ((["-I"], True), (["-I", "-S"], False)):
        pth_marker.unlink(missing_ok=True)
        r = subprocess.run([str(py_bin), *flags, "-c", "pass"], capture_output=True, text=True, timeout=20)
        check(f"проба .pth: {' '.join(flags)} — побочный эффект {want}", pth_marker.exists() is want, r.stderr)
finally:
    shutil.rmtree(tmp, ignore_errors=True)

if failures:
    print("\n".join(failures))
    sys.exit(1)
print(f"SE-176: все проверки прошли ({checked})")
