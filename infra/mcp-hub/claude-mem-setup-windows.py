#!/usr/bin/env python3
"""Prepare claude-mem capture on Windows: bridge, watchdog, transcript watches and login startup.

Run with Python 3.10+:

  python infra\\mcp-hub\\claude-mem-setup-windows.py

The script copies the two helper scripts into %USERPROFILE%\\.claude-mem, merges the Codex/Copilot CLI
transcript watches, enables Codex transcript capture and puts two login wrappers into the user's
Startup folder. It does not download Ollama or change MCP settings.
"""
import json
import os
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE / "claude-mem-transcript-watch.template.json"
BRIDGE = HERE / "claude-mem-capture-bridge.py"
WATCHDOG = HERE / "claude-mem-watchdog.py"


def merge_transcript_watch(existing, template):
    merged = dict(existing or {})
    merged.setdefault("version", template.get("version", 1))
    merged.setdefault("stateFile", template.get("stateFile", "~/.claude-mem/transcript-watch-state.json"))
    schemas = dict(merged.get("schemas") or {})
    schemas.update(template.get("schemas") or {})
    merged["schemas"] = schemas
    watches = list(merged.get("watches") or [])
    names = {watch.get("name") for watch in watches if isinstance(watch, dict)}
    for watch in template.get("watches") or []:
        if watch.get("name") not in names:
            watches.append(watch)
    merged["watches"] = watches
    return merged


def merge_settings(existing):
    settings = dict(existing or {})
    settings["CLAUDE_MEM_CODEX_TRANSCRIPT_INGESTION"] = "true"
    return settings


def startup_script(python_exe, script_path, args):
    command = f'"{python_exe}" -I "{script_path}"{" " + args if args else ""}'
    return "@echo off\r\nstart \"\" /min " + command + "\r\n"


def install(home=None, appdata=None, source_dir=None):
    home = Path(home or Path.home())
    appdata = Path(appdata or os.environ.get("APPDATA") or home / "AppData" / "Roaming")
    source_dir = Path(source_dir or HERE)
    cmem = home / ".claude-mem"
    cmem.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source_dir / BRIDGE.name, cmem / BRIDGE.name)
    shutil.copy2(source_dir / WATCHDOG.name, cmem / WATCHDOG.name)

    template = json.loads((source_dir / TEMPLATE.name).read_text(encoding="utf-8"))
    watch_path = cmem / "transcript-watch.json"
    existing_watch = json.loads(watch_path.read_text(encoding="utf-8")) if watch_path.exists() else {}
    watch_path.write_text(
        json.dumps(merge_transcript_watch(existing_watch, template), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    settings_path = cmem / "settings.json"
    existing_settings = json.loads(settings_path.read_text(encoding="utf-8")) if settings_path.exists() else {}
    settings_path.write_text(
        json.dumps(merge_settings(existing_settings), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    startup = appdata / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"
    startup.mkdir(parents=True, exist_ok=True)
    (startup / "claude-mem-capture-bridge.cmd").write_text(
        startup_script(sys.executable, cmem / BRIDGE.name, "--interval 30"), encoding="utf-8"
    )
    (startup / "claude-mem-watchdog.cmd").write_text(
        startup_script(sys.executable, cmem / WATCHDOG.name, f'--interval 30 --log "{cmem / "watchdog.log"}"'),
        encoding="utf-8",
    )
    return {
        "cmem": str(cmem),
        "startup": str(startup),
        "bridge": str(cmem / BRIDGE.name),
        "watchdog": str(cmem / WATCHDOG.name),
    }


def main():
    if os.name != "nt":
        print("This setup is for Windows. The bridge itself also runs on macOS and Linux.", file=sys.stderr)
        return 1
    result = install()
    print("claude-mem Windows capture prepared:")
    print(f"  bridge:   {result['bridge']}")
    print(f"  watchdog: {result['watchdog']}")
    print(f"  startup:  {result['startup']}")
    print("Restart claude-mem after login: claude-mem restart")
    return 0


if __name__ == "__main__":
    sys.exit(main())
