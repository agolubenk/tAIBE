# -*- coding: utf-8 -*-
"""Тесты нумерации ролей и токенов очереди."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается

import io
import re
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr
from unittest import mock

from test_nerve import CFG

import nerve  # noqa: E402


class RoleNumberingTest(unittest.TestCase):
    """Role numbers live in two places: team.roles here and role_num() in spawn_session.sh. If only one changes,
    «emit 4» silently reaches a different role than the session launched as role 4."""

    SPAWN_LIB = os.path.join(HERE, "..", "tools", "spawn_lib.sh")

    @unittest.skipUnless(os.path.exists(SPAWN_LIB), "нет eval/tools/spawn_lib.sh — выгрузка только eval/nerve")
    def test_spawn_session_role_num_matches_team_roles(self):
        with open(self.SPAWN_LIB, encoding="utf-8") as f:
            body = re.search(r"^role_num\(\) \{\n(.*?)^\}", f.read(), re.S | re.M)
        self.assertIsNotNone(body, f"role_num() not found in {self.SPAWN_LIB}")
        numbered = {key: int(n) for key, n in re.findall(r"([\w-]+)\) echo (\d+)", body.group(1))}
        expected = {key: i for i, key in enumerate(CFG["team"]["roles"], 1)}
        self.assertEqual(numbered, expected)


class QueueTokenTest(unittest.TestCase):
    """Срез «Сессий» продукта уходит его токеном: токен основного продукта видит только свой продукт (17.12: PUT taibe
    токеном HR — «консоль не приняла taibe»)."""

    def ctx(self, secrets, token_name=None):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, ignore_errors=True)
        c = nerve.Ctx(CFG, d)
        if token_name:
            c.token_name = token_name
        asked = []

        def fake(cmd, **kw):
            asked.append(cmd[-1])
            return mock.Mock(stdout=secrets.get(cmd[-1], "") + "\n", returncode=0)
        return c, asked, fake

    def test_default_product_reads_oq_token(self):
        c, asked, fake = self.ctx({"OQ_TOKEN": "tok-hr"})
        with mock.patch.object(nerve.subprocess, "run", side_effect=fake):
            self.assertEqual(c.oq_token(), "tok-hr")
            self.assertEqual(c.oq_token(), "tok-hr")
        self.assertEqual(asked, ["OQ_TOKEN"])

    def test_peer_reads_its_product_token(self):
        c, asked, fake = self.ctx({"OQ_TOKEN": "tok-hr", "OQ_TOKEN_taibe": "tok-tb"}, "OQ_TOKEN_taibe")
        with mock.patch.object(nerve.subprocess, "run", side_effect=fake):
            self.assertEqual(c.oq_token(), "tok-tb")
        self.assertEqual(asked, ["OQ_TOKEN_taibe"])

    def test_peer_without_its_secret_falls_back_to_oq_token(self):
        c, asked, fake = self.ctx({"OQ_TOKEN": "tok-hr"}, "OQ_TOKEN_taibe")
        with mock.patch.object(nerve.subprocess, "run", side_effect=fake), redirect_stderr(io.StringIO()) as err:
            self.assertEqual(c.oq_token(), "tok-hr")
        self.assertEqual(asked, ["OQ_TOKEN_taibe", "OQ_TOKEN"])
        self.assertIn("нет OQ_TOKEN_taibe", err.getvalue())

    def test_no_secret_at_all_raises(self):
        c, _, fake = self.ctx({}, "OQ_TOKEN_taibe")
        with mock.patch.object(nerve.subprocess, "run", side_effect=fake), redirect_stderr(io.StringIO()):
            with self.assertRaises(RuntimeError):
                c.oq_token()

    def test_peer_contexts_name_the_product_token(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, ignore_errors=True)
        tb = dict(CFG, active=True, slug="taibe")
        with mock.patch.object(nerve, "product_state", return_value=d):
            peers = nerve.peer_contexts(False, ("hr-helper", {"hr-helper": CFG, "taibe": tb}))
        self.assertEqual(peers["taibe"].token_name, "OQ_TOKEN_taibe")


if __name__ == "__main__":
    unittest.main()
