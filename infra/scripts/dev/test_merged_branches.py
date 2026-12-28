#!/usr/bin/env python3
"""Тесты команды «влитые ветки» (OPS-58): группы, защита и удаление только по явному списку и «да»."""
from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("merged_branches", HERE / "merged-branches.py")
mb = importlib.util.module_from_spec(spec)
sys.modules["merged_branches"] = mb
spec.loader.exec_module(mb)


def git(repo: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True, text=True)


class MergedBranchesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name) / "repo"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "board-agents")
        git(self.repo, "config", "user.email", "test@example.com")
        git(self.repo, "config", "user.name", "test")
        (self.repo / "a.txt").write_text("base\n")
        git(self.repo, "add", "a.txt")
        git(self.repo, "commit", "-q", "-m", "base")
        git(self.repo, "checkout", "-q", "-b", "fix/merged-one")
        (self.repo / "a.txt").write_text("merged\n")
        git(self.repo, "commit", "-q", "-am", "merged")
        git(self.repo, "checkout", "-q", "board-agents")
        git(self.repo, "merge", "-q", "--ff-only", "fix/merged-one")
        git(self.repo, "checkout", "-q", "-b", "feature/not-merged")
        (self.repo / "b.txt").write_text("wip\n")
        git(self.repo, "add", "b.txt")
        git(self.repo, "commit", "-q", "-m", "wip")
        git(self.repo, "checkout", "-q", "board-agents")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_inventory_lists_only_merged_and_groups(self) -> None:
        old = mb.open_pr_heads
        mb.open_pr_heads = lambda _repo: set()
        try:
            branches, known = mb.inventory(str(self.repo), "board-agents")
        finally:
            mb.open_pr_heads = old
        self.assertTrue(known)
        names = [b.name for b in branches]
        self.assertEqual(names, ["fix/merged-one"])
        self.assertEqual(mb.group_of(names[0]), "fix")

    def test_open_pr_and_worktree_are_protected(self) -> None:
        old = mb.open_pr_heads
        mb.open_pr_heads = lambda _repo: {"fix/merged-one"}
        try:
            branches, _ = mb.inventory(str(self.repo), "board-agents")
        finally:
            mb.open_pr_heads = old
        self.assertIn("открытый PR", branches[0].protected_by)

    def test_delete_requires_list_and_owner_yes(self) -> None:
        old = mb.open_pr_heads
        mb.open_pr_heads = lambda _repo: set()
        try:
            self.assertEqual(mb.delete_branches(str(self.repo), "board-agents", [], True), 2)
            self.assertEqual(mb.delete_branches(str(self.repo), "board-agents", ["fix/merged-one"], False), 2)
            self.assertEqual(mb.delete_branches(str(self.repo), "board-agents", ["feature/not-merged"], True), 1)
            self.assertEqual(mb.delete_branches(str(self.repo), "board-agents", ["fix/merged-one"], True), 0)
        finally:
            mb.open_pr_heads = old
        names = subprocess.run(["git", "branch", "--format=%(refname:short)"], cwd=self.repo,
                               capture_output=True, text=True, check=True).stdout.split()
        self.assertNotIn("fix/merged-one", names)
        self.assertIn("feature/not-merged", names)


if __name__ == "__main__":
    unittest.main()
