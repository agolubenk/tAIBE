"""SE-210: after a lift with no live role of a product the owner gets one item with the start command within 5 minutes.
team_plan.live_set, the pause and actions.owner_item are mocks: no ps, no tmux, no network.

Run: python3 -I -m unittest discover -s eval/nerve -p 'test_team_down.py'
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import timedelta
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import actions  # noqa: E402
import sources  # noqa: E402
import team_down  # noqa: E402
import team_plan  # noqa: E402 — eval/tools on sys.path through budget
import wake  # noqa: E402
from test_unstick import HIT, LABEL, NOW, RESET, Ctx, QueueBase, recs  # noqa: E402

LIMIT = {"hit": HIT, "reset": RESET, "resume": RESET}


class TeamDownTest(QueueBase):
    def setUp(self):
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.pd = tmp.name
        self.ctx, self.peer = Ctx(self.d), Ctx(self.pd, root="/x/tAIBE", slug="taibe")
        self.ctx.peers = {"taibe": self.peer}
        self.st = {}
        self.sent = []

    def at(self, seconds, live=(), bad=(), paused=False, fail=None, queue_fail=None):
        self.ctx.now = NOW + timedelta(seconds=seconds)

        def item(c, iid, title, body, cmd=""):
            if queue_fail:
                raise queue_fail
            self.sent.append((c.cfg["slug"], iid, title, cmd))
        with self.fake([], paused=paused), mock.patch.object(actions, "owner_item", side_effect=item), \
                mock.patch.object(team_plan, "live_set", side_effect=fail, return_value=(set(live), set(bad))) as seen:
            wake.due(self.ctx, self.st, self.ctx.now)
        return seen

    def lift(self, tag=RESET):
        self.ctx.now = NOW
        with self.fake([]):
            wake.start(self.ctx, self.st, tag, HIT, RESET, LABEL)

    def downs(self):
        return [len(recs(d, "team.down")) for d in (self.d, self.pd)]

    def test_no_live_roles_is_one_item_with_the_command_within_five_minutes(self):  # acceptance 1
        self.lift()
        self.at(120)
        self.assertEqual(self.sent, [])
        seen = self.at(180)
        self.assertEqual(set(seen.call_args.args[0]), {"hr-helper", "taibe"})
        self.assertEqual(self.downs(), [1, 1])
        (slug, iid, title, cmd), = self.sent
        self.assertEqual((slug, iid), ("hr-helper", "c-team-down-2810-1444"))
        self.assertIn("hr-helper, taibe", title)
        self.assertRegex(cmd, r"^python3 -I \S+/eval/tools/team_plan\.py up 4$")
        self.at(240)
        self.assertEqual((len(self.sent), self.downs()), (1, [1, 1]))
        self.assertLessEqual(team_down.CHECK_S + 60, 300)

    def test_only_the_product_without_roles_alerts_with_its_own_key(self):
        self.lift()
        self.at(180, live={("hr-helper", "coord")})
        self.assertEqual(self.downs(), [0, 1])
        self.assertEqual([x[:2] for x in self.sent], [("taibe", "taibe-c-team-down-2810-1444")])

    def test_live_roles_the_pause_and_a_new_limit_are_silent(self):
        both = {("hr-helper", "coord"), ("taibe", "backend")}
        for name, kw, limit in (("live", {"live": both}, None), ("pause", {"paused": True}, None), ("limit", {}, LIMIT)):
            with self.subTest(name):
                self.lift()
                self.st["limit"] = limit
                self.at(180, **kw)
                self.assertIsNone(self.st["down"])
                self.assertEqual((self.sent, self.downs()), ([], [0, 0]))

    def test_unread_roles_are_not_zero_and_are_read_again(self):
        self.lift()
        self.at(180, bad={"taibe"})
        self.at(240, fail=OSError("ps"))
        self.at(300, fail=OSError("ps"))
        self.assertEqual((self.sent, self.downs()), ([], [0, 0]))
        self.assertEqual(len(recs(self.d, "nerve.error")), 1)
        self.at(360)
        self.assertEqual(len(self.sent), 1)

    def test_a_queue_failure_is_an_error_line(self):
        self.lift()
        self.at(180, queue_fail=RuntimeError("503"))
        self.assertEqual(self.downs(), [1, 1])
        self.assertIn("не создан: RuntimeError", recs(self.d, "nerve.error")[0]["text"])

    def test_a_product_without_delivery_is_not_counted(self):
        self.peer.deliver = False
        self.lift()
        self.at(180, live={("hr-helper", "coord")})
        self.assertEqual((self.sent, self.downs()), ([], [0, 0]))


class OwnerItemTest(QueueBase):
    def test_the_command_goes_into_the_item_and_only_when_given(self):
        ctx, got = Ctx(self.d), []
        ctx.state_dir, ctx.oq_token = self.d, lambda: "t"

        def run(args, stdin=""):
            if "PUT" in args:
                with open(args[args.index("--data-binary") + 1][1:], encoding="utf-8") as f:
                    got.append(json.load(f)["data"])
            return 0, "404", ""
        with mock.patch.object(sources, "run", side_effect=run):
            actions.owner_item(ctx, "c-a", "t", "b", cmd="python3 x up 4")
            actions.owner_item(ctx, "c-b", "t", "b")
        self.assertEqual([x.get("cmd") for x in got], ["python3 x up 4", None])


if __name__ == "__main__":
    unittest.main()
