#!/usr/bin/env python3
"""glm-headroom and glm-code live in the repository (OPS-126) and keep the Z.AI key out of headroom.

glm-headroom only starts glm-proxy :8792 (the old headroom instance :8788 is gone) and prints the base URL for the
key probe; glm-code refuses GLM_CODE_BASE_URL pointing at headroom :8787 (that was the leak).
"""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parents[1]
HEADROOM = ROOT / "infra" / "glm-proxy" / "glm-headroom.sh"
GLM_CODE = TOOLS / "glm_code.sh"
DIRECT = "https://api.z.ai/api/anthropic"
PROXY = "http://127.0.0.1:8792"


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.bin = self.home / "bin"
        self.bin.mkdir(parents=True)
        self.env = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "LANG": "en_US.UTF-8"}

    def tearDown(self):
        self.tmp.cleanup()

    def stub(self, name, body):
        p = self.bin / name
        p.write_text("#!/bin/sh\n" + body + "\n")
        p.chmod(0o755)
        return p


class GlmHeadroomTest(Base):
    def run_script(self):
        return subprocess.run(["bash", str(HEADROOM)], env=self.env, capture_output=True, text=True, timeout=20)

    def test_starts_glm_proxy_and_not_headroom(self):
        (self.home / ".local/bin").mkdir(parents=True)
        (self.home / ".local/bin/glm-proxy.mjs").write_text("// proxy\n")
        self.stub("node", 'touch "$HOME/proxy.started"')
        self.stub("curl", '[ -f "$HOME/proxy.started" ] && exit 0; exit 1')
        self.stub("headroom", 'touch "$HOME/headroom.ran"; exit 99')
        if not (Path("/usr/bin/nohup")).exists():
            self.skipTest("nohup not available")
        r = self.run_script()
        self.assertEqual((r.returncode, r.stdout.strip()), (1, PROXY), r.stderr)
        self.assertTrue((self.home / "proxy.started").exists())
        self.assertFalse((self.home / "headroom.ran").exists())

    def test_direct_when_proxy_cannot_start(self):
        self.stub("curl", "exit 1")
        r = self.run_script()
        self.assertEqual((r.returncode, r.stdout.strip()), (2, DIRECT), r.stderr)


class GlmCodeTest(Base):
    def run_script(self, extra_env):
        env = dict(self.env, **extra_env)
        return subprocess.run(["bash", str(GLM_CODE)], env=env, capture_output=True, text=True, timeout=20)

    def test_headroom_base_url_is_refused(self):
        bindir = self.home / ".local/bin"
        bindir.mkdir(parents=True)
        (bindir / "glm-headroom").write_text(f"#!/bin/sh\necho {DIRECT}\nexit 2\n")
        (bindir / "glm-headroom").chmod(0o755)
        self.stub("claude", 'echo "BASE=$ANTHROPIC_BASE_URL"')
        self.stub("curl", 'echo \'{"type":"message"}\'')
        r = self.run_script({"GLM_CODE_BASE_URL": "http://127.0.0.1:8787",
                             "ANTHROPIC_AUTH_TOKEN": "sk-ant-test-placeholder"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("не беру — ключ Z.AI не должен входить в headroom", r.stderr)
        self.assertIn(f"BASE={DIRECT}", r.stdout)
        self.assertNotIn(":8787", r.stdout)

    def test_mcp_output_and_compact_window_are_bounded(self):
        """SE-232: an unlimited hub answer refilled the window; compact at the window ceiling thrashed."""
        self.stub("claude", 'echo "MCP=$MAX_MCP_OUTPUT_TOKENS COMPACT=$CLAUDE_CODE_AUTO_COMPACT_WINDOW"')
        self.stub("curl", 'echo \'{"type":"message"}\'')
        r = self.run_script({"ANTHROPIC_AUTH_TOKEN": "test-token"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("MCP=12000 COMPACT=160000", r.stdout)
        r = self.run_script({"ANTHROPIC_AUTH_TOKEN": "test-token", "MAX_MCP_OUTPUT_TOKENS": "8000",
                             "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "200000"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("MCP=8000 COMPACT=200000", r.stdout)


if __name__ == "__main__":
    unittest.main()
