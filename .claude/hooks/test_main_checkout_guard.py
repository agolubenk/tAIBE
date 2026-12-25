#!/usr/bin/env python3
"""Проверка хука pre-tool-use-main-checkout.py (SE-37): отслеживаемый файл в главном checkout — отказ; worktree,
неотслеживаемый файл и не-git каталог — проход; MAIN_CHECKOUT_GUARD=0 — обход.

Запуск: python3 -I .claude/hooks/test_main_checkout_guard.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HOOK = Path(__file__).resolve().with_name("pre-tool-use-main-checkout.py")


def git(cwd, *args):
    r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    return r.stdout.strip()


def run(tool, tool_input, env=None):
    data = json.dumps({"tool_name": tool, "tool_input": tool_input, "cwd": "/", "session_id": "t"})
    e = dict(os.environ)
    e.pop("MAIN_CHECKOUT_GUARD", None)
    if env:
        e.update(env)
    r = subprocess.run([sys.executable, "-I", str(HOOK)], input=data, capture_output=True, text=True, env=e)
    return r.returncode, (json.loads(r.stdout) if r.stdout.strip() else None)


class MainCheckoutGuardTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="mc-guard-")
        self.root = Path(self.tmp.name) / "repo"
        self.root.mkdir()
        git(self.root, "init", "-q", "-b", "main")
        git(self.root, "config", "user.email", "t@example.com")
        git(self.root, "config", "user.name", "t")
        (self.root / "tracked.txt").write_text("x\n")
        (self.root / "untracked.txt").write_text("y\n")
        git(self.root, "add", "tracked.txt")
        git(self.root, "commit", "-q", "-m", "init")
        self.wt = Path(self.tmp.name) / "wt"
        git(self.root, "worktree", "add", "-q", "-b", "feature/x", str(self.wt))

    def tearDown(self):
        self.tmp.cleanup()

    def test_tracked_file_in_main_checkout_is_denied(self):
        rc, out = run("Edit", {"file_path": str(self.root / "tracked.txt")})
        self.assertEqual(rc, 0)
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertIn("tracked.txt", out["hookSpecificOutput"]["permissionDecisionReason"])

    def test_tracked_file_in_worktree_is_allowed(self):
        _, out = run("Edit", {"file_path": str(self.wt / "tracked.txt")})
        self.assertIsNone(out)

    def test_untracked_file_in_main_checkout_is_allowed(self):
        _, out = run("Write", {"file_path": str(self.root / "untracked.txt")})
        self.assertIsNone(out)

    def test_new_file_in_main_checkout_is_allowed(self):
        _, out = run("Write", {"file_path": str(self.root / "new-file.md")})
        self.assertIsNone(out)

    def test_notebook_edit_is_checked(self):
        nb = self.root / "n.ipynb"
        nb.write_text("{}\n")
        git(self.root, "add", "n.ipynb")
        git(self.root, "commit", "-q", "-m", "nb")
        _, out = run("NotebookEdit", {"notebook_path": str(nb)})
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")

    def test_non_git_directory_is_allowed(self):
        other = Path(self.tmp.name) / "plain"
        other.mkdir()
        (other / "a.txt").write_text("x\n")
        _, out = run("Edit", {"file_path": str(other / "a.txt")})
        self.assertIsNone(out)

    def test_bypass_env_allows(self):
        _, out = run("Edit", {"file_path": str(self.root / "tracked.txt")}, env={"MAIN_CHECKOUT_GUARD": "0"})
        self.assertIsNone(out)

    def test_other_tool_is_ignored(self):
        _, out = run("Bash", {"command": "echo hi"})
        self.assertIsNone(out)


if __name__ == "__main__":
    unittest.main()
