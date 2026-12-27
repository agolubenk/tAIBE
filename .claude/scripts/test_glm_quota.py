#!/usr/bin/env python3
"""OPS-128: панель z.ai под launchd — glm_quota.py из копии ~/.local/bin, helper рядом и без чтения Desktop."""
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import glm_quota as Q  # noqa: E402


class QuotaCopy(unittest.TestCase):
    def test_launchd_skips_tcc_dirs(self):
        env = {"XPC_SERVICE_NAME": "com.example.job", "HOME": "/Users/u"}
        self.assertTrue(Q._launchd_skip(Path("/Users/u/Desktop/Development/tAIBE/.continue/.env"), env))
        self.assertTrue(Q._launchd_skip(Path("/Users/u/Documents/x/.continue/.env"), env))
        self.assertFalse(Q._launchd_skip(Path("/Users/u/.continue/.env"), env))
        self.assertFalse(Q._launchd_skip(Path("/Users/u/Desktop/.continue/.env"), {"HOME": "/Users/u"}))

    def test_helper_next_to_file_first(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "mcp-secret.sh").write_text("#!/bin/sh\necho key-from-copy\n")
            old = Q.HERE, Q.LAYER
            Q.HERE, Q.LAYER = Path(d), Path("/nonexistent")
            try:
                self.assertEqual(Q.helper_path(), Path(d) / "mcp-secret.sh")
                self.assertEqual(Q.read_key(env={}, host=Path("/nonexistent-host")), "key-from-copy")
            finally:
                Q.HERE, Q.LAYER = old

    def test_env_file_under_launchd_not_read_from_desktop(self):
        with tempfile.TemporaryDirectory() as d:
            desktop = Path(d) / "Desktop" / "host"
            (desktop / ".continue").mkdir(parents=True)
            (desktop / ".continue/.env").write_text("ZAI_API_KEY=from-desktop\n")
            old = Q.HERE, Q.LAYER
            Q.HERE, Q.LAYER = Path(d) / "nowhere", Path("/nonexistent")
            env = {"HOME": d, "XPC_SERVICE_NAME": "com.example.job"}
            try:
                self.assertEqual(Q.read_key(env=env, host=desktop), "")
                # без launchd (ручной запуск) — источник читается как раньше
                self.assertEqual(Q.read_key(env={"HOME": d}, host=desktop), "from-desktop")
            finally:
                Q.HERE, Q.LAYER = old


if __name__ == "__main__":
    unittest.main()
