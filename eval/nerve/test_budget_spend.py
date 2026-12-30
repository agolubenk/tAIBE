# -*- coding: utf-8 -*-
"""Недельный расход по транскриптам и отказы по лимиту в них: budget.spend и budget.find_limits."""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается

import budget  # noqa: E402

MSK = timezone(timedelta(hours=3))
MILLION_IN = {"input_tokens": 1_000_000, "output_tokens": 0}   # $4 по цене opus-5-5


def write(path, lines):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write("".join(x + "\n" for x in lines))


def at(path, dt):
    os.utime(path, (dt.timestamp(), dt.timestamp()))


def call(rid, ts):
    return json.dumps({"type": "assistant", "timestamp": ts.isoformat(), "requestId": rid,
                       "message": {"model": "claude-opus-5-5", "usage": MILLION_IN, "content": []}})


def limit(ts, text, api_error=True):
    return json.dumps({"type": "assistant", "timestamp": ts.isoformat(), "isApiErrorMessage": api_error,
                       "message": {"content": [{"type": "text", "text": text}]}})


class SpendTest(unittest.TestCase):
    def test_sessions_and_subagents_counted_once_per_request_id(self):
        t0 = datetime(2026, 11, 14, 10, 0, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as d:
            main = os.path.join(d, "-U-a-tAIBE", "s.jsonl")
            sub = os.path.join(d, "-U-a-tAIBE", "sess", "subagents", "a.jsonl")
            write(main, [call("r1", t0), call("r1", t0), call("r2", t0 + timedelta(minutes=10)),
                         '{"type": "user", "message": {"role": "user"}}'])
            write(sub, [call("r3", t0 + timedelta(minutes=20)), "не json"])
            at(main, t0 + timedelta(minutes=20))
            at(sub, t0 + timedelta(minutes=20))
            usd, state = budget.spend(d, t0 - timedelta(hours=1))
            self.assertAlmostEqual(usd, 12.0)
            self.assertTrue(all(v["usd"] > 0 for v in state.values()))

    def test_a_second_pass_reads_only_the_appended_lines(self):
        t0 = datetime(2026, 11, 14, 10, 0, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as d:
            main = os.path.join(d, "-U-a-tAIBE", "s.jsonl")
            write(main, [call("r1", t0), call("r1", t0)])
            at(main, t0)
            usd, state = budget.spend(d, t0 - timedelta(hours=1))
            self.assertAlmostEqual(usd, 4.0)
            write(main, [call("r2", t0 + timedelta(minutes=5))])
            at(main, t0 + timedelta(minutes=5))
            usd, state = budget.spend(d, t0 - timedelta(hours=1), state=state)
            self.assertAlmostEqual(usd, 8.0)

    def test_the_window_bounds_counted_calls(self):
        t0 = datetime(2026, 11, 14, 10, 0, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as d:
            main = os.path.join(d, "-U-a-tAIBE", "s.jsonl")
            write(main, [call("r1", t0 - timedelta(hours=2)), call("r2", t0), call("r3", t0 + timedelta(hours=2))])
            at(main, t0 + timedelta(hours=2))
            usd, _ = budget.spend(d, t0 - timedelta(hours=1), t0 + timedelta(hours=1))
            self.assertAlmostEqual(usd, 4.0)


class FindLimitsTest(unittest.TestCase):
    def test_session_and_weekly_limits_are_collapsed_across_sessions(self):
        t0 = datetime(2026, 10, 28, 10, 0, tzinfo=MSK)
        session_text = "You've hit your session limit · resets 2:40pm (Europe/Minsk)"
        weekly_text = "You've hit your weekly limit · resets Oct 29 at 7pm (Europe/Minsk)"
        with tempfile.TemporaryDirectory() as d:
            a = os.path.join(d, "-U-a-tAIBE", "a.jsonl")
            b = os.path.join(d, "-U-a-tAIBE", "b.jsonl")
            write(a, [limit(t0, session_text), limit(t0, weekly_text),
                      limit(t0, "API Error: 500", api_error=True),
                      limit(t0, "connection limit exceeded", api_error=False)])
            write(b, [limit(t0 + timedelta(minutes=3), session_text), "мусор"])
            at(a, t0 + timedelta(minutes=5))
            at(b, t0 + timedelta(minutes=5))
            got = budget.find_limits(d, t0 - timedelta(days=1), MSK)
            self.assertEqual(sorted(got, key=lambda r: r[1]), [
                (t0, "session", datetime(2026, 10, 28, 14, 40, tzinfo=MSK)),
                (t0, "weekly", datetime(2026, 10, 29, 19, 0, tzinfo=MSK)),
            ])

    def test_failures_older_than_the_window_are_skipped(self):
        t0 = datetime(2026, 10, 28, 10, 0, tzinfo=MSK)
        with tempfile.TemporaryDirectory() as d:
            a = os.path.join(d, "-U-a-tAIBE", "a.jsonl")
            write(a, [limit(t0, "You've hit your session limit · resets 2:40pm (Europe/Minsk)")])
            at(a, t0)
            self.assertEqual(budget.find_limits(d, t0 + timedelta(hours=1), MSK), [])

    def test_parse_ts_rejects_garbage(self):
        self.assertIsNone(budget.parse_ts("вчера"))
        self.assertEqual(budget.parse_ts("2026-10-28T07:00:00Z"),
                         datetime(2026, 10, 28, 7, 0, tzinfo=timezone.utc))


if __name__ == "__main__":
    unittest.main()
