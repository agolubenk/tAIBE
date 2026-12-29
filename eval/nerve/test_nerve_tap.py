# -*- coding: utf-8 -*-
"""Тесты tap, emit и лимитов Нерва на синтетике."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается

import io
import json
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

from test_nerve import CFG, MSK, FakeCtx, clean_env, wj

import actions  # noqa: E402
import budget  # noqa: E402
import nerve  # noqa: E402
from journal import DIGEST, NERVOUS, Journal, read_from  # noqa: E402


class LimitActionTest(unittest.TestCase):
    def test_limit_sets_pause_and_wave_once(self):
        with tempfile.TemporaryDirectory() as d:
            ctx = FakeCtx(d)
            st = {"waves": [], "limit": None}
            m = budget.Meter({})
            text = "You've hit your session limit · resets 2:40pm (Europe/Minsk)"
            ts = datetime(2026, 10, 28, 10, 52, tzinfo=MSK)
            actions._on_limit(ctx, st, m, ts, text)
            actions._on_limit(ctx, st, m, ts + timedelta(seconds=30), text)
            self.assertEqual(len(st["waves"]), 1)
            self.assertEqual(st["limit"]["resume"], "2026-10-28T14:40+03:00")
            recs, _ = read_from(os.path.join(d, "j.jsonl"), 0)
            self.assertEqual([r["kind"] for r in recs], ["limit.hit"])


class TapTest(unittest.TestCase):
    def run_tap(self, d, role):
        env = clean_env(NERVE_STATE_DIR=d)
        return subprocess.run([sys.executable, "-I", os.path.join(HERE, "nerve.py"), "tap", role, "--once"],
                              capture_output=True, text=True, env=env, timeout=30).stdout

    def test_tap_holds_nervous_in_pause_and_releases_after(self):
        with tempfile.TemporaryDirectory() as d:
            jp = os.path.join(d, "journal.jsonl")
            open(jp, "w").close()
            hb = {"heartbeat": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            wj(os.path.join(d, "state.json"), hb)
            wj(os.path.join(d, "mode.json"), {"phase": "day", "pause": True})
            self.assertEqual(self.run_tap(d, "backend"), "")  # курсор с конца журнала
            j = Journal(jp)
            j.emit("a", "owner.answer", NERVOUS, ["backend"], "ответ владельца d-1: да")
            j.emit("b", "limit.resume", NERVOUS, ["backend"], "лимит снят")
            j.emit("c", "pr.changes", DIGEST, ["backend"], "#1: changes")
            j.emit("d", "owner.answer", NERVOUS, ["frontend"], "чужое")
            out = self.run_tap(d, "backend")
            self.assertIn("limit.resume", out)
            self.assertNotIn("d-1", out)
            wj(os.path.join(d, "mode.json"), {"phase": "day", "pause": False})
            out = self.run_tap(d, "backend")
            self.assertIn("d-1", out)
            self.assertIn("придержано", out)
            self.assertNotIn("чужое", out)
            self.assertNotIn("#1: changes", out, "дайджест ждёт своего интервала")

    def test_tap_warns_when_heartbeat_is_stale(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "journal.jsonl"), "w").close()
            wj(os.path.join(d, "state.json"), {"heartbeat": "2026-10-01T00:00:00+00:00"})
            self.assertIn("НЕРВ МОЛЧИТ", self.run_tap(d, "coord"))
            self.assertEqual(self.run_tap(d, "coord"), "", "одна строка на эпизод")
            self.assertEqual(self.run_tap(d, "backend"), "", "пульс смотрят только coord и release")

    def heartbeat_ago(self, d, minutes, phase):
        hb = (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat(timespec="seconds")
        wj(os.path.join(d, "state.json"), {"heartbeat": hb})
        wj(os.path.join(d, "mode.json"), {"phase": phase})

    def test_tap_night_cycle_is_not_silence(self):
        # Ночью демон спит 60 с × 5 = 300 с — ровно прежний порог 5 мин: затянувшийся проход давал ложную тревогу.
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "journal.jsonl"), "w").close()
            self.heartbeat_ago(d, 7, "night")
            self.assertEqual(self.run_tap(d, "coord"), "", "ночью 7 мин — меньше двух циклов, пульс жив")
            self.heartbeat_ago(d, 7, "day")
            self.assertIn("НЕРВ МОЛЧИТ", self.run_tap(d, "release"), "днём порог прежний, 5 мин")

    def test_tap_night_warns_after_two_cycles(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "journal.jsonl"), "w").close()
            self.heartbeat_ago(d, 11, "night")
            self.assertIn("НЕРВ МОЛЧИТ", self.run_tap(d, "coord"))

    def test_stale_threshold_values(self):
        self.assertEqual(nerve.heartbeat_stale_after(CFG, {"phase": "day"}), timedelta(minutes=5))
        self.assertEqual(nerve.heartbeat_stale_after(CFG, {"phase": "evening"}), timedelta(minutes=5))
        self.assertEqual(nerve.heartbeat_stale_after(CFG, {"phase": "night"}), timedelta(minutes=10))
        self.assertEqual(nerve.cycle_seconds(CFG, {"phase": "night"}, 30), 150, "--interval демона учитывается")

    def test_stale_threshold_follows_the_pause_the_daemon_slept_on(self):
        night = {"phase": "night"}
        # Ручной «run --interval 120» ночью: пауза 600 с, порог от конфига (10 мин) снова дал бы ложную тревогу.
        self.assertEqual(nerve.heartbeat_stale_after(CFG, night, {"seconds": 600}), timedelta(minutes=20))
        self.assertEqual(nerve.heartbeat_stale_after(CFG, {"phase": "day"}, {"seconds": 30}), timedelta(minutes=5),
                         "короткий цикл не опускает порог ниже heartbeat_stale_min")
        for bad in (None, {}, {"seconds": 0}, {"seconds": -5}, {"seconds": "600"}, {"seconds": True}, [1], "x", 5,
                    {"seconds": float("inf")}, {"seconds": float("nan")}, {"seconds": 1e12}):
            self.assertEqual(nerve.heartbeat_stale_after(CFG, night, bad), timedelta(minutes=10),
                             f"нет или битый cycle.json → конфиг: {bad!r}")

    def test_run_writes_the_pause_before_sleeping(self):
        from argparse import Namespace
        from unittest import mock

        class Slept(Exception):
            pass

        with tempfile.TemporaryDirectory() as d:
            wj(os.path.join(d, "mode.json"), {"phase": "night"})
            open(os.path.join(d, "journal.jsonl"), "w").close()
            # run_products ведёт учёт прохода (SE-70: длительности, пульс) — с подменённым Ctx он не нужен
            with mock.patch.object(nerve, "STATE_DIR", d), mock.patch.object(nerve, "one_pass"), \
                    mock.patch.object(nerve, "run_products"), \
                    mock.patch.object(nerve, "Ctx"), mock.patch.object(nerve, "wakes_on", return_value=False), \
                    mock.patch.object(nerve.time, "sleep", side_effect=Slept) as sleep:
                with self.assertRaises(Slept):
                    nerve.cmd_run(CFG, Namespace(interval=120))
            sleep.assert_called_once_with(600)
            with open(os.path.join(d, "cycle.json"), encoding="utf-8") as f:
                cycle = json.load(f)
            self.assertEqual(cycle["seconds"], 600, "ручной --interval 120 ночью = 600 с")
            self.assertLessEqual(abs(nerve.awake_seconds() - cycle["awake"]), 5, "перед сном — часы бодрствования")

    def test_tap_reads_cycle_file(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "journal.jsonl"), "w").close()
            self.heartbeat_ago(d, 15, "night")
            wj(os.path.join(d, "cycle.json"), {"seconds": 600, "at": "2026-11-04T20:00:00+00:00"})
            self.assertEqual(self.run_tap(d, "coord"), "", "ночью при паузе 600 с 15 мин — меньше двух циклов")
            self.heartbeat_ago(d, 21, "night")
            self.assertIn("НЕРВ МОЛЧИТ", self.run_tap(d, "release"))

    def test_sleeping_mac_is_not_silence_and_unknown_awake_falls_back_to_the_wall(self):
        # Ночь 05.11: пульс 02:48:29, тревоги в 03:40–04:17 (DarkWake); к 04:17 Mac бодрствовал 272 с из 88 мин.
        hb = datetime(2026, 11, 4, 23, 48, 29, tzinfo=timezone.utc)
        c = {"seconds": 300, "at": hb.isoformat(), "awake": 1000.0}
        silent = lambda cycle, wall_min, awake, phase="night", h=hb.isoformat(): nerve.heartbeat_silent(  # noqa: E731
            CFG, {"phase": phase}, cycle, h, hb + timedelta(minutes=wall_min), awake)
        self.assertFalse(silent(c, 88.5, 1272.0), "ночь 05.11: 272 с бодрствования < 600 с")
        self.assertTrue(silent(c, 88.5, 1601.0), "бодрствовал больше двух пауз — демон правда пропустил цикл")
        self.assertTrue(silent(dict(c, seconds=60), 6, 1360.0, "day"), "днём без сна — как раньше")
        self.assertFalse(silent(c, 9, 9e9), "свежий по стенным часам пульс жив при любом счёте")
        for h in (None, "x", "2026-11-04T23:48:29", 5):
            self.assertTrue(silent(c, 88.5, 1272.0, h=h), f"пульса нет или он битый — тишина: {h!r}")
        for why, cycle, awake in (("нет cycle.json", None, 1272.0), ("демон до правки", {"seconds": 300}, 1272.0),
                                  ("прошлый проход", dict(c, at="2026-11-04T23:43:29+00:00"), 1272.0),
                                  ("перезагрузка: счёт назад", c, 400.0), ("awake строкой", dict(c, awake="1"), 1272.0),
                                  ("awake логическое", dict(c, awake=True), 1272.0),
                                  ("битое at", dict(c, at="x"), 1272.0), ("cycle не объект", [1], 1272.0),
                                  ("at без пояса", dict(c, at="2026-11-05T02:48:30"), 1272.0)):
            self.assertTrue(silent(cycle, 88, awake), f"нет надёжного счёта → стенные часы: {why}")

    def test_tap_compares_the_daemons_awake_count_with_its_own(self):
        # tap — другой процесс: счёт бодрствования должен быть общим для системы, а не своим у процесса.
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "journal.jsonl"), "w").close()
            self.heartbeat_ago(d, 30, "night")
            hb = nerve.load_json(os.path.join(d, "state.json"), {})["heartbeat"]
            wj(os.path.join(d, "cycle.json"), {"seconds": 300, "at": hb, "awake": nerve.awake_seconds() - 100})
            self.assertEqual(self.run_tap(d, "coord"), "", "30 мин по стене, 100 с бодрствования — Mac спал")
            wj(os.path.join(d, "cycle.json"), {"seconds": 300, "at": hb, "awake": nerve.awake_seconds() - 700})
            self.assertIn("НЕРВ МОЛЧИТ", self.run_tap(d, "release"))
            [wj(os.path.join(d, n), v) for n, v in (("cycle.json", [1]), ("state.json", []), ("mode.json", "x"))]
            self.assertIn("НЕРВ МОЛЧИТ", self.run_tap(d, "coord"), "битые файлы состояния не валят tap")


class EmitTest(unittest.TestCase):
    def nerve(self, d, *args):
        env = clean_env(NERVE_STATE_DIR=d)
        return subprocess.run([sys.executable, "-I", os.path.join(HERE, "nerve.py"), *args],
                              capture_output=True, text=True, env=env, timeout=30)

    def records(self, d):
        return read_from(os.path.join(d, "journal.jsonl"), 0)[0]

    def test_emit_resolves_role_numbers_and_lists(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "journal.jsonl"), "w").close()
            wj(os.path.join(d, "state.json"), {"heartbeat": datetime.now(timezone.utc).isoformat()})
            self.assertEqual(self.nerve(d, "tap", "6", "--once").stdout, "")  # курсор boards — с конца журнала
            self.assertEqual(self.nerve(d, "emit", "6", "роль 6: одна").returncode, 0)
            self.assertEqual(self.nerve(d, "emit", "backend, release,4", "двум").returncode, 0)
            self.assertEqual(self.nerve(d, "emit", "plan,frontend,backend,release,boards", "пятерым").returncode, 0)
            to = [sorted(r["to"]) for r in self.records(d)]
            self.assertEqual(to, [["boards"], ["backend", "release"], ["backend", "boards", "frontend", "plan", "release"]])
            out = self.nerve(d, "tap", "boards", "--once").stdout
            self.assertIn("роль 6: одна", out, "tap 6 и tap boards — один курсор")
            self.assertIn("пятерым", out)
            self.assertNotIn("двум", out)

    def test_second_session_has_its_own_cursor(self):
        """backend-2 (роль 7): emit «backend» до неё не доходит (нет двойной работы), «all» — доходит обеим."""
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "journal.jsonl"), "w").close()
            wj(os.path.join(d, "state.json"), {"heartbeat": datetime.now(timezone.utc).isoformat()})
            for role in ("backend", "backend-2"):
                self.assertEqual(self.nerve(d, "tap", role, "--once").stdout, "")  # курсоры — с конца журнала
            self.assertEqual(self.nerve(d, "emit", "backend", "только первой").returncode, 0)
            self.assertEqual(self.nerve(d, "emit", "7", "только второй").returncode, 0)
            self.assertEqual(self.nerve(d, "emit", "frontend-2,backend-2", "вторым").returncode, 0)
            self.assertEqual(self.nerve(d, "emit", "all", "всем").returncode, 0)
            self.assertEqual([sorted(r["to"]) for r in self.records(d)][1:3], [["backend-2"], ["backend-2", "frontend-2"]])
            first = self.nerve(d, "tap", "backend", "--once").stdout
            second = self.nerve(d, "tap", "backend-2", "--once").stdout
            self.assertIn("только первой", first)
            self.assertNotIn("только второй", first)
            self.assertNotIn("только первой", second)
            self.assertIn("только второй", second)
            self.assertIn("вторым", second)
            self.assertIn("всем", first)
            self.assertIn("всем", second)

    def test_emit_refuses_unknown_role(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "journal.jsonl"), "w").close()
            for target in ("tboards", "10", "backend-4", "backend,review", ","):
                p = self.nerve(d, "emit", target, "никому")
                self.assertEqual(p.returncode, 2, target)
                self.assertIn("ничего не записано", p.stderr, target)
            self.assertEqual(self.records(d), [])

    def test_tap_takes_one_role_and_keeps_helper_taps(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "journal.jsonl"), "w").close()
            self.assertEqual(self.nerve(d, "tap", "backend,release", "--once").returncode, 2)
            self.assertEqual(self.nerve(d, "tap", "selftest", "--once").returncode, 0, "split/6-verify.sh")
            self.assertTrue(os.path.exists(os.path.join(d, "tap-selftest.json")))
            for n in ("0", "10", "99"):
                self.assertEqual(self.nerve(d, "tap", n, "--once").returncode, 2, f"emit не запишет «{n}»")
                self.assertFalse(os.path.exists(os.path.join(d, f"tap-{n}.json")), n)


if __name__ == "__main__":
    unittest.main()
