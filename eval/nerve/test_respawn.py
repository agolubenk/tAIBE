"""SE-229: на сбросе окна coord каждого активного продукта, которого нет среди живых, поднимается сам
(eval/nerve/respawn.py). Мёртвый coord — вся команда спит; пауза владельца и сбой проверки подъём не трогают.
SE-228: из нескольких панелей одной роли будим одну — свежую запись линии.

Run: python3 -I -m unittest discover -s eval/nerve -p 'test_respawn.py'
"""
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import actions  # noqa: E402
import budget  # noqa: E402
import respawn  # noqa: E402
import sources  # noqa: E402
import wake  # noqa: E402
from journal import Journal, read_from  # noqa: E402
from test_nerve import CFG, MSK  # noqa: E402

RESET = "2026-10-28T14:40+03:00"
HIT = "2026-10-28T10:52+03:00"
LIM = {"kind": "session", "hit": HIT, "reset": RESET, "resume": RESET}


class Ctx:
    def __init__(self, d, root, slug="hr-helper"):
        self.cfg = dict(CFG, repo_root=root, slug=slug)
        self.tz = MSK
        self.now = datetime(2026, 10, 28, 14, 41, tzinfo=MSK).astimezone(timezone.utc)
        self.projects_root = d
        self.journal = Journal(os.path.join(d, "j.jsonl"))
        self.deliver = True
        self.state = {}
        self.peers = None

    def emit(self, key, kind, cls, to, text, src="", **extra):
        return self.journal.emit(key, kind, cls, to, text, src, **extra)

    emit_account = emit

    def write_mode(self, mode):
        self.mode = mode


def events(ctx, kind="limit.respawn"):
    return [r for r in read_from(ctx.journal.path, 0)[0] if r["kind"] == kind]


class RespawnTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        self.ctx = Ctx(self.root.name, self.root.name)

    def run_reset(self, live=None, side_effect=None, paused=False):
        with mock.patch.object(respawn, "owner_paused", return_value=paused), \
                mock.patch.object(respawn, "coord_live", return_value=live, side_effect=side_effect), \
                mock.patch.object(respawn.subprocess, "Popen") as popen:
            got = respawn.on_reset(self.ctx, LIM)
        return got, popen

    def test_dead_coord_is_spawned_without_waiting(self):
        got, popen = self.run_reset(live=False)
        self.assertTrue(got)
        cmd = popen.call_args.args[0]
        self.assertEqual(cmd[:4], ["bash", os.path.abspath(respawn.SPAWN), "--launch", "--role"])
        self.assertEqual(cmd[4:], ["coord", "--product", "hr-helper"])
        self.assertEqual(popen.call_args.kwargs["cwd"], self.root.name)
        self.assertEqual(popen.call_args.kwargs["env"]["SPAWN_GATE"], "off")
        self.assertEqual(len(events(self.ctx)), 1)
        self.assertIn("coord не жив", events(self.ctx)[0]["text"])

    def test_live_coord_is_left_alone(self):
        got, popen = self.run_reset(live=True)
        self.assertFalse(got)
        popen.assert_not_called()
        self.assertEqual(events(self.ctx), [])

    def test_owner_pause_holds_the_respawn(self):
        got, popen = self.run_reset(live=False, paused=True)
        self.assertFalse(got)
        popen.assert_not_called()

    def test_missing_product_root_is_skipped(self):
        self.ctx.cfg["repo_root"] = os.path.join(self.root.name, "нет-такой-папки")
        got, popen = self.run_reset(live=False)
        self.assertFalse(got)
        popen.assert_not_called()

    def test_a_broken_check_does_not_spawn_and_tells_release(self):
        got, popen = self.run_reset(side_effect=OSError("ps недоступен"))
        self.assertFalse(got)
        popen.assert_not_called()
        self.assertEqual(len(events(self.ctx, "nerve.error")), 1)

    def test_poll_budget_respawns_once_on_the_reset(self):
        old = (mock.patch.object(budget, "Meter"), mock.patch.object(sources, "active_roles", return_value=["coord"]),
               mock.patch.object(wake, "start"), mock.patch.object(wake, "step"),
               mock.patch.object(respawn, "on_reset"))
        with old[0] as meter_cls, old[1], old[2], old[3], old[4] as on_reset:
            meter_cls.return_value.update.return_value = []
            meter_cls.return_value.total.return_value = 0.0
            ctx = Ctx(self.root.name, self.root.name)
            ctx.state = {"budget": {"meter": {}, "waves": [], "limit": dict(LIM), "checked": "", "warned": "",
                                    "calibrated": "x"}}
            actions.poll_budget(ctx)
        on_reset.assert_called_once()
        self.assertEqual(on_reset.call_args.args[1]["reset"], RESET)
        self.assertIsNone(ctx.state["budget"]["limit"])


class OnePanePerRoleTest(unittest.TestCase):
    def test_newest_line_of_the_role_survives(self):
        from test_unstick import Ctx as Q
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        ctx = Q(d.name)
        home = ctx.cfg["repo_root"]
        panes = [("r.old1", "backend", "%7", "ttys001", home),
                 ("r.new1", "backend", "%8", "ttys002", home),
                 ("r.co00", "coord", "%6", "ttys003", home)]
        at = {"r.old1": "2026-10-28T10:00:00", "r.new1": "2026-10-28T12:00:00", "r.co00": "2026-10-28T11:00:00"}
        with mock.patch.object(wake, "line_at", side_effect=lambda ln: at[ln]):
            got = wake.one_per_role([ctx], panes)
        self.assertEqual([p[0] for p in got], ["r.new1", "r.co00"])

    def test_different_products_do_not_collapse(self):
        from test_unstick import Ctx as Q
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        a = Q(d.name, slug="hr-helper")
        b = Q(d.name, slug="taibe", root="/другой")
        panes = [("r.a", "backend", "%7", "t", a.cfg["repo_root"]),
                 ("r.b", "backend", "%8", "t", b.cfg["repo_root"])]
        with mock.patch.object(wake, "line_at", return_value="2026-10-28T11:00:00"):
            got = wake.one_per_role([a, b], panes)
        self.assertEqual(sorted(p[0] for p in got), ["r.a", "r.b"])


if __name__ == "__main__":
    unittest.main()
