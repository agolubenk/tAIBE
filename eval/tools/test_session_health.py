#!/usr/bin/env python3
"""session_health.py (SE-102): часовой подсчёт сессий, пометка > нормы, суточный список неизвестных сессий.

Запуск: python3 -I eval/tools/test_session_health.py
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import session_health as H  # noqa: E402


def row(pid, role="backend", product="taibe", line="r.a1", cwd="/w"):
    return {"pid": pid, "role": role, "product": product, "line": line, "cwd": cwd,
            "age_h": 1.5, "idle_h": 0.5}


class SummaryTest(unittest.TestCase):
    def test_counts_by_product_and_role_and_over_mark(self):
        rows = [row(1), row(2), row(3), row(4, role="coord"), row(5, role="frontend", product="hr-helper")]
        s = H.summary(rows, 1000)
        self.assertEqual(s["products"], {"taibe": {"backend": 3, "coord": 1}, "hr-helper": {"frontend": 1}})
        self.assertEqual(s["over"], ["taibe:backend"])
        self.assertEqual(s["unknown"], [])

    def test_unknown_are_rows_without_line(self):
        rows = [row(1), row(2, line="", role=None)]
        s = H.summary(rows, 1000)
        self.assertEqual(s["unknown"], [{"pid": 2, "cwd": "/w", "age_h": 1.5, "idle_h": 0.5}])
        self.assertIn("pid 2", H.unknown_text(s["unknown"]))

    def test_source_never_kills_sessions(self):
        src = Path(H.__file__).read_text(encoding="utf-8")
        for bad in ("terminate", "take_down", "os.kill", ".kill("):
            self.assertNotIn(bad, src)


class RecordTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.emitted = []

    def tearDown(self):
        self.tmp.cleanup()

    def lines(self):
        p = os.path.join(self.dir, H.HEALTH_FILE)
        return [json.loads(x) for x in Path(p).read_text(encoding="utf-8").splitlines()] if os.path.exists(p) else []

    def test_hourly_summary_once_per_hour(self):
        rows = [row(1), row(2), row(3)]
        out = H.record(rows, 1700000000, self.dir, self.emitted.append)
        self.assertIsNotNone(out)
        self.assertIsNone(H.record(rows, 1700000100, self.dir, self.emitted.append), "в тот же час — не пишется")
        out2 = H.record(rows, 1700003700, self.dir, self.emitted.append)
        self.assertIsNotNone(out2)
        self.assertEqual(len(self.lines()), 2)
        self.assertEqual(self.lines()[0]["over"], ["taibe:backend"])

    def test_unknown_sessions_once_a_day_and_only_when_non_empty(self):
        rows = [row(1), row(2, line="", role=None)]
        H.record(rows, 1700000000, self.dir, self.emitted.append)
        H.record(rows, 1700003700, self.dir, self.emitted.append)
        self.assertEqual(len(self.emitted), 1, "одно событие в сутки")
        self.assertIn("pid 2", self.emitted[0])
        H.record([row(1)], 1700010000, self.dir, self.emitted.append)
        self.assertEqual(len(self.emitted), 1, "пустой список — события нет")
        H.record(rows, 1700090000, self.dir, self.emitted.append)
        self.assertEqual(len(self.emitted), 2, "на следующий день — снова одно")


if __name__ == "__main__":
    unittest.main()
