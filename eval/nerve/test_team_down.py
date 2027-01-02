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
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается
import actions  # noqa: E402
import nerve  # noqa: E402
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
        self.assertEqual((slug, iid), ("hr-helper", "c-team-down-2810-1441"))
        self.assertIn("hr-helper, taibe", title)
        self.assertRegex(cmd, r"^python3 -I \S+/eval/tools/team_plan\.py up 4$")
        self.at(240)
        self.assertEqual((len(self.sent), self.downs()), (1, [1, 1]))
        self.assertLessEqual(team_down.CHECK_S + 60, 300)

    def test_only_the_product_without_roles_alerts_with_its_own_key(self):
        self.lift()
        self.at(180, live={("hr-helper", "coord")})
        self.assertEqual(self.downs(), [0, 1])
        self.assertEqual([x[:2] for x in self.sent], [("taibe", "taibe-c-team-down-2810-1441")])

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
        self.at(180, fail=OSError("ps"))
        self.at(240, bad={"hr-helper", "taibe"})
        self.assertEqual((self.sent, self.downs()), ([], [0, 0]))
        self.at(300)
        self.assertEqual(([x[1] for x in self.sent], self.downs()), (["c-team-down-2810-1441"], [1, 1]))

    def test_an_unread_product_does_not_hide_another(self):  # backend N1 on #683
        self.lift()
        self.at(180, bad={"taibe"})
        self.assertEqual(([x[1] for x in self.sent], self.downs()), (["c-team-down-2810-1441"], [1, 0]))
        self.at(240, bad={"taibe"})
        self.assertEqual(len(self.sent), 1)
        self.at(300)  # taibe is read now: no roles, its own item
        self.assertEqual([x[1] for x in self.sent][1:], ["taibe-c-team-down-2810-1441-2"])
        self.assertIsNone(self.st["down"])

    def test_roles_unread_for_15_minutes_are_told_once(self):  # coord N1 on #683
        for kw in ({"bad": {"hr-helper", "taibe"}}, {"fail": OSError("ps")}):
            with self.subTest(str(kw)):
                self.sent.clear()
                self.lift(tag=str(kw))
                self.at(840, **kw)
                self.assertEqual(self.sent, [])
                self.at(900, **kw)
                self.assertIn("не видно, работают ли роли: hr-helper, taibe", self.sent[0][2])
                self.at(960, **kw)
                self.assertEqual((len(self.sent), self.st["down"], self.downs()), (1, None, [0, 0]))
        self.assertEqual(len([r for r in recs(self.pd, "nerve.error") if r["key"].endswith(":unread")]), 2)

    def test_a_queue_failure_is_tried_again_until_the_item_is_written(self):  # backend B1 on #683
        self.lift()
        for s in (180, 240, 300):
            self.at(s, queue_fail=RuntimeError("503"))
        self.assertEqual((self.downs(), self.sent), ([1, 1], []))
        self.assertEqual(len(recs(self.d, "nerve.error")), 1)
        self.at(3600)
        self.at(3660)
        self.assertEqual([x[1] for x in self.sent], ["c-team-down-2810-1441"])
        self.assertIsNone(self.st["down"])

    def test_a_journal_failure_does_not_stop_the_item(self):  # release on #683
        self.lift()
        with mock.patch.object(self.ctx, "emit", side_effect=OSError("disk")), \
                mock.patch.object(self.peer, "emit", side_effect=OSError("disk")):
            self.at(180)
            self.at(240)
        self.assertEqual(([x[1] for x in self.sent], self.st["down"]), (["c-team-down-2810-1441"], None))

    def test_roles_that_come_up_end_the_retries(self):
        self.lift()
        self.at(180, queue_fail=RuntimeError("503"))
        self.at(240, live={("hr-helper", "coord"), ("taibe", "coord")})
        self.assertEqual((self.sent, self.st["down"]), ([], None))

    def test_a_product_without_delivery_is_not_counted(self):
        self.peer.deliver = False
        self.lift()
        self.at(180, live={("hr-helper", "coord")})
        self.assertEqual((self.sent, self.downs()), ([], [0, 0]))

    @unittest.skipUnless(os.path.isdir(os.path.join(HERE, "..", "..", "instances")),
                         "нет instances/ — выгрузка только eval")
    def test_the_default_product_is_checked_by_its_name_not_by_the_repo_path(self):  # SE-265
        """config.json slug не несёт (render его не пишет): продукт по умолчанию искали под путём repo_root, а
        live_set отбирает роли по имени продукта — ноль ролей и ложный пункт с путём в заголовке."""
        self.ctx = Ctx(self.d, slug=None, root="/x/HR_Helper-v2")
        self.ctx.peers = {}
        nerve.apply_default_slug(self.ctx.cfg)
        self.lift()
        seen = self.at(180)
        self.assertEqual(set(seen.call_args.args[0]), {"hr-helper"})
        (slug, iid, title, _cmd), = self.sent
        self.assertEqual((slug, iid), ("hr-helper", "c-team-down-2810-1441"))
        self.assertIn("hr-helper", title)
        self.assertNotIn("/x/HR_Helper-v2", title)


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
