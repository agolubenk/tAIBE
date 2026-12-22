"""SE-219 in the Nerve: a role with a task that the lift did not wake (the row has a kind, no Enter) gets `limit.stuck`
to coord and Control (not to the role itself) at once, in the journal of its product, and one owner item through the
queue of the default product. One alert and one item per line and lift. actions.owner_item is a mock (no network);
the queue fake and the contexts are in test_unstick.py.

Run: python3 -I -m unittest discover -s eval/nerve -p 'test_unstick_stuck.py'
"""
import os
import sys
import tempfile
import unittest
from datetime import timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import wake  # noqa: E402
from test_unstick import LABEL, NOW, OUT, PANES, RESET, HIT, Ctx, QueueBase, recs, task  # noqa: E402


class StuckAlertTest(QueueBase):

    KEY = f"limit:unstick:{RESET}:stuck:"

    def alerts(self, d):
        return [(r["key"], r["class"], r["to"]) for r in recs(d, "limit.stuck")]

    def lift(self, ctx, panes, out=OUT, **kw):
        with self.fake(panes, out, **kw):
            wake.start(ctx, st := {}, RESET, HIT, RESET, LABEL)
            for n in range(len(panes)):
                wake.step(ctx, st, NOW + timedelta(minutes=3 * n), False)
        return st

    def test_an_opened_role_that_stays_alerts_coord_control_and_the_owner(self):
        ctx = Ctx(self.d)
        task(ctx, ["plan"])
        self.lift(ctx, [PANES[1]])
        self.assertEqual(self.alerts(self.d), [(self.KEY + "r.cd34", "nervous", ["coord", "release"])])
        self.assertEqual(recs(self.d, "limit.stuck")[0]["text"],
                         f"plan (r.cd34, панель %8), {LABEL}: стоит — esc; menu stayed. Нерв больше клавиш не нажмёт; "
                         "нужен владелец (пункт очереди).")
        self.assertEqual([(slug, iid, title) for slug, iid, title, _ in self.items],
                         [("hr-helper", "c-limit-stuck-2810-1440-cd34",
                           "Нерв: plan (r.cd34) стоит после лимита — нужен ввод в окне роли")])
        self.assertIn("исход «esc; menu stayed»", self.items[0][3])

    def test_no_alert_for_a_woken_role_a_role_without_a_task_or_a_pane_without_the_limit(self):
        ctx = Ctx(self.d)
        task(ctx, ["backend", "release"])  # plan: no task (D7); release: status busy, no kind
        self.lift(ctx, PANES)
        self.assertEqual((self.alerts(self.d), self.items), ([], []))

    def test_a_stuck_coord_alerts_control_only(self):
        out = dict(OUT, **{"r.co00": ("idle", "idle after limit: input not empty, no keys: no stash in claude 2.1.300",
                                      "", False)})
        self.lift(Ctx(self.d), [PANES[3]], out)
        self.assertEqual(self.alerts(self.d), [(self.KEY + "r.co00", "nervous", ["release"])])
        self.assertEqual([iid for _, iid, _, _ in self.items], ["c-limit-stuck-2810-1440-co00"])

    def test_a_peer_role_alerts_in_its_journal_and_its_item_has_the_prefix(self):
        with tempfile.TemporaryDirectory() as pd:
            ctx, peer = Ctx(self.d), Ctx(pd, root="/x/tAIBE", slug="taibe")
            ctx.peers = {"taibe": peer}
            task(peer, ["plan"])
            self.lift(ctx, [PANES[1][:4] + ("/x/tAIBE/worktrees/fix/y",)])
            self.assertEqual((self.alerts(pd), self.alerts(self.d)), ([(self.KEY + "r.cd34", "nervous",
                                                                         ["coord", "release"])], []))
        self.assertEqual([(slug, iid) for slug, iid, _, _ in self.items],
                         [("hr-helper", "taibe-c-limit-stuck-2810-1440-cd34")])  # the queue of the default product

    def test_a_queue_failure_is_one_error_line_and_the_lift_goes_on(self):
        ctx = Ctx(self.d)
        task(ctx, ["plan"])
        st = self.lift(ctx, [PANES[1]], queue_fail=RuntimeError("очередь PUT: 503"))
        self.assertEqual(self.alerts(self.d), [(self.KEY + "r.cd34", "nervous", ["coord", "release"])])
        self.assertEqual([(r["key"], r["to"]) for r in recs(self.d, "nerve.error")],
                         [(self.KEY + "r.cd34:error", ["release"])])
        self.assertIn("c-limit-stuck-2810-1440-cd34 не создан: RuntimeError", recs(self.d, "nerve.error")[0]["text"])
        self.assertEqual([r["key"].rsplit(":", 1)[1] for r in recs(self.d)], ["r.cd34", "summary"])
        self.assertIsNone(st["wake"])

    def test_no_owner_item_without_the_switch_or_the_delivery_of_the_peer(self):
        off = Ctx(self.d)
        off.cfg = dict(off.cfg, queue=dict(off.cfg["queue"], owner_items=False))
        task(off, ["plan"])
        self.lift(off, [PANES[1]])
        with tempfile.TemporaryDirectory() as pd:
            ctx, peer = Ctx(self.d), Ctx(pd, root="/x/tAIBE", slug="taibe", deliver=False)
            ctx.peers = {"taibe": peer}
            task(peer, ["plan"])
            self.lift(ctx, [("r.gh78", "plan", "%9", "ttys009", "/x/tAIBE")], {"r.gh78": OUT["r.cd34"]})
            self.assertEqual(len(self.alerts(pd)), 1)
        self.assertEqual((len(self.alerts(self.d)), self.items), (1, []))

    def test_one_alert_and_one_item_per_line_and_lift(self):
        ctx = Ctx(self.d)
        w = {"label": LABEL, "reset": RESET}
        d = {"role": "plan", "line": "r.cd34", "pane": "%8", "action": "esc; menu stayed"}
        with self.fake():
            wake.alert(ctx, ctx, f"limit:unstick:{RESET}:", w, d)
            wake.alert(ctx, ctx, f"limit:unstick:{RESET}:", w, d)
        self.assertEqual((len(self.alerts(self.d)), len(self.items)), (1, 1))


if __name__ == "__main__":
    unittest.main()
