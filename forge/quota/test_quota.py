#!/usr/bin/env python3
"""Тесты forge quota: правила, запросы на ключ, параллельные сессии, CI-минуты, prune, CLI."""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

import quota

RULES = {
    "defaults": {
        "requests_per_minute": 3,
        "requests_per_day": 5,
        "parallel_sessions": 1,
        "ci_minutes_per_day": 60,
    },
    "roles": {
        "reviewer": {"requests_per_minute": 1, "parallel_sessions": 2},
    },
    "projects": {
        "taibe/forge": {"ci_minutes_per_day": 10},
    },
}


class Clock:
    def __init__(self, now=1_800_000_000):
        self.now = now

    def __call__(self):
        return self.now


def write_json(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    return path


class RulesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def test_non_finite_and_duplicate_rules_rejected(self):
        path = os.path.join(self.tmp.name, "nan.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write('{"defaults": {"requests_per_minute": NaN, "requests_per_day": 5,'
                    ' "parallel_sessions": 1, "ci_minutes_per_day": 60}}')
        with self.assertRaises(ValueError):
            quota.load_rules(path)
        with open(path, "w", encoding="utf-8") as f:
            f.write('{"defaults": {"requests_per_minute": 1, "requests_per_minute": 2,'
                    ' "requests_per_day": 5, "parallel_sessions": 1, "ci_minutes_per_day": 60}}')
        with self.assertRaises(ValueError):
            quota.load_rules(path)

    def test_load_and_limits(self):
        rules = quota.load_rules(write_json(os.path.join(self.tmp.name, "q.json"), RULES))
        svc = quota.QuotaService(os.path.join(self.tmp.name, "state"), rules)
        self.assertEqual(svc.limits("executor")["requests_per_minute"], 3)
        self.assertEqual(svc.limits("reviewer")["requests_per_minute"], 1)
        self.assertEqual(svc.limits("executor", "taibe/forge")["ci_minutes_per_day"], 10)
        self.assertEqual(svc.limits("executor", "other/repo")["ci_minutes_per_day"], 60)

    def test_bad_rules(self):
        bad = [
            [],
            {},
            {"defaults": {"requests_per_minute": 1}},
            {"defaults": {**RULES["defaults"], "extra": 1}},
            {"defaults": {**RULES["defaults"], "requests_per_minute": -1}},
            {"defaults": {**RULES["defaults"], "parallel_sessions": True}},
            {**RULES, "roles": {"x": {"bogus": 1}}},
            {**RULES, "projects": {"bad name": {"ci_minutes_per_day": 1}}},
            {**RULES, "other": {}},
            {"defaults": {**RULES["defaults"], "requests_per_minute": 0}},
            {"defaults": {**RULES["defaults"], "requests_per_minute": 2.5}},
            {"defaults": {**RULES["defaults"], "requests_per_day": 2.5}},
            {"defaults": {**RULES["defaults"], "parallel_sessions": 0}},
            {**RULES, "projects": {"taibe/forge": {"requests_per_day": 5}}},
            {**RULES, "roles": {"": {"parallel_sessions": 1}}},
            {**RULES, "roles": {"x": {"ci_minutes_per_day": 1}}},
        ]
        for i, data in enumerate(bad):
            path = write_json(os.path.join(self.tmp.name, f"bad{i}.json"), data)
            with self.assertRaises(ValueError):
                quota.load_rules(path)


class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = os.path.join(self.tmp.name, "state")
        self.clock = Clock()
        self.svc = quota.QuotaService(self.state, quota.load_rules(
            write_json(os.path.join(self.tmp.name, "q.json"), RULES)), clock=self.clock)

    def tearDown(self):
        self.tmp.cleanup()

    def _with_tokens(self, rows):
        conn = sqlite3.connect(os.path.join(self.state, "forge.db"))
        conn.execute("CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT, role TEXT, session TEXT,"
                     " projects TEXT, actions TEXT, issued_at INTEGER, expires_at INTEGER, revoked_at INTEGER,"
                     " rotated_from TEXT, rotated_to TEXT, idempotency_key TEXT, idempotency_request TEXT)")
        for token_id, role, session, expires_at, revoked_at in rows:
            conn.execute("INSERT INTO tokens (id, hash, role, session, projects, actions, issued_at, expires_at,"
                         " revoked_at) VALUES (?, 'h', ?, ?, '[]', '[]', ?, ?, ?)",
                         (token_id, role, session, self.clock.now, expires_at, revoked_at))
        conn.commit()
        conn.close()

    def test_requests_per_minute_and_day(self):
        for i in range(3):
            res = self.svc.consume_request("tok-1", "executor")
            self.assertTrue(res["ok"])
        self.assertEqual(res["remaining_minute"], 0)
        with self.assertRaises(quota.QuotaExceeded) as ctx:
            self.svc.consume_request("tok-1", "executor")
        self.assertEqual((ctx.exception.scope, ctx.exception.retry_after), ("requests_per_minute", 60))
        self.clock.now += 60
        self.svc.consume_request("tok-1", "executor")
        self.svc.consume_request("tok-1", "executor")
        with self.assertRaises(quota.QuotaExceeded) as ctx:
            self.svc.consume_request("tok-1", "executor")
        self.assertEqual(ctx.exception.scope, "requests_per_day")
        self.assertEqual(ctx.exception.retry_after, 86400 - 60)
        with self.assertRaises(quota.QuotaExceeded):
            self.svc.consume_request("tok-1", "executor")
        self.svc.consume_request("tok-2", "executor")
        self.clock.now += 86400
        self.svc.consume_request("tok-1", "executor")

    def test_role_override_and_validation(self):
        self.svc.consume_request("tok-r", "reviewer")
        with self.assertRaises(quota.QuotaExceeded) as ctx:
            self.svc.consume_request("tok-r", "reviewer")
        self.assertEqual(ctx.exception.scope, "requests_per_minute")
        with self.assertRaises(ValueError):
            self.svc.consume_request("", "executor")
        with self.assertRaises(ValueError):
            self.svc.consume_request("tok", "")
        with self.assertRaises(ValueError):
            self.svc.consume_request("x" * 101, "executor")

    def test_parallel_sessions(self):
        res = self.svc.admit_session("executor", "SCO-1")
        self.assertEqual((res["active"], res["limit"]), (1, 1))
        status = self.svc.parallel_sessions("executor")
        self.assertEqual(status["active"], 1)
        self.assertEqual(status["soonest_expiry"], self.clock.now + 120)
        self._with_tokens([("t1", "executor", "SCO-1", self.clock.now + 100, None)])
        with self.assertRaises(quota.QuotaExceeded) as ctx:
            self.svc.admit_session("executor", "SCO-2")
        self.assertEqual((ctx.exception.scope, ctx.exception.retry_after), ("parallel_sessions", 100))
        res = self.svc.admit_session("executor", "SCO-1")
        self.assertEqual(res["active"], 1)
        self.clock.now += 121
        self.assertEqual(self.svc.admit_session("executor", "SCO-2")["active"], 1)
        self._with_tokens([("t2", "executor", "SCO-3", self.clock.now + 50, None),
                           ("t3", "executor", "SCO-4", self.clock.now + 50, self.clock.now - 1)])
        with self.assertRaises(quota.QuotaExceeded):
            self.svc.admit_session("executor", "SCO-5")
        self.assertEqual(self.svc.admit_session("reviewer", "SCO-6")["limit"], 2)
        with self.assertRaises(ValueError):
            self.svc.admit_session("", "SCO-1")
        with self.assertRaises(ValueError):
            self.svc.admit_session("executor", " ")

    def test_concurrent_admit_session_reserves_limit(self):
        import concurrent.futures
        svc = quota.QuotaService(self.state, quota.load_rules(
            write_json(os.path.join(self.tmp.name, "q.json"), RULES)))
        with self.assertRaises(quota.QuotaExceeded):
            quota.QuotaService(self.state, {"defaults": {"requests_per_minute": 1, "requests_per_day": 1,
                                                         "parallel_sessions": 0,
                                                         "ci_minutes_per_day": 0}, "roles": {},
                                           "projects": {}}).admit_session("executor", "SCO-0")

        def try_admit(i):
            try:
                svc.admit_session("executor", f"SCO-{i}")
                return True
            except quota.QuotaExceeded:
                return False

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(try_admit, range(8)))
        self.assertEqual(sum(results), 1)

    def test_parallel_sessions_without_tokens_table(self):
        self.assertEqual(self.svc.parallel_sessions("executor"), {"active": 0, "soonest_expiry": None})
        self.assertEqual(self.svc.admit_session("executor", "SCO-1")["active"], 1)

    def test_parallel_sessions_counts_active_tokens(self):
        self._with_tokens([("t1", "executor", "SCO-1", self.clock.now + 300, None),
                           ("t2", "executor", "SCO-2", self.clock.now + 100, None),
                           ("t3", "executor", "SCO-3", self.clock.now + 50, self.clock.now - 1)])
        self.assertEqual(self.svc.parallel_sessions("executor"),
                         {"active": 2, "soonest_expiry": self.clock.now + 100})

    def test_ci_minutes(self):
        status = self.svc.ci_status("taibe/forge")
        self.assertEqual((status["limit"], status["used"], status["remaining"]), (10.0, 0.0, 10.0))
        res = self.svc.ci_add("taibe/forge", 4.5)
        self.assertEqual((res["used"], res["remaining"]), (4.5, 5.5))
        with self.assertRaises(quota.QuotaExceeded) as ctx:
            self.svc.ci_add("taibe/forge", 6)
        self.assertEqual(ctx.exception.scope, "ci_minutes_per_day")
        self.assertGreater(ctx.exception.retry_after, 0)
        other = self.svc.ci_add("group/repo", 30)
        self.assertEqual(other["limit"], 60.0)
        self.clock.now += 86400
        self.assertEqual(self.svc.ci_status("taibe/forge")["used"], 0.0)
        for bad in [("bad", 1), ("taibe/forge", -1), ("taibe/forge", "x"), ("taibe/forge", True),
                    ("taibe/forge", float("nan")), ("taibe/forge", float("inf")),
                    ("taibe/forge\n", 1)]:
            with self.assertRaises(ValueError):
                self.svc.ci_add(*bad)
        with self.assertRaises(ValueError):
            self.svc.ci_status("taibe/forge\n")

    def test_ci_set_is_authoritative_total(self):
        res = self.svc.ci_set("taibe/forge", 15)
        self.assertEqual((res["used"], res["remaining"]), (15.0, 0.0))
        self.assertEqual(self.svc.ci_status("taibe/forge")["used"], 15.0)
        self.assertEqual(self.svc.ci_set("taibe/forge", 2.5)["used"], 2.5)
        for bad in [("bad", 1), ("taibe/forge", -1), ("taibe/forge", "x"), ("taibe/forge", True),
                    ("taibe/forge", float("nan")), ("taibe/forge", float("inf"))]:
            with self.assertRaises(ValueError):
                self.svc.ci_set(*bad)

    def test_prune(self):
        self.svc.consume_request("tok-1", "executor")
        self.svc.ci_add("taibe/forge", 1)
        self.clock.now += 10 * 86400
        self.svc.consume_request("tok-2", "executor")
        self.svc.ci_add("taibe/forge", 2)
        res = self.svc.prune(keep_days=7)
        self.assertEqual(res["hits"], 1)
        self.assertEqual(res["ci"], 1)
        self.assertEqual(self.svc.ci_status("taibe/forge")["used"], 2.0)
        with self.assertRaises(ValueError):
            self.svc.prune(keep_days=0)


class CliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rules = write_json(os.path.join(self.tmp.name, "q.json"), RULES)
        self.state = os.path.join(self.tmp.name, "state")
        self.script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "quota.py")

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, *args):
        cmd = [sys.executable, self.script, "--state", self.state, "--rules", self.rules, *args]
        return subprocess.run(cmd, capture_output=True, text=True, timeout=30)

    def test_cli_roundtrip_and_exceeded_exit(self):
        r = self._run("check-request", "--token-id", "tok", "--role", "executor")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(json.loads(r.stdout)["ok"])
        for _ in range(2):
            self.assertEqual(self._run("check-request", "--token-id", "tok", "--role", "executor").returncode, 0)
        r = self._run("check-request", "--token-id", "tok", "--role", "executor")
        self.assertEqual(r.returncode, 3)
        body = json.loads(r.stdout)
        self.assertEqual(body["scope"], "requests_per_minute")
        self.assertIn(body["retry_after"], range(1, 61))
        r = self._run("ci", "--project", "taibe/forge", "--add", "3")
        self.assertEqual(json.loads(r.stdout)["used"], 3.0)
        self.assertEqual(self._run("ci", "--project", "bad").returncode, 2)
        self.assertEqual(self._run("parallel", "--role", "executor", "--session", "SCO-1").returncode, 0)
        self.assertEqual(self._run("parallel", "--role", "executor", "--session", "").returncode, 2)
        self.assertEqual(self._run("prune", "--keep-days", "7").returncode, 0)


class ExampleConfigTest(unittest.TestCase):
    def test_example_rules_load(self):
        here = os.path.dirname(os.path.abspath(__file__))
        rules = quota.load_rules(os.path.join(here, "quotas.example.json"))
        self.assertIn("requests_per_minute", rules["defaults"])
        self.assertIn("taibe/forge", rules["projects"])


if __name__ == "__main__":
    unittest.main()
