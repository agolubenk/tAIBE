#!/usr/bin/env python3
"""Tests of glm_quota.py and glm_helper.py: quota answer, peak hours, the credit gate, the ledger, the GLM config dir, the child env.
No network, no key, no Keychain."""
import datetime as dt
import json
import os
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import glm_helper as h  # noqa: E402
import glm_quota as gq  # noqa: E402

ANSWER = {"code": 200, "success": True, "data": {"level": "lite", "limits": [
    {"type": "CREDIT_LIMIT", "unit": 3, "number": 5, "usage": 2000, "currentValue": 765, "remaining": 1234,
     "percentage": 38, "nextResetTime": 1796704464960},
    {"type": "CREDIT_LIMIT", "unit": 6, "number": 1, "usage": 10000, "currentValue": 2825, "remaining": 7174,
     "percentage": 28, "nextResetTime": 1797272942999}]}}
UTC = dt.timezone.utc
TUE_NIGHT = dt.datetime(2026, 12, 8, 1, 30, tzinfo=UTC)   # 04:30 MSK
TUE_PEAK = dt.datetime(2026, 12, 8, 7, 0, tzinfo=UTC)     # 10:00 MSK


def quota(h5_left=1234, week_left=7174):
    q = gq.parse_quota(json.dumps(ANSWER))
    q["h5"]["left"], q["week"]["left"] = h5_left, week_left
    return q


class QuotaTest(unittest.TestCase):
    def test_parse(self):
        q = gq.parse_quota(json.dumps(ANSWER))
        self.assertEqual(q["level"], "lite")
        self.assertEqual((q["h5"]["used"], q["h5"]["total"], q["h5"]["left"]), (765, 2000, 1234))
        self.assertEqual(q["week"]["total"], 10000)

    def test_parse_unstarted_window(self):
        """16.12: окно 5 ч не начато (0 потрачено) — Z.AI не шлёт nextResetTime; это не ошибка формы ответа."""
        fresh = json.loads(json.dumps(ANSWER))
        lim = fresh["data"]["limits"][0]
        lim.update(currentValue=0, remaining=2000, percentage=0)
        del lim["nextResetTime"]
        q = gq.parse_quota(json.dumps(fresh))
        self.assertIsNone(q["h5"]["reset"])
        self.assertIn("окно не начато", gq.summary(q, TUE_NIGHT))

    def test_quota_json_line(self):
        """16.12: панель z.ai в дашборде headroom читает `quota --json`; ключ в вывод не попадает."""
        import contextlib, io
        out = io.StringIO()
        with mock.patch.object(gq, "read_key", return_value="secret-key"), \
                mock.patch.object(gq, "_quota_or_none", return_value=quota()), contextlib.redirect_stdout(out):
            self.assertEqual(gq.main(["quota", "--json"]), 0)
        d = json.loads(out.getvalue())
        self.assertEqual((d["h5"]["used"], d["week"]["total"], d["level"]), (765, 10000, "lite"))
        self.assertIn("peak", d)
        self.assertNotIn("secret-key", out.getvalue())
        out = io.StringIO()
        with mock.patch.object(gq, "read_key", return_value=""), \
                mock.patch.object(gq, "_quota_or_none", return_value=None), contextlib.redirect_stdout(out):
            self.assertEqual(gq.main(["quota", "--json"]), 1)
        self.assertEqual(json.loads(out.getvalue()), {"error": "quota unknown"})

    def test_parse_other_field_names(self):
        alt = {"code": 200, "success": True, "data": {"plan": "pro", "quotas": [
            {"name": "5h", "used": 10, "total": 100, "left": 90, "pct": 10, "resetTime": "1796704464"},
            {"name": "weekly", "used": 40, "limit": 200}]}}
        q = gq.parse_quota(json.dumps(alt))
        self.assertEqual((q["level"], q["h5"]["left"], q["h5"]["reset"]), ("pro", 90, 1796704464.0))
        self.assertEqual((q["week"]["total"], q["week"]["left"], q["week"]["pct"]), (200, 160, 20))
        self.assertIsNone(q["week"]["reset"])

    def test_parse_no_reset_time(self):
        no_reset = {"success": True, "data": {"level": "pro", "limits": [
            {"unit": 3, "usage": 1000, "currentValue": 0, "remaining": 1000, "percentage": 0},
            {"unit": 6, "usage": 5000, "currentValue": 5000, "remaining": 0, "percentage": 100}]}}
        q = gq.parse_quota(json.dumps(no_reset))
        self.assertIsNone(q["h5"]["reset"])
        self.assertEqual(q["week"]["left"], 0)

    def test_parse_errors(self):
        with self.assertRaises(ValueError):
            gq.parse_quota(json.dumps({"success": False, "msg": "token expired"}))
        with self.assertRaises(ValueError) as cm:
            gq.parse_quota(json.dumps({"success": True, "data": {"limits": []}}))
        self.assertIn("raw=", str(cm.exception))
        with self.assertRaises(ValueError):
            gq.parse_quota("<html>")
        with self.assertRaises(ValueError):  # success without data: KeyError inside -> ValueError
            gq.parse_quota(json.dumps({"success": True}))
        with self.assertRaises(ValueError):
            gq.parse_quota(json.dumps({"success": True, "data": {"limits": [{"unit": 3, "usage": None}]}}))

    def test_peak(self):
        self.assertTrue(gq.peak(TUE_PEAK))
        self.assertFalse(gq.peak(TUE_NIGHT))
        self.assertFalse(gq.peak(dt.datetime(2026, 12, 12, 7, 0, tzinfo=UTC)))  # Saturday
        self.assertFalse(gq.peak(dt.datetime(2026, 12, 8, 10, 0, tzinfo=UTC)))  # 13:00 MSK: the end is open

    def test_summary_has_no_key_and_has_reset(self):
        s = gq.summary(quota(), TUE_NIGHT)
        self.assertIn("765/2000", s)
        self.assertIn("сброс", s)


