"""watchdog.py — детекты по журналам (лимит, auth, stale), переигровка и подавление повтора."""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import watchdog  # noqa: E402

AT = datetime(2026, 10, 26, 14, 30, tzinfo=timezone.utc)


def ts(seconds_before=0):
    return (AT - timedelta(seconds=seconds_before)).strftime("%Y-%m-%dT%H:%M:%SZ")


def limit_line(reset="2pm", ago=0):
    return {"timestamp": ts(ago), "isApiErrorMessage": True, "apiError": "usage_limit_reached",
            "message": {"content": [{"text": f"You've hit your limit · resets {reset}"}]}}


def error_line(text, ago=0):
    return {"timestamp": ts(ago), "isApiErrorMessage": True, "message": {"content": [{"text": text}]}}


def heartbeat(ago=0):
    return {"timestamp": ts(ago), "type": "assistant", "message": {"content": [{"text": "ok"}]}}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = os.path.join(self.tmp.name, "state")

    def journal(self, name, lines, raw=""):
        path = os.path.join(self.tmp.name, name)
        with open(path, "w", encoding="utf-8") as f:
            f.write(raw)
            for line in lines:
                f.write(json.dumps(line, ensure_ascii=False) + "\n")
        return path

    def run_watchdog(self, journals, at=AT, extra=()):
        argv = ["watchdog.py"]
        for role, path in journals.items():
            argv += ["--journal", f"{role}={path}"]
        argv += ["--at", at.strftime("%Y-%m-%dT%H:%M:%SZ"), "--state-dir", self.state,
                 "--repeat-after", "3600", *extra]
        out = io.StringIO()
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(out):
            rc = watchdog.main()
        rows = []
        for line in out.getvalue().splitlines():
            r = line.split(None, 5)
            rows.append(r + [""] * (6 - len(r)))
        return rc, rows

    def signals(self, rows):
        return [(r[2], r[3], r[4], r[5]) for r in rows]  # severity, detect, key, detail


class Detects(Base):
    def test_two_roles_in_the_window_are_limit_shared_with_the_reset(self):
        a = self.journal("a.jsonl", [heartbeat(), limit_line("2pm", ago=30)])
        b = self.journal("b.jsonl", [heartbeat(), limit_line("2pm", ago=11)])
        rc, rows = self.run_watchdog({"coord": a, "review": b}, extra=["--no-state"])
        self.assertEqual(rc, 1)
        self.assertEqual(self.signals(rows), [("CRITICAL", "LIMIT_SHARED", "coord,review", "2 roles resets 2pm")])

    def test_one_role_is_limit_single(self):
        a = self.journal("a.jsonl", [heartbeat(), limit_line("7pm", ago=5)])
        rc, rows = self.run_watchdog({"coord": a}, extra=["--no-state"])
        self.assertEqual(self.signals(rows), [("WARNING", "LIMIT_SINGLE", "coord", "resets 7pm")])

    def test_api_error_is_not_a_limit(self):
        a = self.journal("a.jsonl", [heartbeat(), error_line("API Error: 502", ago=5)])
        rc, rows = self.run_watchdog({"coord": a}, extra=["--no-state"])
        self.assertEqual(self.signals(rows), [("INFO", "APIERR", "coord", "API Error: 502")])

    def test_auth_is_critical(self):
        a = self.journal("a.jsonl", [heartbeat(), error_line("Not logged in", ago=5)])
        _, rows = self.run_watchdog({"review": a}, extra=["--no-state"])
        self.assertEqual(self.signals(rows), [("CRITICAL", "AUTH", "review", "Not logged in")])

    def test_limit_outside_the_window_is_ignored(self):
        a = self.journal("a.jsonl", [heartbeat(), limit_line("2pm", ago=601)])
        _, rows = self.run_watchdog({"coord": a}, extra=["--no-state"])
        self.assertEqual(rows, [])

    def test_silent_journal_is_stale_and_fresh_is_not(self):
        old = self.journal("old.jsonl", [heartbeat(ago=3600)])
        fresh = self.journal("fresh.jsonl", [heartbeat(ago=60)])
        _, rows = self.run_watchdog({"coord": old, "review": fresh}, extra=["--no-state"])
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0][2], rows[0][3]), ("INFO", "STALE"))
        self.assertIn("silent 60 min", rows[0][5])

    def test_unreadable_journal_is_stale_not_a_crash(self):
        good = self.journal("good.jsonl", [heartbeat()])
        missing = os.path.join(self.tmp.name, "nope.jsonl")
        rc, rows = self.run_watchdog({"coord": missing, "review": good}, extra=["--no-state"])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][3:5], ["STALE", "coord"])

    def test_broken_lines_are_skipped(self):
        a = self.journal("a.jsonl", [heartbeat()], raw="not json\n{\"timestamp\": \"bad\"}\n{\"x\": 1}\n")
        _, rows = self.run_watchdog({"coord": a}, extra=["--no-state"])
        self.assertEqual(rows, [])


class Repeat(Base):
    def test_a_persistent_state_signal_is_not_repeated_within_repeat_after(self):
        old = self.journal("old.jsonl", [heartbeat(ago=3600)])
        _, first = self.run_watchdog({"coord": old}, at=AT)
        _, second = self.run_watchdog({"coord": old}, at=AT + timedelta(seconds=60))
        self.assertEqual(len(first), 1)
        self.assertEqual(second, [], "the same STALE signal with a new minute count was printed again")

    def test_after_repeat_after_it_prints_again(self):
        old = self.journal("old.jsonl", [heartbeat(ago=3600)])
        self.run_watchdog({"coord": old}, at=AT)
        _, rows = self.run_watchdog({"coord": old}, at=AT + timedelta(seconds=3601))
        self.assertEqual(len(rows), 1)

    def test_no_state_writes_nothing(self):
        a = self.journal("a.jsonl", [heartbeat(), error_line("API Error: 502", ago=5)])
        self.run_watchdog({"coord": a}, extra=["--no-state"])
        self.assertFalse(os.path.exists(self.state))


class Scan(Base):
    def test_live_tail_drops_the_truncated_first_line(self):
        path = os.path.join(self.tmp.name, "big.jsonl")
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps(limit_line("2pm", ago=400)) + "\n")  # outside the 600 s window once cut off
            f.write(json.dumps(heartbeat(ago=1)) + "\n")
        _, events = watchdog.scan_journal(path, AT, 600, tail=len(json.dumps(heartbeat(ago=1))) + 5)
        self.assertEqual(events, [])

    def test_bad_timestamp_is_skipped(self):
        self.assertIsNone(watchdog.parse_ts("not-a-date"))

    def test_live_tail_with_a_single_unfinished_line_does_not_crash(self):
        path = os.path.join(self.tmp.name, "partial.jsonl")
        with open(path, "wb") as f:
            f.write(b'{"timestamp":"2026-10-26T14:29:00Z","type":"assistant"}\n{"big":"' + b"x" * 500)
        last_ts, events = watchdog.scan_journal(path, AT, 600, tail=100)
        self.assertIsNone(last_ts)
        self.assertEqual(events, [])


if __name__ == "__main__":
    unittest.main()
