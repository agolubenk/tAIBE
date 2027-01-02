#!/usr/bin/env python3
"""Проверка host_root.py: выбор корня хоста (TAIBE_HOST_ROOT или основная папка checkout слоя),
громкая ошибка на неверном хосте и на отсутствии обязательного файла хоста, версия слоя.

Запуск: python3 -I .claude/scripts/test_host_root.py  (exit 1 при расхождении).
"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS))

import host_root as hr  # noqa: E402


def git(cwd, *args):
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
    subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, env=env, check=True)


class HostRootTest(unittest.TestCase):
    def test_absolute_existing_dir_is_the_host(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {hr.ENV: tmp}):
                self.assertEqual(hr.host_root(), Path(tmp).resolve())

    def test_require_file_missing_is_loud(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {hr.ENV: tmp}):
                with self.assertRaises(hr.HostRootError) as ctx:
                    hr.host_root(require=".claude/rag/index.db")
            self.assertIn(".claude/rag/index.db", str(ctx.exception))

    def test_require_file_present_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / ".claude/rag").mkdir(parents=True)
            (Path(tmp) / ".claude/rag/index.db").write_text("", encoding="utf-8")
            with mock.patch.dict(os.environ, {hr.ENV: tmp}):
                self.assertEqual(hr.host_root(require=".claude/rag/index.db"), Path(tmp).resolve())

    def test_relative_or_missing_host_is_loud(self):
        with self.assertRaises(hr.HostRootError):
            with mock.patch.dict(os.environ, {hr.ENV: "relative/path"}):
                hr.host_root()
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "nope"
            with self.assertRaises(hr.HostRootError):
                with mock.patch.dict(os.environ, {hr.ENV: str(missing)}):
                    hr.host_root()

    def test_own_layer_dir_is_default_mode_without_require(self):
        # Хаб без хоста подставляет свою же папку: это режим по умолчанию, require не проверяется.
        with mock.patch.dict(os.environ, {hr.ENV: str(hr.LAYER_ROOT)}):
            self.assertEqual(hr.host_root(require=".claude/rag/index.db"), hr.LAYER_ROOT)

    def test_empty_env_falls_back_to_main_checkout(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(hr.ENV, None)
            with mock.patch.object(hr, "main_checkout", return_value=Path("/x")) as mc:
                self.assertEqual(hr.host_root(), Path("/x"))
            mc.assert_called_once()

    def test_main_checkout_of_worktree_is_common_repo_not_worktree(self):
        with tempfile.TemporaryDirectory() as tmp:
            main = Path(tmp).resolve()
            git(main, "init", "-q")
            wt = main / "worktrees" / "track" / "topic"
            wt.mkdir(parents=True)
            self.assertEqual(hr.main_checkout(wt), main)
            self.assertEqual(hr.main_checkout(main), main)

    def test_main_checkout_without_git_is_the_layer_itself(self):
        with tempfile.TemporaryDirectory() as tmp:
            layer = Path(tmp).resolve()
            self.assertEqual(hr.main_checkout(layer), layer)

    def test_layer_version_without_git_says_unknown(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIn("неизвестен", hr.layer_version(Path(tmp)))

    def test_layer_version_reports_commit_and_dirty_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            git(root, "init", "-q")
            git(root, "commit", "-q", "--allow-empty", "-m", "x")
            clean = hr.layer_version(root)
            self.assertIn("чистое дерево", clean)
            (root / "a.txt").write_text("x", encoding="utf-8")
            git(root, "add", "a.txt")
            git(root, "commit", "-q", "-m", "add a")
            (root / "a.txt").write_text("y", encoding="utf-8")
            self.assertIn("ГРЯЗНОЕ дерево", hr.layer_version(root))


if __name__ == "__main__":
    unittest.main(verbosity=2)
