"""OPS-121: a task to a role with no live tap gives coord one `role.asleep` after 5 minutes. The tap file and the journal
are real files in a temporary folder; the clock is ctx.now and the mtime of the tap file.

Run: python3 -I -m unittest discover -s eval/nerve -p 'test_asleep.py'
"""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock
from datetime import timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается
import asleep  # noqa: E402
import nerve  # noqa: E402
from journal import NERVOUS, Journal, read_from  # noqa: E402
from test_nerve import FakeCtx  # noqa: E402

MIN = timedelta(minutes=1)


class Ctx(FakeCtx):
    def __init__(self, d):
        super().__init__(d)
        self.state_dir = d
        self.journal = Journal(os.path.join(d, "journal.jsonl"))


class AsleepTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.d = tmp.name
        self.ctx = Ctx(self.d)
        self.t0 = self.ctx.now
        self.mode()

    def mode(self, **kw):
        with open(os.path.join(self.d, "mode.json"), "w", encoding="utf-8") as f:
            json.dump({"phase": "day", "pause": False, **kw}, f)

    def tap(self, role="release", age=timedelta(hours=1), **cur):
        """The tap read the journal to its end and wrote its file `age` before now."""
        path, j = os.path.join(self.d, f"tap-{role}.json"), self.ctx.journal.path
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"offset": os.path.getsize(j) if os.path.exists(j) else 0, "held": [], **cur}, f)
        at = (self.ctx.now - age).timestamp()
        os.utime(path, (at, at))

    def task(self, *to, kind="assign", at=None):
        """A journal record with its own time: Journal.emit writes the real clock."""
        j = self.ctx.journal
        j.seq += 1
        rec = {"seq": j.seq, "ts": (at or self.ctx.now).isoformat(), "key": f"k{j.seq}", "kind": kind, "class": NERVOUS,
               "to": list(to), "text": "x", "src": "manual"}
        with open(j.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec) + "\n")
        return j.seq

    def go(self, minutes, step=1):
        """Passes every `step` minutes."""
        for _ in range(0, minutes, step):
            self.ctx.now += step * MIN
            asleep.poll(self.ctx)

    def told(self):
        return [r for r in read_from(self.ctx.journal.path, 0)[0] if r["kind"] == "role.asleep"]

    def test_a_task_without_a_tap_gives_one_event_after_5_minutes(self):
        self.tap()
        asleep.poll(self.ctx)
        one, two = self.task("release"), self.task("release", "plan")
        self.go(4)
        self.assertEqual(self.told(), [])
        self.go(60)
        got = self.told()
        self.assertEqual([(r["to"], r["class"]) for r in got], [(["coord"], NERVOUS)])
        self.assertIn(f"release не читает журнал: подписки (tap) нет, задания не прочитаны — seq {one}, {two}.",
                      got[0]["text"])

    def test_a_live_tap_gives_nothing(self):
        self.tap(age=timedelta(seconds=15))
        self.task("release")
        for _ in range(20):
            self.ctx.now += MIN
            os.utime(os.path.join(self.d, "tap-release.json"), (self.ctx.now.timestamp() - 15,) * 2)
            asleep.poll(self.ctx)
        self.assertEqual((self.told(), self.ctx.state["asleep"]), ([], {}))

    def test_a_tap_that_comes_back_in_5_minutes_gives_nothing(self):  # the Monitor expired, the session arms it again
        self.tap()
        self.task("release")
        self.go(4)
        self.tap(age=timedelta(0))
        self.go(1)
        self.tap()  # expired again, the task is read
        self.go(30)
        self.assertEqual(self.told(), [])

    def test_a_dead_tap_without_a_task_gives_nothing(self):
        self.tap()
        self.task("plan")
        self.task("release", kind="pr.merged")
        self.go(30)
        self.assertEqual(self.told(), [])

    def test_a_role_that_never_had_a_tap_is_not_checked(self):
        self.task("release")
        self.go(30)
        self.assertEqual(self.told(), [])

    def test_a_new_batch_waits_10_minutes_after_the_last_event(self):  # SE-41
        self.tap()
        self.task("release")
        self.go(6)
        new = self.task("release")
        self.go(8)
        self.assertEqual(len(self.told()), 1)
        self.go(5)
        self.assertEqual(len(self.told()), 2)
        self.assertIn(f"— seq {new}.", self.told()[1]["text"])

    def test_night_and_limit_hold_the_event_and_the_wait_starts_after_them(self):
        for held in ({"phase": "night"}, {"pause": True}):
            with self.subTest(held=held):
                self.ctx.state.clear()
                self.tap()
                before = len(self.told())
                self.mode(**held)
                self.task("release")
                self.go(120, 5)
                self.mode()
                self.go(4)
                self.assertEqual(len(self.told()), before)
                self.go(2)
                self.assertEqual(len(self.told()), before + 1)

    def test_the_wake_queue_of_a_lift_holds_the_event(self):  # the lift wakes the roles with 3 min between them
        self.tap()
        self.task("release")
        wake = {"lines": [["r.ab12", "release", "taibe"]]}
        self.ctx.state["budget"] = {"wake": wake}
        self.go(20)
        self.assertEqual(self.told(), [])
        wake["lines"] = []
        self.go(6)
        self.assertEqual(len(self.told()), 1)

    def test_a_task_held_by_the_tap_during_a_limit_counts(self):  # read, but never printed
        self.tap(held=["НЕРВ 10:24 assign: File the merge items", "НЕРВ 10:25 pr.merged: #1"])
        self.go(6)
        self.assertEqual([r["to"] for r in self.told()], [["coord"]])
        self.assertIn("придержано на лимите: 1.", self.told()[0]["text"])

    def test_coord_asleep_goes_to_control(self):
        self.tap("coord")
        self.task("coord")
        self.go(6)
        self.assertEqual([r["to"] for r in self.told()], [["release"]])

    def test_both_asleep_give_one_owner_item(self):  # OPS-152
        self.ctx.deliver = True
        self.tap("release")
        self.tap("coord")
        self.task("release", "coord")
        items = []
        with mock.patch("actions.owner_item", side_effect=lambda *a: items.append(a)):
            self.go(6)
        self.assertEqual(len({a[1] for a in items}), 1)
        self.assertIn("coord и release", items[0][2])

    def test_a_failed_journal_write_keeps_the_batch_for_the_next_pass(self):  # OPS-152
        self.tap()
        seq = self.task("release")
        with mock.patch.object(self.ctx, "emit", side_effect=RuntimeError("диск")):
            self.go(6)
        self.assertEqual(self.told(), [])
        self.go(3)
        got = self.told()
        self.assertEqual(len(got), 1)
        self.assertIn(f"seq {seq}", got[0]["text"])

    def test_an_old_task_is_not_raised(self):  # the first pass after the rollout
        self.tap()
        self.task("release", at=self.t0 - timedelta(hours=25))
        self.go(30)
        self.assertEqual(self.told(), [])

    def test_the_journal_tail_is_read_once(self):
        self.tap()
        self.task("release")
        self.go(1)
        self.assertEqual(self.ctx.state["asleep"]["release"]["pos"], os.path.getsize(self.ctx.journal.path))

    def test_other_products_are_checked_and_the_poll_is_wired(self):
        d = os.path.join(self.d, "peer")
        os.makedirs(d)
        peer = Ctx(d)
        self.ctx.peers = {"taibe": peer}
        with open(os.path.join(d, "tap-release.json"), "w", encoding="utf-8") as f:
            json.dump({"offset": 0}, f)
        os.utime(f.name, (0, 0))
        peer.journal.emit("a", "assign", NERVOUS, ["release"], "x")
        self.ctx.now = peer.now = asleep._dt(read_from(peer.journal.path, 0)[0][0]["ts"])
        self.go(6)
        self.assertEqual([r["to"] for r in read_from(peer.journal.path, 0)[0] if r["kind"] == "role.asleep"], [["coord"]])
        self.assertIn(("asleep", asleep.poll), nerve.POLLS)


if __name__ == "__main__":
    unittest.main()
