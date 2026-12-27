#!/usr/bin/env python3
"""sandbox.py on a temporary git repository: export, strict and recount apply, changed files, take.

The docker gate test runs only with LOCAL_LEAVES_DOCKER_TEST=1 (it needs docker; the gate image is built once by ensure_image).
Run: python3 -I infra/local-leaves/test_sandbox.py
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import sandbox  # noqa: E402

GIT = ["git", "-c", "user.email=t@t", "-c", "user.name=t"]
NEW_FILE = "--- /dev/null\n+++ b/pkg/new.py\n@@ -0,0 +1,2 @@\n+X = 1\n+Y = 2\n"
BAD_COUNT = "--- /dev/null\n+++ b/pkg/new.py\n@@ -0,0 +1,5 @@\n+X = 1\n+Y = 2\n"
CHANGE = "--- a/pkg/a.py\n+++ b/pkg/a.py\n@@ -1,2 +1,2 @@\n A = 1\n-B = 2\n+B = 3\n"


class SandboxTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.repo = os.path.join(self.tmp, "repo")
        os.makedirs(os.path.join(self.repo, "pkg"))
        with open(os.path.join(self.repo, "pkg", "a.py"), "w") as fh:
            fh.write("A = 1\nB = 2\n")
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        subprocess.run(GIT + ["-C", self.repo, "add", "-A"], check=True)
        subprocess.run(GIT + ["-C", self.repo, "commit", "-qm", "base"], check=True)
        self.base = subprocess.run(["git", "-C", self.repo, "rev-parse", "HEAD"], capture_output=True, text=True,
                                   check=True).stdout.strip()
        self.dest = os.path.join(self.tmp, "export")
        self.real_gate = sandbox.gate

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def diff_file(self, text):
        path = os.path.join(self.tmp, "leaf.diff")
        with open(path, "w") as fh:
            fh.write(text)
        return path

    def test_export_has_base_files_and_clean_status(self):
        sandbox.export(self.repo, self.base, self.dest)
        with open(os.path.join(self.dest, "pkg", "a.py")) as fh:
            self.assertEqual(fh.read(), "A = 1\nB = 2\n")
        self.assertEqual(sandbox.changed(self.dest), [])

    def test_export_unknown_base_raises(self):
        with self.assertRaises(sandbox.SandboxError):
            sandbox.export(self.repo, "0" * 40, self.dest)

    def test_apply_strict_new_and_changed_file(self):
        sandbox.export(self.repo, self.base, self.dest)
        self.assertEqual(sandbox.apply(self.dest, self.diff_file(NEW_FILE + CHANGE)), ("strict", ""))
        self.assertEqual(sandbox.changed(self.dest), ["pkg/a.py", "pkg/new.py"])

    def test_apply_recount_fixes_a_wrong_hunk_count(self):
        sandbox.export(self.repo, self.base, self.dest)
        self.assertEqual(sandbox.apply(self.dest, self.diff_file(BAD_COUNT)), ("recount", ""))

    def test_apply_failure_returns_the_git_error(self):
        sandbox.export(self.repo, self.base, self.dest)
        mode, err = sandbox.apply(self.dest, self.diff_file(CHANGE.replace("B = 2", "B = 9")))
        self.assertIsNone(mode)
        self.assertIn("pkg/a.py", err)

    def test_check_reports_an_extra_file_before_the_gate(self):
        work = os.path.join(self.tmp, "work")
        os.makedirs(work)
        res = sandbox.check(self.repo, self.base, NEW_FILE + CHANGE, ["pkg/new.py"], "false", work)
        self.assertEqual(res, {"step": "extra_file", "apply": "strict", "extra": ["pkg/a.py"]})

    def test_check_files_extra_and_escape_before_any_write(self):
        work = os.path.join(self.tmp, "work")
        os.makedirs(work)
        self.assertEqual(sandbox.check_files(self.repo, self.base, {"pkg/z.py": "Z\n"}, ["pkg/x.py"], "false", work),
                         {"step": "extra_file", "extra": ["pkg/z.py"]})
        self.assertFalse(os.path.exists(os.path.join(work, "export")))

    def test_check_files_makes_the_diff_of_new_and_changed_files(self):
        work = os.path.join(self.tmp, "work")
        os.makedirs(work)
        sandbox.gate = lambda dest, cmd, timeout_s=600: (0, "ok\n")
        try:
            res = sandbox.check_files(self.repo, self.base, {"pkg/a.py": "A = 1\nB = 3\n", "pkg/new.py": "X = 1\n"},
                                      ["pkg/a.py", "pkg/new.py"], "true", work)
        finally:
            sandbox.gate = self.real_gate
        self.assertEqual((res["step"], res["files"]), ("gate_ok", ["pkg/a.py", "pkg/new.py"]))
        self.assertIn("-B = 2\n+B = 3\n", res["diff"])
        self.assertIn("+++ b/pkg/new.py\n@@ -0,0 +1 @@\n+X = 1\n", res["diff"])

    def test_take_copies_only_listed_files_and_refuses_escape(self):
        sandbox.export(self.repo, self.base, self.dest)
        sandbox.apply(self.dest, self.diff_file(NEW_FILE))
        wt = os.path.join(self.tmp, "wt")
        os.makedirs(wt)
        self.assertEqual(sandbox.take(self.dest, ["pkg/new.py"], wt), ["pkg/new.py"])
        with open(os.path.join(wt, "pkg", "new.py")) as fh:
            self.assertEqual(fh.read(), "X = 1\nY = 2\n")
        self.assertFalse(os.path.exists(os.path.join(wt, "pkg", "a.py")))
        with self.assertRaises(sandbox.SandboxError):
            sandbox.take(self.dest, ["../outside.py"], wt)

    @unittest.skipUnless(os.environ.get("LOCAL_LEAVES_DOCKER_TEST") == "1", "docker probe test is opt-in")
    def test_probe_confirms_only_a_defect_line(self):
        sandbox.ensure_image()
        sandbox.export(self.repo, self.base, self.dest)
        self.assertEqual(sandbox.probe(self.dest, "import a\nprint('DEFECT' if a.B == 2 else 'OK')", "pkg", "p1")[0],
                         True)
        self.assertEqual(sandbox.probe(self.dest, "import a\nprint('DEFECT' if a.B == 3 else 'OK')", "pkg", "p2")[0],
                         False)
        self.assertEqual(sandbox.probe(self.dest, "import nothing_here\nprint('DEFECT')", "pkg", "p3")[0], False)
        # OPS-114: the repository root is on sys.path too, so the package form of the import works.
        self.assertEqual(sandbox.probe(self.dest, "import pkg.a as a\nprint('DEFECT' if a.B == 2 else 'OK')", "pkg",
                                       "p4")[0], True)

    def test_probe_that_turns_its_crash_into_a_defect_does_not_run(self):
        # OPS-114 (measurement 03.12): `except Exception: print("DEFECT")` confirmed a defect on correct code. The
        # refusal comes before docker: no container, no probe file.
        code = "try:\n    import nothing_here\nexcept Exception:\n    print('DEFECT')\n"
        self.assertEqual(sandbox.probe(self.dest, code, "pkg", "p5"),
                         (False, "[probe refused: a broad except prints DEFECT]"))
        self.assertFalse(os.path.exists(os.path.join(self.dest, ".probes", "p5.py")))

    @unittest.skipUnless(os.environ.get("LOCAL_LEAVES_DOCKER_TEST") == "1", "docker gate test is opt-in")
    def test_gate_runs_without_network_and_read_only(self):
        sandbox.ensure_image()
        sandbox.export(self.repo, self.base, self.dest)
        rc, log = sandbox.gate(self.dest, "python3 -c 'import pkg.a as a; print(a.B)'", 120)
        self.assertEqual((rc, log.strip()), (0, "2"))
        rc, _ = sandbox.gate(self.dest, "touch pkg/x.py", 120)
        self.assertNotEqual(rc, 0)
        rc, _ = sandbox.gate(self.dest, "python3 -c \"import urllib.request as u; u.urlopen('http://1.1.1.1', "
                                        "timeout=5)\"", 120)
        self.assertNotEqual(rc, 0)

    @unittest.skipUnless(os.environ.get("LOCAL_LEAVES_DOCKER_TEST") == "1", "docker gate test is opt-in")
    def test_gate_timeout_leaves_no_container_and_the_image_has_git(self):
        sandbox.ensure_image()
        sandbox.export(self.repo, self.base, self.dest)
        rc, log = sandbox.gate(self.dest, "trap '' TERM; sleep 60", 2)
        self.assertIn(rc, (124, 137))
        self.assertIn("[", log.splitlines()[-1])
        left = subprocess.run(["docker", "ps", "-q", "--filter", f"ancestor={sandbox.IMAGE}"], capture_output=True,
                              text=True).stdout.strip()
        self.assertEqual(left, "")
        self.assertEqual(sandbox.gate(self.dest, "git --version", 60)[0], 0)

    def test_needs_ts_by_command(self):
        # OPS-111: TS-лист идёт образом с node, Python-лист — прежним
        for cmd in ("cd boards && pnpm typecheck", "cd boards/apps/api && pnpm exec vitest run x.test.ts",
                    "npx vitest run", "pnpm --filter @kaneo/api typecheck", "node script.ts"):
            self.assertTrue(sandbox.needs_ts(cmd), cmd)
        for cmd in ("python3 -I -m unittest discover -s eval/nerve", "git --version", "true"):
            self.assertFalse(sandbox.needs_ts(cmd), cmd)

    @unittest.skipUnless(os.environ.get("LOCAL_LEAVES_DOCKER_TEST") == "1", "docker gate test is opt-in")
    def test_ts_gate_runs_vitest_without_network(self):
        """OPS-111: витрина — образ с node и node_modules досок, vitest одного файла в контейнере без сети."""
        work = tempfile.mkdtemp(prefix="ll-ts-")
        try:
            dest = os.path.join(work, "export")
            sandbox.export(sandbox.os.getcwd(), "HEAD", dest)
            rc, log = sandbox.gate(dest, "cd boards/apps/api && pnpm exec vitest run ../../tests/api/client-ip.test.ts", 240)
            self.assertEqual(rc, 0, log[-500:])
            self.assertIn("passed", log)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    @unittest.skipUnless(os.environ.get("LOCAL_LEAVES_DOCKER_TEST") == "1", "docker gate test is opt-in")
    def test_a_docker_failure_is_a_sandbox_error_not_a_red_gate(self):
        saved = sandbox.IMAGE
        sandbox.IMAGE = "--no-such-flag-for-docker"
        try:
            with self.assertRaises(sandbox.SandboxError):
                sandbox.gate(self.dest, "true", 30)
        finally:
            sandbox.IMAGE = saved


if __name__ == '__main__':
    unittest.main()
