"""SE-229: coord продукта не жив — Нерв зовёт сторожа команды `team_plan.py up 1` (его замок, память, хаб,
пауза, ретраи); успех `limit.respawn` пишется только после подтверждения, ошибка — в журнал. Проверка идёт
на сбросе и без лимита раз в CHECK_S. SE-228: из панелей одной роли остаётся свежая запись линии.

Run: python3 -I -m unittest discover -s eval/nerve -p 'test_respawn.py'
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается
import actions  # noqa: E402
import respawn  # noqa: E402
import sources  # noqa: E402
import wake  # noqa: E402
from journal import Journal, read_from  # noqa: E402
from test_nerve import CFG, MSK  # noqa: E402

RESET = "2026-10-28T14:40+03:00"
HIT = "2026-10-28T10:52+03:00"
LIM = {"kind": "session", "hit": HIT, "reset": RESET, "resume": RESET}
NOW = datetime(2026, 10, 28, 14, 41, tzinfo=MSK)


class Ctx:
    def __init__(self, d, root, slug="hr-helper"):
        self.cfg = dict(CFG, repo_root=root, slug=slug)
        self.tz = MSK
        self.now = NOW.astimezone(timezone.utc)
        self.projects_root = d
        self.journal = Journal(os.path.join(d, "j.jsonl"))
        self.deliver = True
        self.state = {}
        self.peers = None
        self.saved = 0

    def emit(self, key, kind, cls, to, text, src="", **extra):
        return self.journal.emit(key, kind, cls, to, text, src, **extra)

    emit_account = emit

    def save(self):
        self.saved += 1

    def write_mode(self, mode):
        self.mode = mode


def events(ctx, kind="limit.respawn"):
    return [r for r in read_from(ctx.journal.path, 0)[0] if r["kind"] == kind]


class RespawnTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        self.ctx = Ctx(self.root.name, self.root.name)
        self.st = {}

    def tick(self, live, now=NOW, paused=False, up=None):
        with mock.patch.object(respawn, "owner_paused", return_value=paused), \
                mock.patch.object(respawn, "coord_live", side_effect=live if isinstance(live, list) else None,
                                  return_value=None if isinstance(live, list) else live), \
                mock.patch.object(respawn, "request_up", side_effect=up) as req:
            got = respawn.tick(self.ctx, self.st, now)
        return got, req

    def test_dead_coord_starts_keeper_and_success_waits_for_live(self):
        got, req = self.tick(live=[False, True])
        self.assertTrue(got)
        req.assert_called_once_with(self.root.name)
        self.assertEqual(self.ctx.saved, 1, "state.json без лимита сохранён до зова сторожа")
        self.assertEqual(len(events(self.ctx)), 1)
        self.assertIn("зову сторожа", events(self.ctx)[0]["text"])
        self.assertIsNotNone(self.st["respawn"].get("pending"))
        got2, _ = self.tick(live=[True], now=NOW + timedelta(seconds=30))
        self.assertTrue(got2)
        texts = [r["text"] for r in events(self.ctx)]
        self.assertEqual(len(texts), 2)
        self.assertIn("coord поднят", texts[-1])
        self.assertNotIn("pending", self.st["respawn"])
        self.assertEqual(self.st["respawn"].get("last"), respawn._iso(NOW + timedelta(seconds=30)))

    def test_unstarted_coord_gets_a_failure_event(self):
        self.tick(live=False)
        got, _ = self.tick(live=False, now=NOW + timedelta(seconds=respawn.CONFIRM_S + 1))
        self.assertFalse(got)
        self.assertEqual(len(events(self.ctx)), 2)
        self.assertIn("не поднялся", events(self.ctx)[-1]["text"])
        self.assertNotIn("pending", self.st["respawn"])

    def test_live_coord_is_left_alone(self):
        got, req = self.tick(live=True)
        self.assertFalse(got)
        req.assert_not_called()
        self.assertEqual(events(self.ctx), [])

    def test_owner_pause_holds_the_check_silently(self):
        got, req = self.tick(live=False, paused=True)
        self.assertFalse(got)
        req.assert_not_called()
        self.assertEqual(events(self.ctx), [])

    def test_active_limit_holds_the_check(self):
        self.st = {"limit": dict(LIM)}
        got, req = self.tick(live=False)
        self.assertFalse(got)
        req.assert_not_called()

    def test_periodic_check_runs_every_check_s_without_limit(self):
        self.tick(live=False, now=NOW)
        self.assertEqual(len(events(self.ctx)), 1)
        self.st["respawn"].pop("pending", None)
        self.tick(live=False, now=NOW + timedelta(seconds=10))
        self.assertEqual(len(events(self.ctx)), 1, "до CHECK_S повторной проверки нет")
        self.tick(live=False, now=NOW + timedelta(seconds=respawn.CHECK_S + 1))
        self.assertEqual(len(events(self.ctx)), 2, "по плану coord проверяется снова")

    def test_a_spawn_exception_is_journaled_not_raised(self):
        got, req = self.tick(live=False, up=OSError("team_plan.py не запустился"))
        self.assertFalse(got)
        self.assertEqual(len(events(self.ctx, "nerve.error")), 1)
        self.assertNotIn("pending", self.st["respawn"])

    def test_missing_product_root_is_skipped(self):
        self.ctx.cfg["repo_root"] = os.path.join(self.root.name, "нет-такой-папки")
        got, req = self.tick(live=False)
        self.assertFalse(got)
        req.assert_not_called()

    def test_a_broken_liveness_check_does_not_spawn_and_tells_release(self):
        with mock.patch.object(respawn, "owner_paused", return_value=False), \
                mock.patch.object(respawn, "coord_live", side_effect=OSError("ps недоступен")), \
                mock.patch.object(respawn, "request_up") as req:
            got = respawn.tick(self.ctx, self.st, NOW)
        self.assertFalse(got)
        req.assert_not_called()
        self.assertEqual(len(events(self.ctx, "nerve.error")), 1)

    def test_dead_products_get_attempts_in_turn(self):
        a = Ctx(self.root.name, os.path.join(self.root.name, "a"), slug="alpha")
        b = Ctx(self.root.name, os.path.join(self.root.name, "b"), slug="beta")
        for c in (a, b):
            os.makedirs(c.cfg["repo_root"], exist_ok=True)
        with mock.patch.object(wake, "all_ctxs", return_value=[a, b]), \
                mock.patch.object(respawn, "owner_paused", return_value=False), \
                mock.patch.object(respawn, "coord_live", return_value=False), \
                mock.patch.object(respawn, "request_up", side_effect=OSError("запуск падает")) as req:
            got1 = respawn.tick(self.ctx, self.st, NOW)
            got2 = respawn.tick(self.ctx, self.st, NOW + timedelta(seconds=respawn.CHECK_S + 1))
            got3 = respawn.tick(self.ctx, self.st, NOW + timedelta(seconds=2 * (respawn.CHECK_S + 1)))
        self.assertFalse(got1)
        self.assertFalse(got2)
        self.assertFalse(got3)
        self.assertEqual([c.args[0] for c in req.call_args_list],
                         [a.cfg["repo_root"], b.cfg["repo_root"], a.cfg["repo_root"]],
                         "неудача первого продукта не отнимает попытку у второго")

    def test_one_spawn_per_tick_and_pending_failure_moves_to_next_product(self):
        a = Ctx(self.root.name, os.path.join(self.root.name, "a"), slug="alpha")
        b = Ctx(self.root.name, os.path.join(self.root.name, "b"), slug="beta")
        for c in (a, b):
            os.makedirs(c.cfg["repo_root"], exist_ok=True)
        with mock.patch.object(wake, "all_ctxs", return_value=[a, b]), \
                mock.patch.object(respawn, "owner_paused", return_value=False), \
                mock.patch.object(respawn, "coord_live", return_value=False), \
                mock.patch.object(respawn, "request_up") as req:
            self.assertTrue(respawn.tick(self.ctx, self.st, NOW))
            req.assert_called_once_with(a.cfg["repo_root"])
            got = respawn.tick(self.ctx, self.st, NOW + timedelta(seconds=respawn.CONFIRM_S + 1))
            self.assertFalse(got)
            req.assert_called_once()
            self.assertNotIn("pending", self.st["respawn"])
            later = NOW + timedelta(seconds=respawn.CONFIRM_S + respawn.CHECK_S + 2)
            self.assertTrue(respawn.tick(self.ctx, self.st, later))
            self.assertEqual([c.args[0] for c in req.call_args_list],
                             [a.cfg["repo_root"], b.cfg["repo_root"]],
                             "после несостоявшегося подъёма первого продукта попытку получает второй")

    def test_reset_forces_the_check_in_the_same_pass(self):
        self.st = {"respawn": {"last": respawn._iso(NOW)}}
        respawn.on_reset(self.ctx, self.st, LIM)
        self.assertEqual(self.st["respawn"]["last"], "")
        got, req = self.tick(live=False, now=NOW + timedelta(seconds=1))
        self.assertTrue(got)
        req.assert_called_once()

    def test_poll_budget_calls_reset_and_tick(self):
        with mock.patch.object(sources, "active_roles", return_value=["coord"]), \
                mock.patch.object(wake, "start"), mock.patch.object(wake, "step"), \
                mock.patch.object(respawn, "on_reset") as on_reset, mock.patch.object(respawn, "tick") as tick:
            ctx = Ctx(self.root.name, self.root.name)
            ctx.state = {"budget": {"meter": {}, "waves": [], "limit": dict(LIM), "checked": "", "warned": "",
                                    "calibrated": "x"}}
            actions.poll_budget(ctx)
        on_reset.assert_called_once()
        self.assertEqual(on_reset.call_args.args[2]["reset"], RESET)
        tick.assert_called_once()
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
        with mock.patch.object(wake, "line_ats", return_value=at):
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
        with mock.patch.object(wake, "line_ats", return_value={"r.a": "1", "r.b": "1"}):
            got = wake.one_per_role([a, b], panes)
        self.assertEqual(sorted(p[0] for p in got), ["r.a", "r.b"])

    def test_line_ats_takes_the_newest_record_for_a_repeated_line(self):
        with tempfile.TemporaryDirectory() as d:
            for name, at in (("z.json", "2026-10-28T10:00:00"), ("a.json", "2026-10-28T12:00:00")):
                with open(os.path.join(d, name), "w", encoding="utf-8") as fh:
                    json.dump({"line": "r.same", "at": at}, fh)
            with mock.patch.dict(os.environ, {"TAIBE_LINEAGE_DIR": d}):
                out = wake.line_ats()
        self.assertEqual(out.get("r.same"), "2026-10-28T12:00:00")


if __name__ == "__main__":
    unittest.main()
