#!/usr/bin/env python3
"""OPS-143: пропуск и «один наследник на сессию» (heir.py) и их место в spawn_session.sh --handoff.

Настоящих сессий и окон нет: team_status.py, tmux_host.py, lineage.py retire и osascript — заглушки, папка линий — своя.
Запуск: python3 -I eval/tools/test_heir.py
"""
import concurrent.futures
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_lineage import clean_env  # noqa: E402

LINE = "r.ab12"
GATE = "import os, sys\nprint('пропуск закрыт: мало памяти')\nsys.exit(int(os.environ.get('FAKE_GATE', '0')))\n"
HOST = """import os, pathlib, shutil, sys
open(os.environ['FAKE_LOG'], 'a').write(sys.argv[1] + '\\n')
if sys.argv[1] == 'open' and os.environ.get('FAKE_OPEN') == 'fail':
    sys.exit(1)
if sys.argv[1] == 'open':
    print('@3 %7 /dev/ttys021 4242 100:200')
    if os.environ.get('FAKE_OPEN') != 'silent':
        shutil.rmtree(pathlib.Path(sys.argv[sys.argv.index('--launcher') + 1]).parent)
"""


class Heir(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(os.path.realpath(self.tmp.name))
        self.tools = self.dir / "layer" / "tools"
        self.tools.mkdir(parents=True)
        for f in ("spawn_session.sh", "spawn_lib.sh", "launch_line.py", "heir.py"):
            (self.tools / f).write_bytes((HERE / f).read_bytes())
        for f in HERE.glob("lineage*.py"):
            (self.tools / f.name).write_bytes(f.read_bytes())
        (self.tools / "team_status.py").write_text(GATE, "utf-8")
        (self.tools / "tmux_host.py").write_text(HOST, "utf-8")
        genome = self.tools.parent / "pipeline" / "genome"
        genome.mkdir(parents=True)
        (genome / "boards.json").write_text("{}", "utf-8")
        self.lines = self.dir / "lin"
        self.marks = self.dir / "sess" / "heirs"
        self.log = self.dir / "log"
        self.log.write_text("", "utf-8")
        self.handoff = self.dir / "h.md"
        self.handoff.write_text("x\n", "utf-8")

    def env(self, **extra):
        return clean_env(**{"TMPDIR": str(self.dir), "TAIBE_LINEAGE": LINE, "TAIBE_LINEAGE_DIR": str(self.lines),
                            "CLAUDE_SESSIONS_DIR": str(self.dir / "sess"),
                            "CLAUDECODE": "1", "FAKE_LOG": str(self.log), "SPAWN_START_WAIT": "1", **extra})

    def heir(self, *args, stdin="", **env):
        return subprocess.run([sys.executable, "-I", str(self.tools / "heir.py"), *args], input=stdin, text=True,
                              capture_output=True, env=self.env(**env), timeout=60)

    def spawn(self, *flags, **env):
        return subprocess.run(["bash", str(self.tools / "spawn_session.sh"), "--handoff", str(self.handoff), "--role", "boards",
                               "--terminal", "tmux", "--no-retire", "--cwd", str(self.dir), *flags],
                              capture_output=True, text=True, env=self.env(**env), timeout=60)

    def opened(self):
        return self.log.read_text("utf-8").split().count("open")

    def test_second_claim_refused(self):
        self.assertEqual(self.heir("claim", "--role", "boards").returncode, 0)
        self.assertEqual(self.heir("claim", "--role", "boards").returncode, 7)

    def test_parallel_claims_give_one(self):
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            rcs = list(pool.map(lambda _: self.heir("claim", "--role", "boards").returncode, range(8)))
        self.assertEqual(sorted(rcs), [0] + [7] * 7)

    def test_release_needs_the_key(self):
        key = self.heir("claim", "--role", "boards").stdout.strip()
        mark = self.marks / f"{LINE}.heir"
        self.assertNotIn(key, mark.read_text("utf-8"))
        for wrong in ("", "x", json.loads(mark.read_text("utf-8"))["key"]):
            self.assertEqual(self.heir("release", stdin=wrong).returncode, 7)
            self.assertTrue(mark.exists())
        self.assertEqual(self.heir("release", stdin=key).returncode, 0)
        self.assertFalse(mark.exists())

    def test_gate_ignores_spawn_gate(self):
        r = self.heir("claim", "--role", "boards", SPAWN_GATE="off", FAKE_GATE="3")
        self.assertEqual(r.returncode, 6)
        self.assertIn("мало памяти", r.stderr)
        self.assertFalse((self.marks / f"{LINE}.heir").exists())

    def test_broken_gate_is_closed(self):
        self.assertEqual(self.heir("claim", "--role", "boards", FAKE_GATE="1").returncode, 6)

    def test_unknown_line_is_closed(self):
        r = self.heir("claim", "--role", "boards", TAIBE_LINEAGE="не линия")
        self.assertEqual(r.returncode, 7)
        self.assertIn("линия этой сессии не известна", r.stderr)

    def test_unwritable_marks_folder_is_closed(self):
        (self.dir / "sess").write_text("не папка", "utf-8")
        self.assertEqual(self.heir("claim", "--role", "boards").returncode, 7)

    def test_spawn_opens_once(self):
        first = self.spawn()
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        second = self.spawn()
        self.assertEqual((second.returncode, self.opened()), (7, 1), second.stderr)

    def test_spawn_gate_off_does_not_open(self):
        r = self.spawn(SPAWN_GATE="off", FAKE_GATE="3")
        self.assertEqual((r.returncode, self.opened()), (6, 0), r.stderr)

    def test_failed_window_frees_the_place(self):
        for how in ("fail", "silent"):
            self.assertEqual(self.spawn(FAKE_OPEN=how).returncode, 4, how)
            self.assertFalse((self.marks / f"{LINE}.heir").exists(), how)
        self.assertEqual(self.spawn().returncode, 0)

    def test_stop_before_the_window_frees_the_place(self):
        (self.tools.parent / "pipeline" / "genome" / "boards.json").unlink()
        self.assertEqual(self.spawn().returncode, 2)
        self.assertFalse((self.marks / f"{LINE}.heir").exists())

    def test_dry_run_leaves_no_mark(self):
        self.assertEqual(self.spawn("--dry-run").returncode, 0)
        self.assertFalse((self.marks / f"{LINE}.heir").exists())

    def test_owner_terminal_is_as_before(self):
        # вне сессии (терминал владельца) пропуска и метки нет: повторный запуск — его решение
        for _ in range(2):
            self.assertEqual(self.spawn(CLAUDECODE="", FAKE_GATE="3").returncode, 0)
        self.assertEqual(self.opened(), 2)

    def test_launcher_quotes_every_value(self):
        # кавычки, подстановки и пробелы в папке и CLAUDE_BIN не выходят за свои слова пускового скрипта
        bad = self.dir / "a 'b' $(touch pwned) `id` ;x"
        bad.mkdir()
        out = subprocess.run(["bash", str(self.tools / "spawn_session.sh"), "--handoff", str(self.handoff), "--role", "boards",
                              "--terminal", "tmux", "--dry-run", "--cwd", str(bad)], capture_output=True, text=True,
                             env=self.env(CLAUDE_BIN="/opt/x'$(touch pwned)/my"), timeout=60).stdout.splitlines()
        code = [ln for ln in out if ln.startswith(("cd ", "export CLAUDE_BIN="))]
        self.assertEqual(len(code), 2, out)
        script = "\n".join(code + ['printf "%s\\n" "$PWD" "$CLAUDE_BIN"'])
        got = subprocess.run(["bash", "-c", script], capture_output=True, text=True, cwd=self.dir, timeout=30)
        self.assertEqual(got.stdout.splitlines(), [str(bad), "/opt/x'$(touch pwned)/my"], got.stderr)
        self.assertEqual(list(self.dir.rglob("pwned")), [])


if __name__ == "__main__":
    unittest.main()
