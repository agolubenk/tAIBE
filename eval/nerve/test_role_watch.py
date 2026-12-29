"""SE-219, card items 1 and 3: the role watch. A role that got Enter from the lift and whose transcript does not grow
for 15 minutes gets `limit.stuck` and an owner item (the same key as the alert at once: one per line and lift). An owner
answer to coord, while the coord transcript does not grow for 15 minutes, gets a copy to Control. map_roles is a mock
(no real transcripts) except in one test; actions.owner_item is a mock (no network).

Run: python3 -I -m unittest discover -s eval/nerve -p 'test_role_watch.py'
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
import role_watch  # noqa: E402
import sources  # noqa: E402
import wake  # noqa: E402
from test_queue_poll import FakeCurl, QueueCtx, _item  # noqa: E402
from test_unstick import LABEL, NOW, OUT, PANES, RESET, HIT, Ctx, QueueBase, recs, task  # noqa: E402

KEY = f"limit:unstick:{RESET}:stuck:"
LATE = NOW + timedelta(seconds=role_watch.SILENCE_S)


class LiftWatchTest(QueueBase):

    def setUp(self):
        super().setUp()
        self.seen = {}  # slug → {role: (path, mtime)}
        self.mapped = []
        self.map_patch = mock.patch.object(sources, "map_roles", side_effect=self.map_roles)
        self.map_patch.start()
        self.addCleanup(self.map_patch.stop)

    def map_roles(self, c):
        self.mapped.append(c.cfg["slug"])
        return self.seen.get(c.cfg["slug"], {})

    def lift(self, ctx, panes, out=OUT):
        with self.fake(panes, out):
            wake.start(ctx, st := {}, RESET, HIT, RESET, LABEL)
            wake.step(ctx, st, NOW, False)
        return st

    def poll(self, ctx, at=LATE):
        ctx.now = at
        with self.fake():
            role_watch.poll(ctx)

    def alerts(self, d):
        return [(r["key"], r["to"]) for r in recs(d, "limit.stuck")]

    def test_a_woken_role_without_transcript_growth_alerts_after_15_minutes(self):
        ctx = Ctx(self.d)
        task(ctx, ["backend"])
        self.lift(ctx, [PANES[0]])
        self.assertEqual([(w["kind"], w["role"], w["key"]) for w in ctx.state["role_watch"]],
                         [("lift", "backend", KEY + "r.ab12")])
        self.seen["hr-helper"] = {"backend": ("t.jsonl", NOW.timestamp() - 60)}
        self.poll(ctx, LATE - timedelta(seconds=1))
        self.assertEqual((self.alerts(self.d), self.mapped, len(ctx.state["role_watch"])), ([], [], 1),
                         "before the deadline: no event and no transcript scan")
        self.poll(ctx)
        self.assertEqual(self.alerts(self.d), [(KEY + "r.ab12", ["coord", "release"])])
        self.assertIn("backend (r.ab12, панель %7), сброс 28.10 14:40: стоит — esc, enter, затем 15 мин тишины",
                      recs(self.d, "limit.stuck")[0]["text"])
        self.assertEqual([iid for _, iid, _, _ in self.items], ["c-limit-stuck-2810-1440-ab12"])
        self.assertEqual(ctx.state["role_watch"], [])

    def test_a_growing_transcript_clears_the_watch_without_an_event(self):
        ctx = Ctx(self.d)
        task(ctx, ["backend"])
        self.lift(ctx, [PANES[0]])
        self.seen["hr-helper"] = {"backend": ("t.jsonl", NOW.timestamp() + 30)}
        self.poll(ctx)
        self.assertEqual((self.alerts(self.d), self.items, ctx.state["role_watch"]), ([], [], []))

    def test_no_transcript_alerts_a_team_role_but_not_an_unknown_one(self):
        ctx = Ctx(self.d)
        for role, want in (("backend", 1), ("ghost", 0)):
            with self.subTest(role):
                ctx.state["role_watch"] = []
                role_watch.watch(ctx, "lift", role, NOW, f"{KEY}r.{role}", "esc, enter", pre=KEY[:-6],
                                 label=LABEL, reset=RESET, line=f"r.{role}", pane="%1")
                self.poll(ctx)
                self.assertEqual(len([k for k, _ in self.alerts(self.d) if k.endswith(role)]), want)

    def test_a_role_without_enter_is_checked_again_after_5_minutes(self):  # SE-240
        """22.12: five alarms were false, the roles went on alone within 3 minutes."""
        path = os.path.join(self.d, "plan.jsonl")
        at = NOW + timedelta(seconds=30)
        old, new = NOW - timedelta(hours=1), at
        refusal = {"isApiErrorMessage": True, "message": {"content": [
            {"type": "text", "text": "You've hit your session limit · resets 7:20pm (Europe/Minsk)"}]}}

        def line(ts, **extra):
            return json.dumps(dict({"type": "assistant", "timestamp": ts.isoformat()}, **extra))
        for name, text, mtime, want in (
                ("answered", line(new), at, 0),
                ("a new refusal: the next lift takes it", line(new, **refusal), at, 0),
                ("a large output only", '{"type":"user"}', at, 0),
                ("only Esc wrote to the file", line(old, **refusal) + '\n{"type":"user"}', at, 1),
                ("the file did not grow", line(old), old, 1),
                ("no transcript", None, None, 1)):
            with self.subTest(name), tempfile.TemporaryDirectory() as d:
                self.items.clear()
                ctx = Ctx(d)
                task(ctx, ["plan"])
                self.lift(ctx, [PANES[1]])
                self.assertEqual([(w["kind"], w["role"], w["key"]) for w in ctx.state["role_watch"]],
                                 [("stuck", "plan", KEY + "r.cd34")])
                self.seen["hr-helper"] = {}
                if text is not None:
                    with open(path, "w", encoding="utf-8") as f:
                        f.write(text + "\n")
                    self.seen["hr-helper"] = {"plan": (path, mtime.timestamp())}
                self.poll(ctx, NOW + timedelta(seconds=role_watch.RECHECK_S - 1))
                self.assertEqual((self.alerts(d), len(ctx.state["role_watch"])), ([], 1))
                self.poll(ctx, NOW + timedelta(seconds=role_watch.RECHECK_S))
                self.assertEqual((len(self.alerts(d)), len(self.items), ctx.state["role_watch"]), (want, want, []))

    def test_a_busy_role_or_a_role_without_a_task_gets_no_watch(self):
        ctx = Ctx(self.d)
        task(ctx, ["release"])
        self.lift(ctx, PANES[1:3])
        self.assertEqual(ctx.state.get("role_watch", []), [])

    def test_a_role_outside_the_team_alerts_at_once(self):  # map_roles does not see it: no second check
        ctx = Ctx(self.d)
        task(ctx, ["ghost"])
        self.lift(ctx, [("r.cd34", "ghost") + PANES[1][2:]])
        self.assertEqual((self.alerts(self.d), ctx.state.get("role_watch", [])),
                         ([(KEY + "r.cd34", ["coord", "release"])], []))

    def test_one_alert_per_line_and_lift_and_one_watch_per_key(self):
        ctx = Ctx(self.d)
        task(ctx, ["backend"])
        self.lift(ctx, [PANES[0]])
        role_watch.watch(ctx, "lift", "backend", NOW, KEY + "r.ab12", "again", pre="x")
        self.assertEqual(len(ctx.state["role_watch"]), 1)
        with self.fake():
            wake.alert(ctx, ctx, KEY[:-6], {"label": LABEL, "reset": RESET},
                       {"role": "backend", "line": "r.ab12", "pane": "%7", "action": "x"})
        self.poll(ctx)
        self.assertEqual((len(self.alerts(self.d)), len(self.items)), (1, 1))

    def test_a_peer_role_alerts_in_its_journal_with_its_prefix(self):
        with tempfile.TemporaryDirectory() as pd:
            ctx, peer = Ctx(self.d), Ctx(pd, root="/x/tAIBE", slug="taibe")
            ctx.peers = {"taibe": peer}
            task(peer, ["backend"])
            self.lift(ctx, [PANES[0][:4] + ("/x/tAIBE/worktrees/fix/y",)])
            self.assertEqual((len(peer.state["role_watch"]), ctx.state.get("role_watch")), (1, None))
            self.poll(ctx)
            self.assertEqual((self.alerts(pd), self.alerts(self.d)), ([(KEY + "r.ab12", ["coord", "release"])], []))
        self.assertEqual(self.mapped, ["taibe"])
        self.assertEqual([(slug, iid) for slug, iid, _, _ in self.items],
                         [("taibe", "taibe-c-limit-stuck-2810-1440-ab12")])

    def test_the_real_map_roles_sees_a_transcript_of_the_role(self):
        self.map_patch.stop()
        with tempfile.TemporaryDirectory() as proj:
            ctx = Ctx(self.d)
            ctx.cfg = dict(ctx.cfg, team=dict(ctx.cfg["team"], project_dir=proj))
            path = os.path.join(proj, "s.jsonl")
            with open(path, "w", encoding="utf-8") as f:
                f.write('{"type":"user","message":{"content":"Сборка Т3, ключ реестра backend, роль 4."}}\n')
            for grew, want in ((True, 0), (False, 1)):
                with self.subTest(grew=grew):
                    t = (NOW + timedelta(seconds=30 if grew else -30)).timestamp()
                    os.utime(path, (t, t))
                    ctx.state["role_watch"] = []
                    role_watch.watch(ctx, "lift", "backend", NOW, f"{KEY}r.ab12:{grew}", "esc, enter", pre=KEY[:-6],
                                     label=LABEL, reset=RESET, line=f"r.ab12:{grew}", pane="%7")
                    self.poll(ctx)
                    self.assertEqual(len(self.alerts(self.d)), want)


class AnswerWatchTest(unittest.TestCase):

    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.ctx = QueueCtx(self.d)
        self.ctx.now = NOW
        env = {"TAIBE_LINEAGE_DIR": os.path.join(self.d, "lineage")}
        patch = mock.patch.dict(os.environ, env)
        patch.start()
        self.addCleanup(patch.stop)
        for p in (mock.patch.object(sources, "run", FakeCurl({"items": [_item(1, source="coord"), _item(2)],
                                                              "checks": [self.answer(1), self.answer(2)]})),
                  mock.patch.object(sources, "map_roles", side_effect=lambda c: self.seen)):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(sources._OQ_CACHE.clear)
        sources._OQ_CACHE.clear()
        self.seen = {"coord": ("c.jsonl", NOW.timestamp() - 600), "release": ("r.jsonl", NOW.timestamp())}

    @staticmethod
    def answer(i):
        return {"id": f"d-{i}", "version": 2, "data": {"choice": "yes", "done": True, "at": "2026-10-28T11:00:00Z"}}

    def answers(self):
        return [(r["key"], r["to"], r["text"]) for r in recs(self.d, "owner.answer")]

    def test_a_silent_coord_gets_a_copy_to_control_after_15_minutes(self):
        sources.poll_queue(self.ctx)
        self.assertEqual([(w["role"], w["key"]) for w in self.ctx.state["role_watch"]],
                         [("coord", "oq:answer:d-1:2026-10-28T11:00:00Z")], "an answer to release: no watch")
        self.ctx.now = LATE - timedelta(seconds=1)
        role_watch.poll(self.ctx)
        self.assertEqual(len(self.answers()), 2)
        self.ctx.now = LATE
        role_watch.poll(self.ctx)
        self.assertEqual(self.answers()[2], ("oq:answer:d-1:2026-10-28T11:00:00Z:copy", ["release"],
                                             "копия Контролю: coord молчит 15 мин после ответа — ответ владельца d-1: "
                                             "yes"))
        role_watch.poll(self.ctx)
        sources.poll_queue(self.ctx)
        self.assertEqual((len(self.answers()), self.ctx.state["role_watch"]), (3, []), "one copy, no new watch")

    def test_a_working_coord_gets_no_copy(self):
        sources.poll_queue(self.ctx)
        self.seen["coord"] = ("c.jsonl", NOW.timestamp() + 60)
        self.ctx.now = LATE
        role_watch.poll(self.ctx)
        self.assertEqual((len(self.answers()), self.ctx.state["role_watch"]), (2, []))

    def test_an_orphan_answer_is_watched_on_coord(self):  # release has no session: the answer goes to coord too
        del self.seen["release"]
        sources.poll_queue(self.ctx)
        self.assertEqual(sorted(w["key"] for w in self.ctx.state["role_watch"]),
                         ["oq:answer:d-1:2026-10-28T11:00:00Z", "oq:answer:d-2:2026-10-28T11:00:00Z"])
        self.ctx.now = LATE
        role_watch.poll(self.ctx)
        self.assertEqual([k for k, _, _ in self.answers() if k.endswith(":copy")],
                         ["oq:answer:d-1:2026-10-28T11:00:00Z:copy", "oq:answer:d-2:2026-10-28T11:00:00Z:copy"])


if __name__ == "__main__":
    unittest.main()
