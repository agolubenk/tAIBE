#!/usr/bin/env python3
"""Тесты корневого помощника VPN-профилей (OPS-85): аргументы, два вида, отзыв, сокет, ошибки."""
import importlib.util
import io
import json
import os
import tempfile
import threading
import unittest
from types import SimpleNamespace
from contextlib import redirect_stdout
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, file))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Helper:
    def __init__(self, tunnel="10.77.0.3", code=0):
        self.tunnel, self.code, self.calls = tunnel, code, []

    def __call__(self, argv, **kwargs):
        args = argv[2:]
        self.calls.append(args)
        if self.code:
            return SimpleNamespace(returncode=self.code, stdout=b"", stderr=b"wg-issue.sh: \xd0\xbe\xd1\x88\xd0\xb8\xd0\xb1\xd0\xba\xd0\xb0")
        if args[0] == "--revoke":
            return SimpleNamespace(returncode=0, stdout=b"", stderr="отозвано".encode())
        kind = args[1]
        out = "[Interface]\nPrivateKey = SECRET\nAddress = %s/32\nAllowed=%s\n" % (self.tunnel, kind)
        return SimpleNamespace(returncode=0, stdout=out.encode(), stderr="лог".encode())


class ProcessTest(unittest.TestCase):
    def setUp(self):
        self.mod = load("hrh_ops_vpn_admin", "hrh-ops-vpn-admin.py")
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.fake = os.path.join(d.name, "wg-issue.sh")
        open(self.fake, "w").close()
        self.mod.WG_ISSUE = self.fake

    def test_issue_internal_and_internet(self):
        run = Helper()
        out = self.mod.process({"action": "issue", "label": "anna", "kind": "internal"}, runner=run)
        self.assertEqual(out["tunnelIp"], "10.77.0.3")
        self.assertIn("Allowed=internal", out["config"])
        self.assertEqual(run.calls[0], ["anna", "internal"])
        out = self.mod.process({"action": "issue", "label": "bob", "kind": "internet"}, runner=run)
        self.assertIn("Allowed=internet", out["config"])

    def test_revoke(self):
        run = Helper()
        self.assertEqual(self.mod.process({"action": "revoke", "label": "anna"}, runner=run), {"ok": True})
        self.assertEqual(run.calls[0], ["--revoke", "anna"])

    def test_bad_input(self):
        run = Helper()
        for req in (
            {"action": "issue", "label": "anna", "kind": "other"},
            {"action": "issue", "label": "плохое", "kind": "internal"},
            {"action": "nope", "label": "anna"},
            {"action": "issue", "label": "anna"},
            "не объект",
        ):
            self.assertIn("error", self.mod.process(req, runner=run))
        self.assertEqual(run.calls, [])

    def test_failure_and_missing_script(self):
        self.assertIn("error", self.mod.process({"action": "issue", "label": "anna", "kind": "internal"}, runner=Helper(code=1)))
        self.mod.WG_ISSUE = os.path.join(os.path.dirname(self.fake), "нет.sh")
        self.assertIn("error", self.mod.process({"action": "issue", "label": "anna", "kind": "internal"}))

    def test_socket_roundtrip(self):
        sock = os.path.join(os.path.dirname(self.fake), "admin.sock")
        with mock.patch.object(self.mod, "process", return_value={"ok": True}), mock.patch.object(self.mod, "SOCKET", sock):
            t = threading.Thread(target=self.mod.serve, args=(sock,), daemon=True)
            t.start()
            buf = io.StringIO()
            rc = 1
            # Сокет появляется в файловой системе раньше listen() — ждём первый успешный ответ.
            for _ in range(100):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    rc = self.mod.client(["revoke", "anna"], sock)
                if rc == 0:
                    break
                threading.Event().wait(0.02)
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(buf.getvalue()), {"ok": True})

    def test_agent_calls_socket(self):
        agent = load("hrh_ops_agent_mod", "hrh-ops-agent.py")
        ex = agent.Executor(mock.Mock(restart_deny=[], restart_allow=["*"], restart_projects=["x"], restart_cooldown=0))
        ex._finish = mock.Mock()
        with mock.patch.object(agent.Executor, "_vpn_call", return_value={"tunnelIp": "10.77.0.3"}) as call:
            ex._vpn(7, "vpn_issue_internal", "anna")
            self.assertEqual(call.call_args[0][0], {"action": "issue", "label": "anna", "kind": "internal"})
            ex._finish.assert_called_with(7, "succeeded", '{"tunnelIp": "10.77.0.3"}')
        with mock.patch.object(agent.Executor, "_vpn_call", return_value={"ok": True}) as call:
            ex._vpn(8, "vpn_revoke", "anna")
            self.assertEqual(call.call_args[0][0], {"action": "revoke", "label": "anna"})
        with mock.patch.object(agent.Executor, "_vpn_call", return_value={"error": "нет прав"}):
            ex._vpn(9, "vpn_issue_internet", "bob")
            ex._finish.assert_called_with(9, "failed", "нет прав")
        with mock.patch.object(agent.Executor, "_vpn_call", side_effect=OSError("сокета нет")):
            ex._vpn(10, "vpn_issue_internal", "anna")
            ex._finish.assert_called_with(10, "failed", "сбой выдачи VPN-профиля: сокета нет")

    def test_agent_refuses_bad_label(self):
        agent = load("hrh_ops_agent_bad", "hrh-ops-agent.py")
        ex = agent.Executor(mock.Mock(restart_deny=[], restart_allow=["*"], restart_projects=["x"], restart_cooldown=0))
        ex._finish = mock.Mock()
        with mock.patch.object(agent, "run") as run:
            ex.execute([{"id": 1, "type": "vpn_issue_internal", "target": "плохое имя"}], None)
            run.assert_not_called()
            ex._finish.assert_called_with(1, "failed", "недопустимое имя устройства")


if __name__ == "__main__":
    unittest.main()
