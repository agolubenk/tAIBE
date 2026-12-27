"""install.sh with a fake launchctl and a temporary HOME: the wait for the old job after bootout, the bootstrap retry
(37 «Operation already in progress», 03.12), the check that the job is loaded, the file .repo of the snapshot; and
treestate.repo_root. The real launchctl is never called: LOCAL_LEAVES_LAUNCHCTL points to the fake.

Run: python3 -I infra/local-leaves/test_install.py
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import treestate  # noqa: E402

INSTALL = os.path.join(HERE, "install.sh")
LABEL = "com.taibe.local-leaves"
FAKE = r"""#!/bin/bash
d="$FAKE_DIR"
echo "$*" >> "$d/calls"
case "$1" in
  bootout) exit 0 ;;
  print)
    if [ -f "$d/loaded" ]; then
      [ -n "${FAKE_LOST:-}" ] && exit 113
      exit 0
    fi
    n=$(cat "$d/print_n" 2>/dev/null || echo 0); echo $((n + 1)) > "$d/print_n"
    [ "$n" -lt "${FAKE_OLD_PRINTS:-0}" ] && exit 0
    exit 113 ;;
  bootstrap)
    n=$(cat "$d/boot_n" 2>/dev/null || echo 0); echo $((n + 1)) > "$d/boot_n"
    if [ "$n" -lt "${FAKE_BOOT_FAILS:-0}" ]; then
      echo "Bootstrap failed: 37: Operation already in progress" >&2
      exit 37
    fi
    touch "$d/loaded"; exit 0 ;;
esac
exit 64
"""


def git(*args):
    return subprocess.run(["git", "-C", HERE, *args], capture_output=True, text=True, check=True).stdout.strip()


class InstallTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.home = os.path.join(self.tmp, "home")
        self.fake_dir = os.path.join(self.tmp, "fake")
        os.makedirs(self.home)
        os.makedirs(self.fake_dir)
        self.fake = os.path.join(self.tmp, "launchctl")
        with open(self.fake, "w", encoding="utf-8") as fh:
            fh.write(FAKE)
        os.chmod(self.fake, 0o755)
        self.sha = git("rev-parse", "HEAD^{commit}")
        self.main = os.path.dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir"))
        self.domain = f"gui/{os.getuid()}"
        self.plist = os.path.join(self.home, "Library", "LaunchAgents", LABEL + ".plist")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def install(self, *args, **fake_env):
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": self.home, "FAKE_DIR": self.fake_dir,
               "LOCAL_LEAVES_LAUNCHCTL": self.fake, "LOCAL_LEAVES_POLL_S": "0", **fake_env}
        r = subprocess.run(["bash", INSTALL, *args], capture_output=True, text=True, env=env, timeout=120)
        return r.returncode, r.stdout, r.stderr

    def calls(self):
        try:
            with open(os.path.join(self.fake_dir, "calls"), encoding="utf-8") as fh:
                return [line.split(" ")[0] for line in fh.read().splitlines()]
        except OSError:
            return []

    def test_waits_for_the_old_job_then_loads(self):
        rc, out, err = self.install("HEAD", FAKE_OLD_PRINTS="2")
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.calls(), ["bootout", "print", "print", "print", "bootstrap", "print"])
        self.assertIn(f"installed {LABEL} at {self.sha[:9]}", out)
        dest = os.path.join(self.home, ".local", "share", "taibe", "local-leaves", self.sha)
        self.assertTrue(os.path.isfile(os.path.join(dest, "infra", "local-leaves", "dispatch.py")))
        with open(os.path.join(dest, ".repo"), encoding="utf-8") as fh:
            self.assertEqual(fh.read(), self.main + "\n")
        self.assertEqual(treestate.repo_root(env={}, here=os.path.join(dest, "infra", "local-leaves")), self.main)
        with open(self.plist, encoding="utf-8") as fh:
            plist = fh.read()
        self.assertIn(f"<key>LOCAL_LEAVES_REPO</key><string>{self.main}</string>", plist)
        self.assertIn(f"<string>{dest}/infra/local-leaves/dispatch.py</string><string>serve</string>", plist)
        self.assertNotIn("caffeinate", plist)

    def test_bootstrap_37_is_retried(self):
        rc, _, err = self.install("HEAD", FAKE_BOOT_FAILS="2")
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.calls(), ["bootout", "print", "bootstrap", "bootstrap", "bootstrap", "print"])
        self.assertIn("37: Operation already in progress", err)

    def test_bootstrap_never_loads_fails_loud(self):
        rc, out, err = self.install("HEAD", FAKE_BOOT_FAILS="99")
        self.assertEqual(rc, 1)
        self.assertEqual(self.calls().count("bootstrap"), 10)
        self.assertIn("is not loaded, the dispatcher does not run", err)
        self.assertNotIn("installed", out)

    def test_old_job_never_goes_no_bootstrap(self):
        rc, _, err = self.install("HEAD", FAKE_OLD_PRINTS="999")
        self.assertEqual(rc, 1)
        self.assertNotIn("bootstrap", self.calls())
        self.assertIn("is still in launchd after bootout", err)

    def test_job_missing_after_bootstrap_fails_loud(self):
        rc, out, err = self.install("HEAD", FAKE_LOST="1")
        self.assertEqual(rc, 1)
        self.assertIn("is not in launchd after bootstrap", err)
        self.assertNotIn("installed", out)

    def test_uninstall(self):
        os.makedirs(os.path.dirname(self.plist))
        with open(self.plist, "w", encoding="utf-8") as fh:
            fh.write("x")
        rc, out, _ = self.install("--uninstall")
        self.assertEqual((rc, self.calls()), (0, ["bootout"]))
        self.assertFalse(os.path.exists(self.plist))
        self.assertIn(f"removed {LABEL}", out)


class RepoRootTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.here = os.path.join(self.tmp, "snap", "infra", "local-leaves")
        os.makedirs(self.here)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_env_wins(self):
        with open(os.path.join(self.tmp, "snap", ".repo"), "w", encoding="utf-8") as fh:
            fh.write("/from/file\n")
        self.assertEqual(treestate.repo_root(env={"LOCAL_LEAVES_REPO": "/from/env"}, here=self.here), "/from/env")
        self.assertEqual(treestate.repo_root(env={"LOCAL_LEAVES_REPO": ""}, here=self.here), "/from/file")

    def test_no_file_or_empty_file_is_the_checkout(self):
        root = os.path.realpath(os.path.join(self.tmp, "snap"))
        self.assertEqual(treestate.repo_root(env={}, here=self.here), root)
        with open(os.path.join(self.tmp, "snap", ".repo"), "w", encoding="utf-8") as fh:
            fh.write("  \n")
        self.assertEqual(treestate.repo_root(env={}, here=self.here), root)


if __name__ == "__main__":
    unittest.main()
