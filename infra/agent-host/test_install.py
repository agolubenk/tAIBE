"""agent-host install.sh: rendered units for both profiles, rootless install into a temporary root, --check.

Run: python3 -I infra/agent-host/test_install.py
With AGENT_HOST_DOCKER_TEST=1 and docker available it also runs --dry-run and the rootless install inside a
debian:bookworm container (the package the README promises).
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
INSTALL = os.path.join(HERE, "install.sh")

PROFILES = {
    "4g": ["MemoryHigh=2.8G", "MemoryMax=3.2G", "MemorySwapMax=512M", "CPUQuota=150%", "TasksMax=2048"],
    "8g": ["MemoryHigh=6G", "MemoryMax=6.8G", "MemorySwapMax=1G", "CPUQuota=300%", "TasksMax=4096"],
}


def run(args, env=None):
    full_env = dict(os.environ)
    if env:
        full_env.update(env)
    return subprocess.run(["bash", INSTALL, *args], capture_output=True, text=True, env=full_env)


class AgentHostTest(unittest.TestCase):
    def test_dry_run_renders_profiles(self):
        for profile, lines in PROFILES.items():
            r = run(["--dry-run", "--profile", profile])
            self.assertEqual(r.returncode, 0, r.stderr)
            for line in lines:
                self.assertIn(line, r.stdout, f"{profile}: missing {line}")
            self.assertIn("AB_PTY_HOST=wg0", r.stdout)
            self.assertIn("User=agents", r.stdout)
            self.assertIn("Slice=agents.slice", r.stdout)
            self.assertIn("OOMScoreAdjust=-500", r.stdout)
            self.assertIn("oom_score_adj", r.stdout)

    def test_dry_run_never_mentions_docker_socket_access(self):
        r = run(["--dry-run"])
        self.assertEqual(r.returncode, 0, r.stderr)
        for line in r.stdout.splitlines():
            if "docker" in line:
                self.assertIn("must not reach the host's docker.sock", line)

    def test_unknown_profile_and_argument(self):
        self.assertEqual(run(["--dry-run", "--profile", "16g"]).returncode, 2)
        self.assertEqual(run(["--bogus"]).returncode, 2)

    def test_rootless_install_and_check(self):
        root = tempfile.mkdtemp()
        try:
            env = {"AGENT_HOST_ROOT": root}
            r = run(["--profile", "8g"], env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            units = os.path.join(root, "etc", "systemd", "system")
            with open(os.path.join(units, "ab-pty.service"), encoding="utf-8") as fh:
                unit = fh.read()
            self.assertIn("Environment=AB_PTY_HOST=wg0", unit)
            self.assertIn("Environment=AB_PTY_JWT_SECRET_FILE=/etc/ab-pty/jwt-secret", unit)
            self.assertIn("Environment=AB_PTY_TMUX=1", unit)
            with open(os.path.join(units, "agents.slice"), encoding="utf-8") as fh:
                self.assertIn("MemoryMax=6.8G", fh.read())
            secret = os.path.join(root, "etc", "ab-pty", "jwt-secret")
            self.assertTrue(os.path.isfile(secret))
            self.assertGreaterEqual(len(open(secret, encoding="utf-8").read().strip()), 64)
            self.assertNotIn("admin", open(secret, encoding="utf-8").read())
            self.assertTrue(os.path.isfile(os.path.join(root, "etc", "profile.d", "agents-oom.sh")))

            c = run(["--check"], env=env)
            self.assertEqual(c.returncode, 0, c.stdout + c.stderr)
            self.assertIn("agent-host: ok", c.stdout)

            # A unit without wg0 is reported.
            with open(os.path.join(units, "ab-pty.service"), "w", encoding="utf-8") as fh:
                fh.write("[Service]\nExecStart=/usr/local/bin/ab-pty\n")
            c = run(["--check"], env=env)
            self.assertNotEqual(c.returncode, 0)

            u = run(["--uninstall"], env=env)
            self.assertEqual(u.returncode, 0, u.stderr)
            self.assertFalse(os.path.exists(os.path.join(units, "ab-pty.service")))
            self.assertTrue(os.path.isfile(secret))
        finally:
            shutil.rmtree(root, ignore_errors=True)

    @unittest.skipUnless(os.environ.get("AGENT_HOST_DOCKER_TEST") == "1", "docker test not enabled")
    def test_container_dry_run_and_rootless_install(self):
        if not shutil.which("docker"):
            self.skipTest("docker not installed")
        repo = os.path.abspath(os.path.join(HERE, "..", ".."))
        script = (
            "set -eu; "
            "apt-get update -qq >/dev/null 2>&1; "
            "bash /repo/infra/agent-host/install.sh --dry-run --profile 4g | grep -q 'MemoryHigh=2.8G'; "
            "AGENT_HOST_ROOT=/tmp/root bash /repo/infra/agent-host/install.sh --profile 8g >/dev/null; "
            "AGENT_HOST_ROOT=/tmp/root bash /repo/infra/agent-host/install.sh --check; "
            "test -f /tmp/root/etc/systemd/system/ab-pty.service"
        )
        r = subprocess.run(
            ["docker", "run", "--rm", "-v", f"{repo}:/repo", "-w", "/repo", "debian:bookworm", "bash", "-c", script],
            capture_output=True, text=True, timeout=300,
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("agent-host: ok", r.stdout)


if __name__ == "__main__":
    unittest.main()
