#!/usr/bin/env python3
"""Tests for eval/tools/glm_tmux.sh — non-stop worker loop in tmux.

Drives the script with a stub binary (GLM_TMUX_GC): the stub logs each run and,
in the poison scenario, writes a fake 400 [1210] transcript tail so the loop
must start a fresh session. Requires tmux; skips otherwise.
"""
import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "glm_tmux.sh"

STUB = """#!/usr/bin/env bash
# stub glm-code for tests: log the run, optionally poison a fresh session
LOG=${GLM_TEST_LOG:?}
PROJ=${GLM_TEST_PROJ:?}
sid=''; flag=0
for a in "$@"; do
  if [ "$flag" = 1 ]; then sid="$a"; flag=0; fi
  case "$a" in --session-id|--resume) flag=1 ;; esac
done
printf 'RUN %s %s\\n' "$sid" "$*" >> "$LOG"
mkdir -p "$PROJ"
f="$PROJ/$sid.jsonl"
if [ -n "$sid" ] && [ "${GLM_TEST_POISON:-0}" = 1 ] && [ ! -f "$f" ]; then
  printf '%s\\n' '{"isApiErrorMessage":true,"text":"API Error: 400 [1210] Invalid API parameter"}' >> "$f"
fi
"""

PROMPT = "Продолжи-работу-тест"


class GlmTmuxLoopTest(unittest.TestCase):
    def setUp(self):
        if shutil.which("tmux") is None:
            self.skipTest("tmux not installed")
        self.tmp = Path(tempfile.mkdtemp(prefix="glm-tmux-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.work = self.tmp / "work dir"  # пробел: проверка экранирования путей
        self.work.mkdir()
        self.cfg = self.tmp / "cfg-home"
        self.log = self.tmp / "runs.log"
        slug = re.sub(r"[^A-Za-z0-9]", "-", str(self.work))
        self.proj = self.cfg / "projects" / slug
        stub = self.tmp / "stub-gc"
        stub.write_text(STUB, encoding="utf-8")
        stub.chmod(0o755)
        self.stub = stub
        self.session = "glm-test-" + re.sub(r"[^a-z0-9]", "", slug[-10:]) + str(int(time.time()))
        self.addCleanup(lambda: subprocess.run(
            ["tmux", "kill-session", "-t", self.session],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False))

    def env(self, poison="0"):
        e = dict(os.environ)
        e.update({
            "GLM_TMUX_GC": str(self.stub),
            "GLM_TMUX_CFG": str(self.cfg),
            "GLM_TMUX_DIR": str(self.work),
            "GLM_TMUX_SESSION": self.session,
            "GLM_TMUX_ATTACH": "0",
            "GLM_TMUX_LOOP": "1",
            "GLM_TMUX_RESTART_DELAY": "0",
            "GLM_TMUX_MAX_RUNS": "3",
            "GLM_TMUX_PROMPT": PROMPT,
            "SHELL": "/bin/false",
            "GLM_TEST_LOG": str(self.log),
            "GLM_TEST_PROJ": str(self.proj),
            "GLM_TEST_POISON": poison,
        })
        e["PATH"] = "/usr/bin:/bin:" + e.get("PATH", "")
        return e

    def launch(self, env):
        r = subprocess.run(["bash", str(SCRIPT), "1"], env=env,
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, msg=r.stderr)
        return r

    def wait_runs(self, n, timeout=30):
        deadline = time.monotonic() + timeout
        lines = []
        while time.monotonic() < deadline:
            if self.log.exists():
                lines = [l for l in self.log.read_text(encoding="utf-8").splitlines() if l]
                if len(lines) >= n:
                    return lines
            time.sleep(0.3)
        self.fail(f"expected {n} runs in log, got {len(lines)}: {lines}\n"
                  f"pane: {self._pane_dump()}")

    def _pane_dump(self):
        """Диагностика упавшего теста: что показывала панель воркера (сессия самого теста)."""
        try:
            out = subprocess.run(["tmux", "list-panes", "-t", f"{self.session}:glm", "-F", "#{pane_dead}"],
                                 capture_output=True, text=True, timeout=10)
            cap = subprocess.run(["tmux", "capture-pane", "-p", "-t", f"{self.session}:glm.0"],
                                 capture_output=True, text=True, timeout=10)
            return f"dead={out.stdout.strip()} screen={cap.stdout.strip()[-500:]!r}"
        except Exception as e:  # noqa: BLE001 — диагностика
            return f"unavailable: {e}"

    @staticmethod
    def sid_of(line):
        return line.split(" ")[1]

    def test_clean_session_resumes(self):
        """A: no poison — run 1 starts a session with the prompt, runs 2–3 --resume it."""
        self.launch(self.env(poison="0"))
        lines = self.wait_runs(3)
        self.assertIn("--session-id", lines[0])
        self.assertIn(PROMPT, lines[0])
        sid = self.sid_of(lines[0])
        self.assertRegex(sid, r"^[0-9a-f-]{36}$")
        for line in lines[1:]:
            self.assertIn(f"--resume {sid}", line)
            self.assertNotIn(PROMPT, line)
        self.assertEqual(len(lines), 3)

    def test_poisoned_session_restarts_fresh(self):
        """B: 400 [1210] in the transcript tail — loop starts a new session and resends the prompt."""
        self.launch(self.env(poison="1"))
        lines = self.wait_runs(3)
        sids = [self.sid_of(line) for line in lines]
        self.assertEqual(len(set(sids)), 3, msg=f"expected 3 distinct sessions, got {sids}")
        for line in lines:
            self.assertIn("--session-id", line)
            self.assertIn(PROMPT, line)
            self.assertNotIn("--resume", line)


if __name__ == "__main__":
    unittest.main()
