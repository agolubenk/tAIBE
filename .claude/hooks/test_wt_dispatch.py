# -*- coding: utf-8 -*-
"""Оба гейта worktree — один PreToolUse-хук (pre-tool-use-wt.sh), зовётся на любой Bash.

Цена на каждый Bash: до jq — дешёвый отбор по тексту команды, разбор команды один раз. Проверяем, что
команда не про worktree/пакеты не доходит ни до jq, ни до eval/tools/wt_gc.py, а `git worktree add` — доходит.
Запуск: python3 -I .claude/hooks/test_wt_dispatch.py  (exit 1 при расхождении).
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REAL_JQ = shutil.which("jq")


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.chmod(path, mode)


class DispatchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="wt-dispatch-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        hooks = os.path.join(self.tmp, ".claude", "hooks")
        self.hooks = hooks
        os.makedirs(hooks, exist_ok=True)
        for name in ("pre-tool-use-wt.sh", "pre-tool-use-wt-deps.sh", "pre-tool-use-wt-limit.sh",
                     "hook-python.sh"):
            shutil.copy(os.path.join(HERE, name), os.path.join(hooks, name))
        # Зависимости «свои» (код 0): тест про то, доходит ли хук до проверки, а не про её ответ.
        write(os.path.join(self.tmp, "infra", "scripts", "dev", "wt-deps.sh"),
              "#!/usr/bin/env bash\n[ \"${WT_DEPS_STUB_RC:-0}\" = 1 ] && exit 1\nexit 0\n", 0o755)
        self.wtgc_marker = os.path.join(self.tmp, "wt_gc.called")
        write(os.path.join(self.tmp, "eval", "tools", "wt_gc.py"),
              "import sys\nopen(%r, 'w').write(' '.join(sys.argv[1:]))\nsys.exit(0)\n" % self.wtgc_marker)
        # Канарейка jq: отмечает вызов и передаёт управление настоящему jq.
        self.jq_marker = os.path.join(self.tmp, "jq.called")
        write(os.path.join(self.tmp, "bin", "jq"),
              "#!/bin/sh\ntouch \"$JQ_MARKER\"\nexec \"$REAL_JQ\" \"$@\"\n", 0o755)
        self.repo = os.path.join(self.tmp, "repo")
        os.makedirs(self.repo)
        subprocess.run(["git", "init", "-q"], cwd=self.repo, check=True)
        self.hook = os.path.join(hooks, "pre-tool-use-wt.sh")

    def run_hook(self, command, cwd=None, script=None, extra_env=None):
        env = {**os.environ, "JQ_MARKER": self.jq_marker, "REAL_JQ": REAL_JQ or "jq",
               "PATH": os.path.join(self.tmp, "bin") + os.pathsep + os.environ.get("PATH", "")}
        env.pop("WT_DEPS_CHECK", None)
        env.pop("WT_LIMIT_CHECK", None)
        env.update(extra_env or {})
        payload = json.dumps({"tool_input": {"command": command}, "cwd": cwd or self.repo})
        p = subprocess.run(["bash", script or self.hook], input=payload, capture_output=True, text=True, env=env)
        return p.returncode, p.stderr

    def test_irrelevant_bash_does_not_reach_jq_or_wt_gc(self):
        """`ls`, `git status` в основном checkout: оба гейта молчат и не платят за разбор."""
        for command in ("ls -la", "git status --short", "echo hello"):
            code, _ = self.run_hook(command)
            self.assertEqual(code, 0, command)
        self.assertFalse(os.path.exists(self.jq_marker), "jq звался на команду не про worktree")
        self.assertFalse(os.path.exists(self.wtgc_marker))

    def test_package_command_skips_the_worktree_limit(self):
        """`pnpm test` доходит до гейта зависимостей, но до подсчёта worktree (wt_gc.py) не доходит."""
        code, _ = self.run_hook("pnpm test")
        self.assertEqual(code, 0)
        self.assertTrue(os.path.exists(self.jq_marker), "хук не дошёл до разбора команды")
        self.assertFalse(os.path.exists(self.wtgc_marker), "wt_gc.py звался не для worktree add")

    def test_worktree_add_reaches_the_limit_gate_through_the_dispatcher(self):
        code, _ = self.run_hook("git worktree add ../w1 -b w1")
        self.assertEqual(code, 0)
        self.assertTrue(os.path.exists(self.wtgc_marker), "wt_gc.py не зван для git worktree add")
        with open(self.wtgc_marker, encoding="utf-8") as fh:
            self.assertIn("check-limit", fh.read())

    def test_dispatcher_runs_both_checks_in_one_process(self):
        """Один вызов без аргумента (как зовёт settings.json) — оба гейта: стоп зависимостей действует."""
        code, err = self.run_hook("pnpm test", extra_env={"WT_DEPS_STUB_RC": "1"})
        self.assertEqual(code, 2, err)
        self.assertIn("зависимости worktree не свои", err)
        # Тот же стоп через обёртку pre-tool-use-wt-deps.sh — имя сохранено для правил и прямых вызовов.
        code, err = self.run_hook("pnpm test", script=os.path.join(self.hooks, "pre-tool-use-wt-deps.sh"),
                                  extra_env={"WT_DEPS_STUB_RC": "1"})
        self.assertEqual(code, 2, err)

    def test_settings_calls_one_dispatcher_for_bash(self):
        with open(os.path.join(HERE, "..", "settings.json"), encoding="utf-8") as fh:
            settings = json.load(fh)
        cmds = [h.get("command", "") for e in settings["hooks"]["PreToolUse"] if e.get("matcher") == "Bash"
                for h in e["hooks"]]
        wt = [c for c in cmds if "pre-tool-use-wt" in c]
        self.assertEqual(len(wt), 1, wt)
        self.assertIn("pre-tool-use-wt.sh", wt[0])
        entry = [h for e in settings["hooks"]["PreToolUse"] if e.get("matcher") == "Bash"
                 for h in e["hooks"] if "pre-tool-use-wt" in h.get("command", "")][0]
        self.assertNotIn("if", entry, "вызов гейтов worktree отфильтрован if: cd/env-формы до хука не доходят")


if __name__ == "__main__":
    unittest.main()
