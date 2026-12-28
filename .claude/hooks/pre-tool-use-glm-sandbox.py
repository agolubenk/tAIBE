#!/usr/bin/env python3
"""
PreToolUse (context-mode) — OPS-127: песочница context-mode в GLM Code не проверяет запреты для кода
python/node/javascript в `ctx_execute` и `ctx_execute_file`.

В v2.2.21 плагин применяет к тексту кода только правила `Bash(...)` (`permissions.deny`), а правило
«не читать `.env*`» в GLM Code держится на запретах `Read(...)` — их код в песочнице обходит. Контекст GLM
уходит в Z.AI, поэтому на GLM Code (GLM_ROLE=1 или CLAUDE_CONFIG_DIR=~/.glm-code / ~/.claude-glm) код
не-shell языков в песочнице запрещён: только `language: shell`, где действуют запреты `Bash(...)`, или
Bash с фильтром. Сессии Claude Code не трогаем.

Обход — GLM_SANDBOX_GUARD=0 в окружении. Fail-open: кривой JSON — пропуск.
"""
import json
import os
import re
import sys

SHELL_LANGUAGES = {"shell", "sh", "bash", "zsh", "dash", "ksh", "fish"}
GLM_CONFIG_DIRS = {".glm-code", ".claude-glm"}
TOOL_OPS = {"ctx_execute", "ctx_execute_file"}


def is_glm(env):
    if env.get("GLM_ROLE") == "1":
        return True
    cfg = env.get("CLAUDE_CONFIG_DIR") or ""
    return os.path.basename(os.path.normpath(cfg)) in GLM_CONFIG_DIRS if cfg else False


def is_context_mode(tool):
    return bool(re.search(r"context[-_]mode", tool))


def sandbox_op(tool):
    return tool.rsplit("__", 1)[-1]


def language(value):
    if not isinstance(value, str) or not value.strip():
        return ""
    lang = value.strip().lower()
    lang = os.path.basename(lang.replace("\\", "/"))
    if lang.endswith(".exe"):
        lang = lang[:-4]
    return lang


def reason(data, env=None):
    env = os.environ if env is None else env
    if env.get("GLM_SANDBOX_GUARD") == "0":
        return None
    if not is_glm(env):
        return None
    tool = str(data.get("tool_name", ""))
    if not is_context_mode(tool) or sandbox_op(tool) not in TOOL_OPS:
        return None
    inp = data.get("tool_input") if isinstance(data.get("tool_input"), dict) else {}
    lang = language(inp.get("language"))
    if lang in SHELL_LANGUAGES:
        return None
    shown = lang or "без языка"
    return (f"OPS-127: на GLM Code песочница context-mode не запускает код ({shown}) в {sandbox_op(tool)}: "
            "она читает файлы мимо permissions.deny, а контекст уходит в Z.AI. "
            "Пиши shell-команду (её проверяют запреты Bash) или Bash с фильтром "
            "(grep/jq/python3 -I -c по явному пути).")


def main():
    try:
        data = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        return
    try:
        why = reason(data)
    except Exception:
        return
    if why:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": why}},
            ensure_ascii=False))


if __name__ == "__main__":
    main()
