#!/usr/bin/env python3
"""Keep the claude-mem worker answering /api/health, независимо от харнесса и сессий Claude Code.

Проверяет http://127.0.0.1:37701/api/health раз в --interval секунд и при отказе перезапускает воркер
через установленный `claude-mem restart`. Нужен как страховка: хуки SessionStart поднимают воркер только
в момент старта сессии, а зависший или убитый (memguard) воркер без новой сессии сам не вернётся.

  python3 -I infra/mcp-hub/claude-mem-watchdog.py [--once] [--interval 30] [--url URL] [--launcher PATH] [--log PATH]

Код выхода --once: 0 — воркер здоров или поднялся; 1 — не отвечает после попытки перезапуска.
"""
import argparse
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

DEFAULT_URL = os.environ.get("CLAUDE_MEM_WORKER_URL", "http://127.0.0.1:37701")
HEALTH_PATH = "/api/health"


def healthy(url, timeout=3.0):
    try:
        with urllib.request.urlopen(url.rstrip("/") + HEALTH_PATH, timeout=timeout) as response:
            return 200 <= getattr(response, "status", response.getcode()) < 300
    except urllib.error.HTTPError as exc:
        exc.close()
        return False
    except Exception:
        return False


def launcher_path(explicit=None):
    if explicit:
        return explicit if os.path.exists(explicit) else None
    found = shutil.which("claude-mem")
    if found:
        return found
    local_bin = os.path.expanduser("~/.local/bin/claude-mem")
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    candidates = [
        local_bin,
        local_bin + (".exe" if os.name == "nt" else ""),
        local_bin + (".cmd" if os.name == "nt" else ""),
        "/opt/homebrew/bin/claude-mem",
    ]
    if local_app_data:
        candidates.append(os.path.join(local_app_data, "claude-mem", "bin", "claude-mem.exe"))
    for path in candidates:
        if os.path.exists(path):
            return path
    return None


def restart_worker(launcher=None, timeout=60):
    exe = launcher_path(launcher)
    if not exe:
        return False
    command = [exe, "restart"]
    try:
        result = subprocess.run(
            command, timeout=timeout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            shell=os.name == "nt" and exe.lower().endswith((".cmd", ".bat")),
        )
        return result.returncode == 0
    except Exception:
        return False


def check_and_heal(url=DEFAULT_URL, launcher=None, restart_fn=restart_worker):
    if healthy(url):
        return "ok"
    resumed = restart_fn(launcher)
    time.sleep(0.5)
    if healthy(url):
        return "restarted" if resumed else "ok"
    return "down"


def append_log(path, line):
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        pass


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--once", action="store_true", help="one check and exit")
    ap.add_argument("--interval", type=float, default=30.0, help="seconds between checks")
    ap.add_argument("--url", default=DEFAULT_URL)
    ap.add_argument("--launcher", help="path to the claude-mem launcher")
    ap.add_argument("--log", help="append watchdog events to this file")
    args = ap.parse_args(argv)

    while True:
        state = check_and_heal(args.url, args.launcher)
        if state != "ok":
            append_log(args.log, f"{time.strftime('%Y-%m-%d %H:%M:%S')} claude-mem watchdog: {state}")
        if args.once:
            return 0 if state in ("ok", "restarted") else 1
        time.sleep(max(1.0, args.interval))


if __name__ == "__main__":
    sys.exit(main())