class GateTest(unittest.TestCase):
    def test_enough(self):
        ok, _ = gq.decide(quota(), 200, "pr", TUE_NIGHT)
        self.assertTrue(ok)

    def test_five_hours_short_with_reserve(self):
        ok, why = gq.decide(quota(h5_left=350), 200, "pr", TUE_NIGHT)  # 350 - reserve 200 < 200
        self.assertFalse(ok)
        self.assertIn("сброс", why)
        ok, _ = gq.decide(quota(h5_left=350), 200, "job", TUE_NIGHT)  # no reserve outside batches
        self.assertTrue(ok)

    def test_week_short(self):
        ok, why = gq.decide(quota(week_left=150), 200, "pr", TUE_NIGHT)
        self.assertFalse(ok)
        self.assertIn("недел", why)

    def test_peak_stops_batch_only(self):
        self.assertFalse(gq.decide(quota(), 200, "pr", TUE_PEAK)[0])
        self.assertTrue(gq.decide(quota(), 200, "pr", TUE_PEAK, peak_ok=True)[0])
        self.assertTrue(gq.decide(quota(), 200, "job", TUE_PEAK)[0])

    def test_peak_triples_need(self):
        ok, why = gq.decide(quota(h5_left=700), 300, "pr", TUE_PEAK, peak_ok=True)  # 900 + reserve 200 > 700
        self.assertFalse(ok)
        self.assertIn("900", why)
        self.assertTrue(gq.decide(quota(h5_left=700), 300, "pr", TUE_NIGHT)[0])


