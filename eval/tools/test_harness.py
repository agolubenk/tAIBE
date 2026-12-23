#!/usr/bin/env python3
"""harness.py (владелец 16.12): выбор исполнителя хранится в файле Mac, мусор и отсутствие — claude; окно выбора —
кнопки, «Отмена» и тайм-аут; без окна — вопрос в терминале; CLAUDE_BIN и потолок ролей по исполнителю. Сессии
обоих домов (lineage.session_files / session_json) — свежий файл по mtime. osascript и input подменены.
Run: python3 -I eval/tools/test_harness.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import harness as H  # noqa: E402
import lineage as L  # noqa: E402


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.env = mock.patch.dict(os.environ, {"TAIBE_HARNESS_FILE": str(self.dir / "conf" / "harness")})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()


class Choice(Base):
    def test_default_and_garbage_are_claude(self):
        self.assertEqual(H.current(), "claude")
        H.state_path().parent.mkdir(parents=True)
        H.state_path().write_text("opencode\n")
        self.assertEqual(H.current(), "claude")

    def test_choose_persists_private(self):
        H.choose("glm-code")
        self.assertEqual(H.current(), "glm-code")
        self.assertEqual(os.stat(H.state_path()).st_mode & 0o777, 0o600)
        with self.assertRaises(SystemExit):
            H.choose("opencode")

    def test_bin_and_cap(self):
        self.assertEqual((H.bin_for("claude"), H.role_cap("claude")), ("", None))
        self.assertTrue(H.bin_for("glm-code").endswith("eval/tools/glm_role.sh"))
        self.assertTrue(os.access(H.bin_for("glm-code"), os.X_OK))
        self.assertEqual(H.role_cap("glm-code"), 4)


class Ask(Base):
    def dialog(self, rc, out="", err=""):
        res = subprocess.CompletedProcess([], rc, out, err)
        return mock.patch.object(H.subprocess, "run", lambda *a, **k: res)

    def ask(self, **kw):
        with mock.patch.object(H.sys, "platform", "darwin"):
            return H.ask(**kw)

    def test_buttons(self):
        with self.dialog(0, "button returned:GLM Code, gave up:false\n"):
            self.assertEqual(self.ask(), "glm-code")
        with self.dialog(0, "button returned:Claude, gave up:false\n"):
            self.assertEqual(self.ask(), "claude")
        self.assertEqual(H.current(), "claude")

    def test_timeout_keeps_last_choice(self):
        H.choose("glm-code")
        with self.dialog(0, "button returned:, gave up:true\n"):
            self.assertEqual(self.ask(), "glm-code")

    def test_cancel(self):
        with self.dialog(1, "", "execution error: User canceled. (-128)"):
            self.assertIsNone(self.ask())
        self.assertFalse(H.state_path().exists())

    def test_no_screen_falls_back_to_terminal(self):
        with self.dialog(1, "", "no display"), mock.patch.object(H.sys.stdin, "isatty", lambda: True), \
                mock.patch("builtins.input", lambda p: "2"), mock.patch("builtins.print"):
            self.assertEqual(self.ask(), "glm-code")
        with mock.patch.object(H.sys.stdin, "isatty", lambda: True), mock.patch("builtins.input", lambda p: "q"), \
                mock.patch("builtins.print"):
            self.assertIsNone(self.ask(gui=False))

    def test_not_a_terminal_keeps_default(self):
        with mock.patch.object(H.sys.stdin, "isatty", lambda: False):
            self.assertEqual(self.ask(gui=False), "claude")


class Homes(Base):
    """Сессии обоих домов: роль на GLM видна сторожу, линиям и счётчику сессий."""

    def setUp(self):
        super().setUp()
        home = self.dir / "home"
        self.claude, self.glm = home / ".claude" / "sessions", home / ".glm" / "sessions"
        for d in (self.claude, self.glm):
            d.mkdir(parents=True)
        self.env2 = mock.patch.dict(os.environ, {"HOME": str(home), "GLM_CODE_HOME": str(home / ".glm")})
        self.env2.start()
        for k in ("CLAUDE_SESSIONS_DIR", "CLAUDE_PROJECTS_DIR"):
            os.environ.pop(k, None)

    def tearDown(self):
        self.env2.stop()
        super().tearDown()

    def test_files_of_both_homes(self):
        (self.claude / "1.json").write_text(json.dumps({"pid": 1}))
        (self.glm / "2.json").write_text(json.dumps({"pid": 2}))
        self.assertEqual([f.name for f in L.session_files()], ["1.json", "2.json"])
        self.assertEqual(L.session_json(2), {"pid": 2})
        self.assertIsNone(L.session_json(3))

    def test_same_pid_in_both_homes_newest_wins(self):
        old, new = self.claude / "5.json", self.glm / "5.json"
        old.write_text(json.dumps({"who": "old"}))
        new.write_text(json.dumps({"who": "new"}))
        os.utime(old, (1000, 1000))
        self.assertEqual(L.session_json(5), {"who": "new"})

    def test_env_dir_is_the_only_one(self):
        only = self.dir / "only"
        only.mkdir()
        (self.glm / "2.json").write_text("{}")
        with mock.patch.dict(os.environ, {"CLAUDE_SESSIONS_DIR": str(only)}):
            self.assertEqual(L.session_files(), [])


if __name__ == "__main__":
    unittest.main()
