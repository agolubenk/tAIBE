"""TB-169 (S23-3): runner of the R-074 rules — switch file, baseline, findings. Tests of the contract (spec of leaves
v0.6: Claude writes the tests, the model writes the code). Run: python3 -I infra/checks/test_r074.py"""
import contextlib
import hashlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common  # noqa: E402
import r074 as m  # noqa: E402
import r074_rules  # noqa: E402

API = "boards/apps/api/src/label/controllers/x.ts"
BOT = "infra/owner-queue-bot/bot.mjs"
API_TEXT = "const a = process.env.A;\nconst [t] = await db.select().from(t);\n"
BOT_TEXT = "tg.call('sendMessage', { text });\n"


def fp(rule, path, line_text):
    norm = " ".join(line_text.split())
    return hashlib.sha256(f"{rule}\0{path}\0{norm}".encode("utf-8")).hexdigest()[:16]


class R074Test(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.write(API, API_TEXT)
        self.write(BOT, BOT_TEXT)
        self.write("boards/apps/api/src/x.test.ts", "process.env.X;\n")
        self.write("boards/apps/api/src/config/index.ts", "export const a = process.env.A;\n")
        self.files = [API, "boards/apps/api/src/x.test.ts", "boards/apps/api/src/config/index.ts", BOT]

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def write(self, rel, text):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)

    def test_constants(self):
        self.assertEqual((m.CHECK, m.SWITCH, m.BASELINE, m.LEVEL),
                         ("r074", "infra/checks/r074-rules.json", "infra/checks/r074-baseline.json", "warning"))

    def test_fingerprint(self):
        self.assertEqual(m.fingerprint("env-config", API, "  const a =  process.env.A;\t"),
                         fp("env-config", API, "const a = process.env.A;"))
        self.assertEqual(len(m.fingerprint("env-config", API, "x")), 16)
        self.assertNotEqual(m.fingerprint("env-config", API, "x"), m.fingerprint("drizzle-limit", API, "x"))
        self.assertNotEqual(m.fingerprint("env-config", API, "x"), m.fingerprint("env-config", BOT, "x"))

    def test_load_switch(self):
        self.assertEqual(m.load_switch(self.root), list(r074_rules.RULES))
        self.write(m.SWITCH, json.dumps({"env-config": False, "telegram-parse-mode": True}))
        self.assertEqual(m.load_switch(self.root), ["drizzle-limit", "telegram-parse-mode"])
        self.write(m.SWITCH, json.dumps({"env-config": 0, "drizzle-limit": None}))
        self.assertEqual(m.load_switch(self.root), list(r074_rules.RULES))
        for bad in ("{not json", "[false]", "\"x\""):
            self.write(m.SWITCH, bad)
            self.assertEqual(m.load_switch(self.root), list(r074_rules.RULES), bad)

    def test_load_baseline(self):
        self.assertEqual(m.load_baseline(self.root), set())
        self.write(m.BASELINE, json.dumps({"version": 1, "fingerprints": ["a", "b", "a"]}))
        self.assertEqual(m.load_baseline(self.root), {"a", "b"})
        for bad in ("{not json", "[\"a\"]", json.dumps({"fingerprints": "a"}), json.dumps({"version": 1})):
            self.write(m.BASELINE, bad)
            self.assertEqual(m.load_baseline(self.root), set(), bad)

    def test_scan_order_scope_and_fingerprints(self):
        got = m.scan(self.root, self.files, common.read_text, list(r074_rules.RULES))
        self.assertEqual(got, [
            ("drizzle-limit", API, 2, "Drizzle select without .limit()",
             fp("drizzle-limit", API, "const [t] = await db.select().from(t);")),
            ("env-config", API, 1, "process.env outside the config module",
             fp("env-config", API, "const a = process.env.A;")),
            ("telegram-parse-mode", BOT, 1, "Telegram sendMessage without parse_mode",
             fp("telegram-parse-mode", BOT, "tg.call('sendMessage', { text });")),
        ])

    def test_scan_skips_a_file_without_text(self):
        got = m.scan(self.root, self.files, lambda root, path: None, list(r074_rules.RULES))
        self.assertEqual(got, [])

    def test_run_findings(self):
        got = m.run(self.root, self.files, common.read_text)
        self.assertEqual([(f.check, f.level, f.path, f.line, f.message) for f in got], [
            ("r074", "warning", API, 2, "drizzle-limit: Drizzle select without .limit()"),
            ("r074", "warning", API, 1, "env-config: process.env outside the config module"),
            ("r074", "warning", BOT, 1, "telegram-parse-mode: Telegram sendMessage without parse_mode"),
        ])
        self.assertIsInstance(got[0], common.Finding)

    def test_baseline_hides_old_hits_and_a_new_hit_shows(self):
        self.write(m.BASELINE, json.dumps({"version": 1, "fingerprints": [
            fp("env-config", API, "const a = process.env.A;"),
            fp("drizzle-limit", API, "const [t] = await db.select().from(t);"),
            fp("telegram-parse-mode", BOT, "tg.call('sendMessage', { text });")]}))
        self.assertEqual(m.run(self.root, self.files, common.read_text), [])
        self.write(API, "// moved down\n" + API_TEXT + "const b = process.env.B;\n")
        got = m.run(self.root, self.files, common.read_text)
        self.assertEqual([(f.path, f.line, f.message) for f in got],
                         [(API, 4, "env-config: process.env outside the config module")])

    def test_switched_off_rule_does_not_run(self):
        self.write(m.SWITCH, json.dumps({"drizzle-limit": False, "telegram-parse-mode": False}))
        called, real = [], r074_rules.hits
        r074_rules.hits = lambda rule, text: called.append(rule) or real(rule, text)
        try:
            got = m.run(self.root, self.files, common.read_text)
        finally:
            r074_rules.hits = real
        self.assertEqual(set(called), {"env-config"})
        self.assertEqual([f.message for f in got], ["env-config: process.env outside the config module"])

    def test_write_baseline(self):
        self.write(m.BASELINE, json.dumps({"version": 1, "fingerprints": ["old"]}))
        self.write(m.SWITCH, json.dumps({"telegram-parse-mode": False}))
        n = m.write_baseline(self.root, self.files, common.read_text)
        want = sorted([fp("env-config", API, "const a = process.env.A;"),
                       fp("drizzle-limit", API, "const [t] = await db.select().from(t);")])
        self.assertEqual(n, 2)
        with open(os.path.join(self.root, m.BASELINE), encoding="utf-8") as fh:
            self.assertEqual(fh.read(), json.dumps({"version": 1, "fingerprints": want}, indent=1) + "\n")
        self.write(m.SWITCH, "{}")
        self.assertEqual([f.message for f in m.run(self.root, self.files, common.read_text)],
                         ["telegram-parse-mode: Telegram sendMessage without parse_mode"])

    def test_write_baseline_without_repeats(self):
        self.write(API, "const a = process.env.A;\nconst a = process.env.A;\n")
        self.assertEqual(m.write_baseline(self.root, [API], common.read_text), 1)

    def _main(self, argv):
        saved = (m.common.ROOT, m.common.git_files)
        m.common.ROOT, m.common.git_files = self.root, lambda root, base=None: list(self.files)
        out, err = io.StringIO(), io.StringIO()
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = m.main(argv)
        finally:
            m.common.ROOT, m.common.git_files = saved
        return rc, out.getvalue(), err.getvalue()

    def test_main_report(self):
        rc, out, _ = self._main([])
        self.assertEqual(rc, 0)
        self.assertEqual(out, f"warning {API}:2 drizzle-limit: Drizzle select without .limit()\n"
                         f"warning {API}:1 env-config: process.env outside the config module\n"
                         f"warning {BOT}:1 telegram-parse-mode: Telegram sendMessage without parse_mode\n")

    def test_main_write_baseline(self):
        rc, out, _ = self._main(["--write-baseline"])
        self.assertEqual((rc, out), (0, "r074 baseline: 3 fingerprints\n"))
        self.assertTrue(os.path.isfile(os.path.join(self.root, m.BASELINE)))
        self.assertEqual(self._main([])[1], "")

    def test_main_usage(self):
        rc, out, err = self._main(["--nope"])
        self.assertEqual((rc, out), (2, ""))
        self.assertIn("usage: r074.py [--write-baseline]", err)


if __name__ == "__main__":
    unittest.main()