class LedgerTest(unittest.TestCase):
    def rows(self, pairs):
        out, week = [], 1000
        for n, (cost, size) in enumerate(pairs):
            out.append({"label": f"pr-o/r#{n}:start", "week": week, **({"size": size} if size else {})})
            week += cost
            out.append({"label": f"pr-o/r#{n}:end", "week": week})
        return out

    def test_costs_and_need(self):
        rows = self.rows([(100, 0), (140, 0), (120, 0)])
        self.assertEqual(gq.costs("pr", rows), [(100, 0), (140, 0), (120, 0)])
        self.assertEqual(gq.need_of("pr", rows)[0], 151)  # median 120 x 1.25 + 1
        self.assertEqual(gq.need_of("pr", rows[:4])[0], gq.DEFAULT_NEED["pr"])  # fewer than 3 jobs
        self.assertEqual(gq.need_of("pr", rows, explicit=50)[0], 50)

    def test_need_by_size(self):
        rows = self.rows([(200, 20000), (450, 40000), (90, 10000)])  # 10, 11.25, 9 per 1000 chars
        self.assertEqual(gq.need_of("pr", rows, size=30000)[0], int(10 * 30 * 1.25) + 1)
        self.assertEqual(gq.need_of("pr", rows[:2], size=30000)[0], int(gq.DEFAULT_RATE * 30 * 1.25) + 1)

    def test_weekly_reset_and_open_jobs_dropped(self):
        rows = [{"label": "pr-a#1:start", "week": 9000}, {"label": "pr-a#1:end", "week": 30},
                {"label": "pr-a#2:start", "week": 40}, {"label": "job-x:end", "week": 99}]
        self.assertEqual(gq.costs("pr", rows), [])

    def test_log_appends_and_broken_line_skipped(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "s" / "quota.jsonl"
            gq.log("pr-x#1:start", quota(), path, size=5000)
            with open(path, "a", encoding="utf-8") as fh:
                fh.write('{"at": 1, "label": "pr-x#9:sta')  # a cut write
                fh.write("\n")
            gq.log("pr-x#1:end", quota(), path)
            rows = gq.ledger_rows(path)
            self.assertEqual([r["label"] for r in rows], ["pr-x#1:start", "pr-x#1:end"])
            self.assertEqual(rows[0]["size"], 5000)


class ConfigDirTest(unittest.TestCase):
    def test_merge_drops_login(self):
        main = {"oauthAccount": {"emailAddress": "x"}, "userID": "u", "hasCompletedOnboarding": True,
                "mcpServers": {"owner-queue": {}}, "projects": {"/r": {"hasTrustDialogAccepted": True,
                                                                     "lastCost": 3, "mcpServers": {"hub": {}}}}}
        out = h.merge_config(main)
        self.assertNotIn("oauthAccount", out)
        self.assertNotIn("userID", out)
        self.assertEqual(out["mcpServers"], {"owner-queue": {}})
        self.assertEqual(out["projects"]["/r"], {"hasTrustDialogAccepted": True, "mcpServers": {"hub": {}}})
        cur = {"projects": {"/glm-only": {"hasTrustDialogAccepted": True}, "/r": {"lastCost": 1}}, "x": 1}
        out = h.merge_config(main, cur)
        self.assertEqual(out["projects"]["/glm-only"], {"hasTrustDialogAccepted": True})  # kept
        self.assertEqual(out["projects"]["/r"]["lastCost"], 1)
        self.assertTrue(out["projects"]["/r"]["hasTrustDialogAccepted"])
        self.assertEqual(out["x"], 1)

    def test_prepare_links_and_private_config(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            main, glm, cwd = d / "main", d / "glm", Path("/x/repo")
            (main / "rules").mkdir(parents=True)
            (main / "settings.json").write_text("{}")
            mem = main / "projects" / "-x-repo" / "memory"
            mem.mkdir(parents=True)
            main_json = d / "main.json"
            main_json.write_text(json.dumps({"oauthAccount": {"a": 1}, "hasCompletedOnboarding": True}))
            h.prepare(cwd, glm, main, main_json)
            h.prepare(cwd, glm, main, main_json)  # second launch: no error, links stay
            self.assertTrue((glm / "rules").is_symlink())
            self.assertFalse((glm / "settings.json").is_symlink())  # a copy: GLM writes stay in its dir
            self.assertEqual((glm / "settings.json").read_text(), "{}")
            (main / "settings.json").write_text('{"a": 1}')
            h.prepare(cwd, glm, main, main_json)  # next launch takes the new main settings
            self.assertEqual((glm / "settings.json").read_text(), '{"a": 1}')
            self.assertEqual(list(glm.glob("*.tmp")), [])
            self.assertEqual((glm / "projects" / "-x-repo" / "memory").resolve(), mem.resolve())
            cfg = glm / ".claude.json"
            self.assertEqual(oct(cfg.stat().st_mode & 0o777), "0o600")
            self.assertNotIn("oauthAccount", json.loads(cfg.read_text()))

    def test_system_prompt_joins_card_and_loop(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            card, loop = d / "card.md", d / "loop.md"
            card.write_text("# Card\n\nrole\n")
            loop.write_text("# Loop\n\nwork\n")
            out = h.system_prompt(d, (card, loop))
            self.assertEqual(out.read_text(), "# Card\n\nrole\n\n# Loop\n\nwork\n")
            self.assertEqual(oct(out.stat().st_mode & 0o777), "0o600")
            loop.write_text("# Loop\n\nnew\n")
            self.assertIn("new", h.system_prompt(d, (card, loop)).read_text())  # each launch takes the new text

    def test_real_prompt_files_exist(self):
        for part in (h.CARD, h.LOOP):
            self.assertTrue(part.is_file(), part)

    def test_main_passes_joined_prompt(self):
        calls = []
        saved = (h.GLM_DIR, h.prepare, h.subprocess.call, h.gq.read_key, h.gq._quota_or_none)
        with tempfile.TemporaryDirectory() as d:
            try:
                h.GLM_DIR = Path(d)
                h.prepare = lambda cwd: None
                h.subprocess.call = lambda cmd, env=None: calls.append(cmd) or 0
                h.gq.read_key = lambda: "secret"
                h.gq._quota_or_none = lambda key: None
                with mock.patch.object(h.glm_route, "get_json", lambda url: None):  # no live :8792/:8787 probes
                    self.assertEqual(h.main(["launch", "-c"]), 0)
            finally:
                h.GLM_DIR, h.prepare, h.subprocess.call, h.gq.read_key, h.gq._quota_or_none = saved
            cmd = calls[0]
            prompt = Path(cmd[cmd.index("--append-system-prompt-file") + 1])
            self.assertEqual(prompt, Path(d) / h.PROMPT)
            text = prompt.read_text()
            self.assertIn(h.CARD.read_text(encoding="utf-8").splitlines()[0], text)
            self.assertIn(h.LOOP.read_text(encoding="utf-8").splitlines()[0], text)
            self.assertEqual(cmd[-1], "-c")  # the launch arguments go to claude
            self.assertNotIn("secret", " ".join(cmd))  # the key is not in argv

    def test_child_env(self):
        base = {"PATH": "/bin", "ZAI_API_KEY": "k1", "ANTHROPIC_API_KEY": "a", "CLAUDE_CODE_OAUTH_TOKEN": "o",
                "GLM_CODE_BASE_URL": "http://127.0.0.1:9"}
        env = h.child_env("secret", base, Path("/g"))
        self.assertEqual(env["ANTHROPIC_AUTH_TOKEN"], "secret")
        self.assertEqual(env["CLAUDE_CONFIG_DIR"], "/g")
        self.assertEqual(env["ANTHROPIC_BASE_URL"], "http://127.0.0.1:9")  # SE-233: override wins
        self.assertEqual(env["ANTHROPIC_DEFAULT_HAIKU_MODEL"], h.FAST_MODEL)
        self.assertEqual(env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], "200000")
        self.assertEqual(env["GLM_CODE_MAX_CONTEXT_TOKENS"], "256000")
        self.assertEqual(env["MAX_MCP_OUTPUT_TOKENS"], "12000")
        for k in ("ZAI_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"):
            self.assertNotIn(k, env)

    def test_dead_proxy_falls_back_direct_with_warning(self):
        """SE-233: no override, glm-proxy down -> direct Z.AI with a warning, not an exception."""
        import contextlib, io  # noqa: E401
        err = io.StringIO()
        with mock.patch.object(h.glm_route, "get_json", lambda url: None), contextlib.redirect_stderr(err):
            env = h.child_env("secret", {"PATH": "/bin"}, Path("/g"))
        self.assertEqual((env["ANTHROPIC_BASE_URL"], env["ANTHROPIC_AUTH_TOKEN"]), (h.glm_route.DIRECT_URL, "secret"))
        self.assertNotIn("ANTHROPIC_CUSTOM_HEADERS", env)
        self.assertIn("SE-233", err.getvalue())

    def test_headroom_route_sends_placeholder_not_key(self):
        """16.12, variant A: via headroom the session holds only the placeholder; the headers point headroom at glm-proxy."""
        answers = {h.glm_route.HEADROOM_URL + h.glm_route.ROUTE_PATH: {"allowed_base_urls": h.glm_route.PROXY_URL}}
        get = lambda url: answers.get(url) or ({"ok": True, "known": True} if url.startswith(h.glm_route.PROXY_URL) else None)  # noqa: E731
        with mock.patch.object(h.glm_route, "get_json", get):
            env = h.child_env("secret", {"PATH": "/bin", "ANTHROPIC_CUSTOM_HEADERS": "x: parent"}, Path("/g"))
        self.assertEqual(env["ANTHROPIC_BASE_URL"], h.glm_route.HEADROOM_URL)
        self.assertEqual(env["ANTHROPIC_AUTH_TOKEN"], h.glm_route.placeholder("secret"))
        self.assertEqual(env["ANTHROPIC_CUSTOM_HEADERS"], h.glm_route.HEADERS)
        self.assertNotIn("secret", "".join(env.values()))


class RunLockedTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.lock, self.ledger = Path(self.dir.name) / "job.lock", Path(self.dir.name) / "quota.jsonl"
        self.ran = []

    def tearDown(self):
        self.dir.cleanup()

    def run_job(self, q, wait_s=5.0, size=1000):
        return gq.run_locked(["job"], "pr", "pr-o/r#1", size, 0, False, lambda: q, lambda: TUE_NIGHT,
                                lock_path=self.lock, wait_s=wait_s, ledger=self.ledger,
                                call=lambda cmd: self.ran.append(cmd) or 0)

    def test_runs_with_ledger(self):
        self.assertEqual(self.run_job(quota()), 0)
        self.assertEqual(self.ran, [["job"]])
        self.assertEqual([r["label"] for r in gq.ledger_rows(self.ledger)], ["pr-o/r#1:start", "pr-o/r#1:end"])
        self.assertEqual(gq.ledger_rows(self.ledger)[0]["size"], 1000)

    def test_batch_in_peak_not_started(self):
        rc = gq.run_locked(["job"], "pr", "pr-o/r#1", 1000, 0, False, lambda: quota(), lambda: TUE_PEAK,
                           lock_path=self.lock, wait_s=5.0, ledger=self.ledger,
                           call=lambda cmd: self.ran.append(cmd) or 0)
        self.assertEqual(rc, 3)  # the lock was free, but the clock is in peak hours: a batch PR waits for 13:00
        self.assertEqual(self.ran, [])

    def test_no_credits_not_started(self):
        self.assertEqual(self.run_job(quota(h5_left=100)), 3)
        self.assertEqual(self.ran, [])
        self.assertEqual(gq.ledger_rows(self.ledger), [])

    def test_unknown_quota_runs_without_ledger(self):
        self.assertEqual(self.run_job(None), 3)  # OPS-125: a batch kind does not start without a quota answer
        self.assertEqual(self.ran, [])
        rc = gq.run_locked(["job"], "work", "glm-overdue", 1000, 0, False, lambda: None, lambda: TUE_NIGHT,
                           lock_path=self.lock, wait_s=5.0, ledger=self.ledger,
                           call=lambda cmd: self.ran.append(cmd) or 0)
        self.assertEqual(rc, 0)  # an interactive kind still runs with the note
        self.assertEqual(self.ran, [["job"]])
        self.assertEqual(gq.ledger_rows(self.ledger), [])

    def test_busy_lock_waits_then_gives_up(self):
        import subprocess
        holder = subprocess.Popen([sys.executable, "-I", "-c",
                                   "import fcntl, sys, time\nf = open(sys.argv[1], 'a+')\n"
                                   "fcntl.flock(f, fcntl.LOCK_EX)\nf.write('pid holder\\n'); f.flush()\n"
                                   "print('held', flush=True)\ntime.sleep(30)\n", str(self.lock)],
                                  stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(holder.stdout.readline().strip(), "held")
            self.assertEqual(self.run_job(quota(), wait_s=0.2), 3)
            self.assertEqual(self.ran, [])
        finally:
            holder.kill()
            holder.wait()
        self.assertEqual(self.run_job(quota()), 0)  # the lock of a dead process is free
        self.assertIn("pr-o/r#1", self.lock.read_text())


class KeepBytesTest(unittest.TestCase):
    def test_reorder_put_back_real_edit_kept(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "settings.json"
            before = b'{"a": 1, "b": [2]}'
            p.write_bytes(b'{"b": [2], "a": 1}')
            self.assertTrue(h.keep_bytes(p, before))
            self.assertEqual(p.read_bytes(), before)
            p.write_bytes(b'{"a": 1, "b": [3]}')
            self.assertFalse(h.keep_bytes(p, before))
            self.assertEqual(p.read_bytes(), b'{"a": 1, "b": [3]}')
            self.assertFalse(h.keep_bytes(p, None))


class KeyTest(unittest.TestCase):
    def test_env_then_dotenv(self):
        self.assertEqual(gq.read_key({"ZAI_API_KEY": " k "}, helper=None, host=Path("/nope")), "k")
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / ".continue").mkdir()
            (Path(d) / ".continue" / ".env").write_text('ZAI_API_KEY="b"\nZAI_CODING_API_KEY=a\n')
            self.assertEqual(gq.read_key({}, helper=None, host=Path(d)), "a")
            self.assertEqual(gq.read_key({}, helper=None, host=Path(d) / "none"), "")


if __name__ == "__main__":
    os.environ.pop("ZAI_API_KEY", None)
    unittest.main(verbosity=1)
