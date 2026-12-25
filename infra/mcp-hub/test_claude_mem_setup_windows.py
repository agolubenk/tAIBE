"""claude-mem-setup-windows: merge watcher/settings and write Windows startup wrappers."""
import importlib.util
import json
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "claude-mem-setup-windows.py")


def load_module():
    spec = importlib.util.spec_from_file_location("claude_mem_setup_windows", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class WindowsSetup(unittest.TestCase):
    def setUp(self):
        self.mod = load_module()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def test_merge_transcript_watch_keeps_existing_watch(self):
        existing = {
            "version": 1,
            "schemas": {"grok-bot": {"name": "grok-bot", "events": []}},
            "watches": [{"name": "grok-bot", "schema": "grok-bot", "path": "/x"}],
        }
        template = {
            "version": 1,
            "schemas": {"codex": {"name": "codex", "events": []}},
            "watches": [{"name": "codex", "schema": "codex", "path": "~/.codex/sessions/**/*.jsonl"}],
            "stateFile": "~/.claude-mem/transcript-watch-state.json",
        }
        merged = self.mod.merge_transcript_watch(existing, template)
        self.assertIn("grok-bot", merged["schemas"])
        self.assertIn("codex", merged["schemas"])
        self.assertEqual([w["name"] for w in merged["watches"]], ["grok-bot", "codex"])
        self.assertEqual(merged["watches"][0]["path"], "/x")

    def test_install_writes_files_and_startup_wrappers(self):
        home = os.path.join(self.tmp.name, "user")
        appdata = os.path.join(home, "AppData", "Roaming")
        result = self.mod.install(home=home, appdata=appdata, source_dir=HERE)

        watch = json.load(open(os.path.join(home, ".claude-mem", "transcript-watch.json"), encoding="utf-8"))
        self.assertEqual({w["name"] for w in watch["watches"]}, {"codex", "copilot-cli"})
        settings = json.load(open(os.path.join(home, ".claude-mem", "settings.json"), encoding="utf-8"))
        self.assertEqual(settings["CLAUDE_MEM_CODEX_TRANSCRIPT_INGESTION"], "true")

        startup = os.path.join(appdata, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
        bridge = open(os.path.join(startup, "claude-mem-capture-bridge.cmd"), encoding="utf-8").read()
        self.assertIn("claude-mem-capture-bridge.py", bridge)
        self.assertIn("--interval 30", bridge)
        self.assertTrue(os.path.exists(result["watchdog"]))


if __name__ == "__main__":
    unittest.main()
