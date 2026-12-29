# -*- coding: utf-8 -*-
"""Окно 5 ч и квота по метке тарифа (SE-225): окно без отказа, смена тарифа и входа посреди окна, неизвестный тариф."""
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

import account  # noqa: E402
import actions  # noqa: E402
import budget  # noqa: E402
from test_nerve import CFG, MSK, FakeCtx  # noqa: E402

UUID_A, UUID_B = "11111111-aaaa-4aaa-8aaa-000000000001", "22222222-bbbb-4bbb-8bbb-000000000002"


def at(h, m=0, day=23):
    return datetime(2026, 12, day, h, m, tzinfo=MSK)


def meter(*spends):
    m = budget.Meter({})
    for t, usd in spends:
        m.st["buckets"][t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M")] = usd
    return m


def login(d, uuid=UUID_A, **tier):
    p = os.path.join(d, "claude.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump({"oauthAccount": dict({"accountUuid": uuid}, **tier)}, f)
    return p


TEAM = {"organizationType": "claude_team", "organizationRateLimitTier": "default_x"}
PRO = {"organizationType": "claude_pro", "organizationRateLimitTier": "default_claude_ai"}


class WindowsTest(unittest.TestCase):
    def test_window_without_a_hit_ends_and_does_not_slide(self):
        """23.12: окно 15:20–20:20 прошло без отказа ($142.6, почти всё в начале); в 20:22 доля была 1.20."""
        m = meter((at(15, 21), 112.0), (at(19), 30.6), (at(20, 20), 4.8))
        ws, _, passed = budget.windows(m, at(20, 22), at(15, 20))
        self.assertEqual(ws, at(20, 20))
        self.assertAlmostEqual(m.total(ws, at(20, 22)), 4.8)
        self.assertEqual([(s, round(u, 1), ok) for s, u, ok in passed], [(at(15, 20), 142.6, True)])

    def test_after_idle_the_first_request_opens_the_window(self):
        m = meter((at(1), 5.0), (at(9, 17), 3.0))
        ws, _, passed = budget.windows(m, at(10), at(0, 20))
        self.assertEqual((ws, len(passed)), (at(9, 10), 1))

    def test_after_idle_the_start_is_a_guess(self):
        m = meter((at(0, 25), 5.0), (at(5, 25), 5.0), (at(12), 5.0), (at(17, 5), 5.0))
        self.assertEqual([ok for _, _, ok in budget.windows(m, at(23), at(0, 20))[2]], [True, True, False, False])

    def test_no_request_after_the_end_means_an_empty_window(self):
        ws, _, passed = budget.windows(meter((at(1), 5.0)), at(10), at(0, 20))
        self.assertEqual((ws, len(passed)), (at(10), 1))

    def test_unknown_phase_starts_at_the_first_request_and_is_a_guess(self):
        m = meter((at(9), 3.0))
        for mark in (None, at(9) - timedelta(days=9)):
            self.assertEqual(budget.windows(m, at(10), mark), (at(9), False, []))


class KnownTest(unittest.TestCase):
    A = {"id": "a", "mult": None, "tier": "team/x", "since": 0, "tier_since": 0}

    def test_only_waves_of_the_same_tier_label(self):
        ws = [{"usd": 42, "acct": "a", "tier": "pro/x"}, {"usd": 41, "acct": "a"},
              {"usd": 130, "acct": "b", "tier": "team/x"}]
        self.assertEqual(account.known(ws, 6, self.A), (None, "unknown"))
        self.assertEqual(account.known(ws + [{"usd": 120, "acct": "a", "tier": "team/x"}], 6, self.A),
                         (120, "account"))

    def test_window_without_a_hit_is_a_lower_bound(self):
        own = [{"usd": 119, "acct": "a", "tier": "team/x"}]
        self.assertEqual(account.known(own, 6, self.A, 142.6), (142.6, "bound"))
        self.assertEqual(account.known(own, 6, self.A, 30), (119, "account"))
        self.assertEqual(account.known([], 6, self.A, 30), (30, "bound"))

    def test_no_tier_fields_or_no_login_is_unknown(self):
        ws = [{"usd": 120, "acct": "a", "tier": None}]
        self.assertEqual(account.known(ws, 6, dict(self.A, tier=None)), (None, "unknown"))
        self.assertEqual(account.known(ws, 6, None), (None, "unknown"))


class LoginTest(unittest.TestCase):
    def test_pro_is_read_from_the_organization_type(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(account.current(login(d, **PRO))["mult"], 1)
            self.assertIsNone(account.current(login(d, **TEAM))["mult"], "множитель командного тарифа не угадываем")
            self.assertIsNone(account.current(login(d))["tier"])

    def test_tier_change_moves_tier_since_only(self):
        with tempfile.TemporaryDirectory() as d:
            st = {}
            account.observe(st, 100.0, login(d, **PRO))
            a = account.observe(st, 200.0, login(d, **TEAM))
            self.assertEqual((a["since"], a["tier_since"], a["switched"]), (100.0, 200.0, False))
            self.assertEqual(account.observe(st, 300.0, login(d, **TEAM))["tier_since"], 200.0)
            b = account.observe(st, 400.0, login(d, UUID_B, **TEAM))
            self.assertEqual((b["since"], b["tier_since"], b["switched"]), (400.0, 400.0, True))

    def test_state_before_se225_starts_the_label_now(self):
        with tempfile.TemporaryDirectory() as d:
            p = login(d, **TEAM)
            st = {"acct_seen": {"id": account.current(p)["id"], "mult": None, "since": 100.0}}
            a = account.observe(st, 900.0, p)
            self.assertEqual((a["since"], a["tier_since"], a["switched"]), (100.0, 900.0, False))

    def test_reset_of_the_previous_login_is_not_an_anchor(self):
        w = [{"hit": at(10).isoformat(), "reset": at(12).isoformat(), "usd": 40}]
        now, sw = at(13).timestamp(), at(10, 30).timestamp()
        self.assertEqual(account.anchor(w, {"since": 0}, now), (at(12).timestamp(), True))
        self.assertEqual(account.anchor(w, {"since": sw, "switched": True}, now), (sw, False))
        self.assertEqual(account.anchor([], None, now), (None, False))


class PassTest(unittest.TestCase):
    """window_quota и poll_budget целиком."""

    def quota(self, tier_since, waves=(), now=at(20, 22), tier=TEAM):
        with tempfile.TemporaryDirectory() as d:
            p = login(d, **tier)
            cur = account.current(p)
            st = {"waves": [{"hit": at(11, 3).isoformat(), "reset": at(15, 20).isoformat(), "usd": 121.0,
                             "acct": cur["id"], "mult": None}, *waves],
                  "acct_seen": dict(cur, since=0.0, tier_since=tier_since.timestamp(), switched=False)}
            with mock.patch.dict(os.environ, {account.ENV: p}):
                m = meter((at(15, 21), 112.0), (at(19), 30.6), (at(20, 20), 4.8))
                return actions.window_quota(st, CFG, m, now) + (st["quota_src"],)

    def test_passed_window_of_this_tier_gives_the_quota(self):
        ws, est, gate, src = self.quota(at(0))
        self.assertEqual((ws, round(est, 1), round(gate, 1), src), (at(20, 20), 142.6, 142.6, "bound"))

    def test_tier_change_in_the_middle_leaves_the_quota_unknown(self):
        ws, est, gate, src = self.quota(at(18))
        self.assertEqual((ws, est, gate), (at(20, 20), 121.0, None))
        self.assertEqual(src, "account", "оценка — по старым волнам, для предела задач она не годится")

    def test_guessed_window_over_two_real_ones_does_not_raise_the_quota(self):
        """Линза backend на #678: квота 100, окно 08:00 открыто не с этого Mac, угаданное 10:30–15:30 — $180."""
        with tempfile.TemporaryDirectory() as d:
            p = login(d, **TEAM)
            cur = account.current(p)
            m = meter((at(10, 30), 90.0), (at(14), 90.0), (at(15, 40), 60.0))
            for usd, want in ((100, (100, "account")), (0, (90, "bound"))):
                st = {"waves": [{"hit": at(0).isoformat(), "reset": at(0, 20).isoformat(), "usd": usd,
                                 "acct": cur["id"], "tier": cur["tier"]}],
                      "acct_seen": dict(cur, since=0.0, tier_since=0.0, switched=False)}
                with mock.patch.dict(os.environ, {account.ENV: p}):
                    gate = actions.window_quota(st, CFG, m, at(16))[2]
                self.assertEqual((gate, st["quota_src"]), want)

    def test_no_hit_for_ten_days_keeps_the_window_and_the_quota(self):
        """Линза plan на #678 (N1): отказа нет дольше, чем хранятся корзины, — окно не скользит, предел не 1 навсегда."""
        with tempfile.TemporaryDirectory() as d:
            p = login(d, **TEAM)
            t0 = at(0, 20, day=10)
            st = {"waves": [{"hit": at(0, day=10).isoformat(), "reset": t0.isoformat(), "usd": 0}],
                  "acct_seen": dict(account.current(p), since=0.0, tier_since=0.0, switched=False)}
            m = meter()
            with mock.patch.dict(os.environ, {account.ENV: p}):
                for i in range(10 * 24):
                    t = t0 + timedelta(hours=i, minutes=1)
                    m.st["buckets"][t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M")] = 20.0
                    m.update(d, t)  # выбрасывает корзины старше keep_days
                    ws, _, gate = actions.window_quota(st, CFG, m, t)
            self.assertEqual((ws, gate, st["window"]["exact"]), (t0 + timedelta(hours=235), 100.0, True))

    def test_nine_days_without_a_hit_keeps_the_window_phase_and_the_quota(self):
        """SE-243: mark старше корзин (8 дней) — окна продолжают его сетку, не скользят и предел не 1."""
        with tempfile.TemporaryDirectory() as d:
            p = login(d, **TEAM)
            cur = account.current(p)
            t0 = at(0, 20, day=1)
            st = {"waves": [{"hit": (t0 - timedelta(hours=3)).isoformat(), "reset": t0.isoformat(), "usd": 0,
                             "acct": cur["id"], "tier": cur["tier"]}],
                  "acct_seen": dict(cur, since=0.0, tier_since=0.0, switched=False)}
            m, now = meter(), t0 + timedelta(days=9)
            for i in range(9 * 24 * 6):
                t = t0 + timedelta(minutes=10 * i)
                m.st["buckets"][t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M")] = 20.0 / 6
            floor = (now - m.keep).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M")
            for k in [k for k in m.st["buckets"] if k < floor]:
                del m.st["buckets"][k]
            with mock.patch.dict(os.environ, {account.ENV: p}):
                ws, est, gate = actions.window_quota(st, CFG, m, now)
            want = t0 + timedelta(hours=5 * ((now - t0) // timedelta(hours=5)))
            self.assertEqual((ws, round(est, 1), round(gate, 1), st["quota_src"], st["window"]["exact"]),
                             (want, 100.0, 100.0, "bound", True))

    def test_new_hit_drops_the_old_bound(self):
        with tempfile.TemporaryDirectory() as d:
            p = login(d, **TEAM)
            cur = account.current(p)
            st = {"waves": [{"hit": at(9).isoformat(), "reset": at(10).isoformat(), "usd": 80, "acct": cur["id"],
                             "tier": cur["tier"]}],
                  "window": {"start": at(5).timestamp(), "exact": True, "bound": 200, "key": [cur["id"], cur["tier"]]},
                  "acct_seen": dict(cur, since=0.0, tier_since=0.0, switched=False)}
            with mock.patch.dict(os.environ, {account.ENV: p}):
                self.assertEqual(actions.window_quota(st, CFG, meter((at(10, 5), 8.0)), at(11))[2], 80)

    def limit(self, tier_since):
        with tempfile.TemporaryDirectory() as d:
            ctx = FakeCtx(d)
            p = login(d, **TEAM)
            ts = datetime(2026, 10, 28, 10, 52, tzinfo=MSK)  # окно 09:40–14:40
            st = {"waves": [], "limit": None,
                  "acct_seen": dict(account.current(p), since=0.0, tier_since=tier_since.timestamp(), switched=False)}
            with mock.patch.dict(os.environ, {account.ENV: p}):
                actions._on_limit(ctx, st, budget.Meter({}), ts,
                                  "You've hit your session limit · resets 2:40pm (Europe/Minsk)")
            return st["waves"][0]

    def test_wave_gets_the_label_only_for_a_whole_window(self):
        self.assertEqual(self.limit(datetime(2026, 10, 28, 9, 45, tzinfo=MSK))["tier"], "claude_team/default_x//")
        self.assertNotIn("tier", self.limit(datetime(2026, 10, 28, 10, 30, tzinfo=MSK)))

    def poll(self, tier):
        with tempfile.TemporaryDirectory() as d:
            ctx = FakeCtx(d)
            modes = []
            ctx.write_mode = modes.append
            now_l = ctx.now.astimezone(MSK)
            m = meter((now_l - timedelta(hours=1), 5.0))
            ctx.state["budget"] = {"meter": m.st, "waves": [], "calibrated": "x", "limit": None, "checked": "",
                                   "warned": now_l.isoformat()}
            with mock.patch.dict(os.environ, {account.ENV: login(d, **tier)}), \
                    mock.patch.object(actions.wake, "step"), mock.patch.object(actions.wake, "due"), \
                    mock.patch.object(actions, "product_shares", return_value={}):
                actions.poll_budget(ctx)
            return modes[0]

    def test_week_counter_survives_the_5h_window_reset(self):
        """SE-224: сброс окна 5 ч не обнуляет счётчик недели — неделя идёт от наблюдённого недельного сброса."""
        with tempfile.TemporaryDirectory() as d:
            ctx = FakeCtx(d)
            ctx.tz = MSK
            ctx.now = at(20, day=24).astimezone(timezone.utc)
            modes = []
            ctx.write_mode = modes.append
            m = meter((at(10, day=23), 30.0), (at(12, day=24), 20.0), (at(19, 30, day=24), 2.0))
            ctx.state["budget"] = {"meter": m.st, "waves": [], "calibrated": "x", "checked": "",
                                   "warned": at(20, day=24).isoformat(),
                                   "week_reset_at": at(8, day=30).isoformat(),
                                   "limit": {"kind": "session", "hit": at(14, day=24).isoformat(),
                                             "reset": at(19, day=24).isoformat(),
                                             "resume": at(19, day=24).isoformat()}}
            with mock.patch.dict(os.environ, {account.ENV: login(d, **TEAM)}), \
                    mock.patch.object(actions.wake, "step"), mock.patch.object(actions.wake, "due"), \
                    mock.patch.object(actions.wake, "resume_roles", return_value=["coord"]), \
                    mock.patch.object(actions, "product_shares", return_value={}):
                actions.poll_budget(ctx)
            self.assertIsNone(ctx.state["budget"]["limit"], "сброс окна 5 ч прошёл")
            self.assertEqual(modes[0]["week_usd"], 52.0, "недельная сумма с 23.12 08:00 цела после сброса окна 5 ч")

    def test_unknown_quota_does_not_open_the_task_limit(self):
        for tier in (TEAM, {}):
            mode = self.poll(tier)
            self.assertIsNone(mode["share5"], "предел задач: null не «меньше 0.70»")
            self.assertAlmostEqual(mode["share5_est"], round(5.0 / CFG["budget"]["quota5h_default"], 3))
            self.assertIn("предел задач 1", budget.shares_text(dict(mode, share5_by={"taibe": 0.2})))


if __name__ == "__main__":
    unittest.main()
