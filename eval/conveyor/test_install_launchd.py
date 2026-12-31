"""install-launchd.sh on a fake launchctl and a temp HOME: the merge-train service is opt-in."""
import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "install-launchd.sh")
CONVEYOR = "com.taibe.conveyor"
MERGE_TRAIN = "com.taibe.conveyor.merge-train"


class InstallLaunchdTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="install-launchd-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "home")
        bin_dir = os.path.join(self.tmp, "bin")
        self.calls = os.path.join(self.tmp, "launchctl.log")
        os.makedirs(self.home)
        os.makedirs(bin_dir)
        launchctl = os.path.join(bin_dir, "launchctl")
        with open(launchctl, "w", encoding="utf-8") as fh:
            fh.write('#!/bin/sh\necho "$@" >> "%s"\n' % self.calls)
        os.chmod(launchctl, 0o755)
        script_dir = os.path.join(self.tmp, "conveyor")
        os.makedirs(script_dir)
        self.script = os.path.join(script_dir, "install-launchd.sh")
        shutil.copy(SCRIPT, self.script)
        self.env = dict(os.environ, HOME=self.home,
                        PATH=bin_dir + os.pathsep + os.environ.get("PATH", ""))

    def run_script(self, *args):
        return subprocess.run(["bash", self.script] + list(args),
                              capture_output=True, text=True, env=self.env, timeout=30)

    def plist(self, label):
        return os.path.join(self.home, "Library", "LaunchAgents", label + ".plist")

    def read(self, path):
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_without_parameter_installs_only_conveyor(self):
        res = self.run_script()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue(os.path.exists(self.plist(CONVEYOR)))
        self.assertFalse(os.path.exists(self.plist(MERGE_TRAIN)))
        self.assertIn("bootstrap gui/", self.read(self.calls))

    def test_merge_train_parameter_installs_only_merge_train(self):
        res = self.run_script("merge-train")
        self.assertEqual(res.returncode, 0, res.stderr)
        plist = self.plist(MERGE_TRAIN)
        self.assertTrue(os.path.exists(plist))
        self.assertFalse(os.path.exists(self.plist(CONVEYOR)))
        text = self.read(plist)
        self.assertIn("<string>merge-train</string>", text)
        self.assertIn("<key>StartInterval</key><integer>600</integer>", text)
        self.assertIn("<key>RunAtLoad</key><true/>", text)
        calls = self.read(self.calls)
        self.assertIn("enable gui/%d/%s" % (os.getuid(), MERGE_TRAIN), calls)
        self.assertIn("bootstrap gui/%d %s" % (os.getuid(), plist), calls)

    def test_merge_train_uninstall_removes_only_its_plist(self):
        self.assertEqual(self.run_script("merge-train").returncode, 0)
        res = self.run_script("merge-train", "--uninstall")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertFalse(os.path.exists(self.plist(MERGE_TRAIN)))
        self.assertIn("bootout gui/%d/%s" % (os.getuid(), MERGE_TRAIN), self.read(self.calls))
        self.assertEqual(self.run_script().returncode, 0)
        self.assertTrue(os.path.exists(self.plist(CONVEYOR)))

    def test_conveyor_uninstall_removes_its_plist(self):
        self.assertEqual(self.run_script().returncode, 0)
        res = self.run_script("--uninstall")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertFalse(os.path.exists(self.plist(CONVEYOR)))

    def test_unknown_parameter_is_refused(self):
        res = self.run_script("--bogus")
        self.assertEqual(res.returncode, 2)
        self.assertFalse(os.path.exists(self.plist(CONVEYOR)))
        self.assertFalse(os.path.exists(self.plist(MERGE_TRAIN)))


if __name__ == "__main__":
    unittest.main()
