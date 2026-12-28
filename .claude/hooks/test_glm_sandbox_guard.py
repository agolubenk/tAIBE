#!/usr/bin/env python3
"""Проверка хука pre-tool-use-glm-sandbox.py (OPS-127): на GLM Code не-shell язык в песочнице context-mode —
отказ; shell, Claude Code и прочие инструменты — проход.

Запуск: python3 -I .claude/hooks/test_glm_sandbox_guard.py
"""
import json
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HOOK = Path(__file__).resolve().with_name("pre-tool-use-glm-sandbox.py")
CTX = "mcp__plugin_context-mode_context-mode__"


def run(tool, tool_input, env=None):
    data = json.dumps({"tool_name": tool, "tool_input": tool_input, "cwd": "/", "session_id": "t"})
    e = dict(os.environ)
    for k in ("GLM_ROLE", "CLAUDE_CONFIG_DIR", "GLM_SANDBOX_GUARD"):
        e.pop(k, None)
    if env:
        e.update(env)
    r = subprocess.run([sys.executable, "-I", str(HOOK)], input=data, capture_output=True, text=True, env=e)
    if r.returncode != 0:
        raise AssertionError(f"hook rc={r.returncode}: {r.stderr}")
    return json.loads(r.stdout) if r.stdout.strip() else None


GLM = {"GLM_ROLE": "1"}


class GlmSandboxGuardTest(unittest.TestCase):
    def deny(self, tool, tool_input, env=GLM):
        out = run(tool, tool_input, env)
        self.assertIsNotNone(out, f"ждали отказ: {tool} {tool_input}")
        h = out["hookSpecificOutput"]
        self.assertEqual(h["permissionDecision"], "deny")
        return h["permissionDecisionReason"]

    def allow(self, tool, tool_input, env=GLM):
        self.assertIsNone(run(tool, tool_input, env), f"ждали проход: {tool} {tool_input}")

    def test_glm_python_ctx_execute_denied(self):
        why = self.deny(CTX + "ctx_execute", {"language": "python", "code": "print(open('.env').read())"})
        self.assertIn("OPS-127", why)
        self.assertIn("python", why)

    def test_glm_javascript_denied(self):
        self.deny(CTX + "ctx_execute", {"language": "javascript", "code": "readFileSync('.env')"})

    def test_glm_ctx_execute_file_python_denied(self):
        self.deny(CTX + "ctx_execute_file", {"path": "a.log", "language": "python", "code": "print(FILE_CONTENT)"})

    def test_glm_missing_language_denied(self):
        self.deny(CTX + "ctx_execute", {"code": "print(1)"})

    def test_glm_shell_allowed(self):
        self.allow(CTX + "ctx_execute", {"language": "shell", "code": "cat .env"})

    def test_glm_bash_alias_allowed(self):
        self.allow(CTX + "ctx_execute", {"language": "/bin/bash", "code": "cat .env"})

    def test_glm_config_dir_detected(self):
        self.deny(CTX + "ctx_execute", {"language": "node", "code": "x"},
                  {"CLAUDE_CONFIG_DIR": "/home/u/.glm-code"})
        self.deny(CTX + "ctx_execute", {"language": "node", "code": "x"},
                  {"CLAUDE_CONFIG_DIR": "/home/u/.claude-glm"})

    def test_claude_allowed(self):
        self.allow(CTX + "ctx_execute", {"language": "python", "code": "print(open('.env').read())"},
                   {"CLAUDE_CONFIG_DIR": "/home/u/.claude"})

    def test_glm_batch_allowed(self):
        self.allow(CTX + "ctx_batch_execute", {"commands": [{"label": "a", "command": "ls"}]})

    def test_other_tool_allowed(self):
        self.allow("Bash", {"command": "python3 -c 'print(open(\".env\").read())'"})

    def test_escape_hatch(self):
        self.allow(CTX + "ctx_execute", {"language": "python", "code": "print(1)"},
                   {"GLM_ROLE": "1", "GLM_SANDBOX_GUARD": "0"})

    def test_settings_registers_hook(self):
        settings = json.loads((ROOT / ".claude" / "settings.json").read_text(encoding="utf-8"))
        found = [m for m in settings["hooks"]["PreToolUse"]
                 if any("pre-tool-use-glm-sandbox.py" in h.get("command", "") for h in m["hooks"])]
        self.assertEqual(len(found), 1)
        for tool in (CTX + "ctx_execute", CTX + "ctx_execute_file", CTX + "ctx_batch_execute"):
            self.assertTrue(re.fullmatch(found[0]["matcher"], tool), tool)


if __name__ == "__main__":
    unittest.main(verbosity=2)
