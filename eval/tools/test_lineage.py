#!/usr/bin/env python3
"""lineage.py / lineage_reap.py: сторож предшественника и уборка сессий.

Логика — на подставном Sys (процессы, kill, osascript, часы); интеграция (только macOS, `ps -E`) — на настоящих
процессах `exec -a claude` в своих сессиях, osascript — заглушка: окна не трогаются.
Run: python3 -I eval/tools/test_lineage.py
"""
import io
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import lineage as L  # noqa: E402
import lineage_guard as G  # noqa: E402
import lineage_reap as R  # noqa: E402
import lineage_retire as LR  # noqa: E402

TERMINAL = "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"
TMUX_SERVER = "/opt/homebrew/bin/tmux -D -L agents -f /x/agents.conf"  # сервер сессий под launchd (OPS-82)
ST = "Wed Nov  4 20:00:00 2026"
CHILD, PARENT = "r.ab12.cd34", "r.ab12"
# SE-57: линия из 60 сегментов — 302 символа; файл с таким именем macOS не создаст (Errno 63, предел 255)
LONG_PARENT = "r" + "".join(f".{i:04d}" for i in range(59))
LONG_CHILD = LONG_PARENT + ".zz99"
import clean_env as CE  # noqa: E402  # SE-132: общий помощник тестов без TAIBE_PRODUCT/TAIBE_LINEAGE


def clean_env(**extra):
    # Продукт и линия живой сессии роли не идут в подпроцессы тестов: spawn взял бы продукт сессии и её линию как
    # родителя, ps -E увидел бы их у поддельного claude (SE-129).
    # SPAWN_TERMINAL=terminal: проверки окна Terminal не зависят от system.terminal в instances/_shared.json (OPS-82)
    # TAIBE_HARNESS_FILE: исполнитель — по умолчанию (claude), а не выбор владельца на этой машине (harness.py, 16.12)
    return CE.clean_env(**{"SPAWN_TERMINAL": "terminal", "TAIBE_HARNESS_FILE": "/nonexistent/taibe-harness", **extra})


def P(pid, ppid, pgid, tty, cmd, start=ST):
    return L.Proc(pid, ppid, pgid, tty, start, cmd)


class FakeSys:
    def __init__(self, procs, env=None, status=None):
        self.p = {q.pid: q for q in procs}
        self.env = env or {}
        self.st = status or {}
        self.t = 1000.0
        self.events = []
        self.sent = []
        self.osa_calls = []
        self.osa_reply = "closed 19220"
        self.stubborn = set()

    def procs(self):
        self.n_procs = getattr(self, "n_procs", 0) + 1
        return dict(self.p)

    def alive(self, p):
        q = self.p.get(p.pid)
        return q is not None and L.norm(q.start) == L.norm(p.start)

    def env_line(self, pid):
        return self.env.get(pid)

    def status(self, pid):
        s = self.st.get(pid)
        return s(self.t) if callable(s) else s

    def kill(self, pid, sig):
        self.sent.append((pid, sig))
        if pid in self.p and (sig == signal.SIGKILL or pid not in self.stubborn):
            del self.p[pid]
        return True

    def killpg(self, pgid, sig):
        self.sent.append((-pgid, sig))
        for q in [q for q in self.p.values() if q.pgid == pgid]:
            if sig == signal.SIGKILL or q.pid not in self.stubborn:
                del self.p[q.pid]
        return True

    def osa(self, script, *args):
        self.osa_calls.append(args)
        return self.osa_reply

    def metrics(self):
        return {"claude": sum(1 for q in self.p.values() if L.argv0(q) == "claude"), "terminal_windows": "?",
                "swap": "-"}

    def now(self):
        return self.t

    def sleep(self, s):
        self.t += s
        for ev in [e for e in self.events if e[0] <= self.t]:
            self.events.remove(ev)
            ev[1]()

    def at(self, t, fn):
        self.events.append((self.t + t, fn))


def tree(successor_parent=211, with_tap=True, pred_host=TERMINAL):
    """Предшественник 300 на ttys005 в Terminal (группа: MCP 301; Bash 302 в своей группе → tap 303) и наследник 400
    на ttys006 (Bash 401 → tap 402)."""
    procs = [P(100, 1, 100, "??", pred_host), P(200, 100, 200, "ttys005", "login -pf u"),
             P(201, 200, 201, "ttys005", "-zsh"), P(300, 201, 300, "ttys005", "claude --settings /x/genome/backend.json"),
             P(301, 300, 300, "ttys005", "node mcp"), P(302, 300, 302, "??", "/bin/zsh -c source snap"),
             P(303, 302, 302, "??", "Python -I eval/nerve/nerve.py tap backend"),
             P(210, 100, 210, "ttys006", "login -pf u"), P(211, 210, 211, "ttys006", "-zsh"),
             P(400, successor_parent, 400, "ttys006", "claude --settings /x/genome/backend.json"),
             P(401, 400, 401, "??", "/bin/zsh -c source snap")]
    if with_tap:
        procs.append(P(402, 401, 401, "??", "Python -I -u eval/nerve/nerve.py tap backend"))
    return procs


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.env = mock.patch.dict(os.environ, {"TAIBE_LINEAGE_DIR": str(self.dir / "lin"),
                                                "CLAUDE_SESSIONS_DIR": str(self.dir / "sess")})
        self.env.start()
        # папки выше — из окружения: в живом запуске hand_control на них отказывает (SE-167), тест — свой реестр
        self.home_ok = mock.patch.object(G, "env_problem", lambda: None)
        self.home_ok.start()
        self.lines = []

    def tearDown(self):
        self.home_ok.stop()
        self.env.stop()
        self.tmp.cleanup()

    def log(self, m):
        self.lines.append(m)

    def ack(self, pid=400, start=ST, line=CHILD):
        L.write_json(L.lfile(line, ".ack"), {"line": line, "pid": pid, "start": start})


class WatchTest(Base):
    def run_watch(self, sx, role="backend", timeout=600):
        self.pred = sx.p[300]
        return LR.watch(sx, self.pred, PARENT, CHILD, role, timeout, self.log, poll=1)

    def fake(self, **kw):
        return FakeSys(tree(**kw), env={400: CHILD, 300: PARENT})

    def test_success_takes_down_group_window_and_tty(self):
        sx = self.fake()
        L.write_json(L.ldir() / f"{PARENT}.json", {"terminal": "terminal", "window_id": "19220", "tty": "/dev/ttys005"})
        sx.at(10, self.ack)
        self.assertEqual(self.run_watch(sx), 0, self.lines)
        for pid in (300, 301, 302, 303, 200, 201):
            self.assertNotIn(pid, sx.p, pid)
        for pid in (400, 401, 402, 210, 211):
            self.assertIn(pid, sx.p, pid)
        self.assertIn((-300, signal.SIGTERM), sx.sent)
        self.assertEqual(sx.osa_calls, [("/dev/ttys005", "19220")])
        self.assertIn((201, signal.SIGHUP), sx.sent)

    def test_long_line_ack_retires_predecessor(self):
        """SE-57: линия из 60 сегментов — сторож находит квитанцию наследника и снимает предшественника."""
        sx = FakeSys(tree(), env={400: LONG_CHILD, 300: LONG_PARENT})
        L.write_json(L.lfile(LONG_PARENT, ".json"), {"line": LONG_PARENT, "terminal": "terminal",
                                                     "window_id": "19220", "tty": "/dev/ttys005"})
        sx.at(10, lambda: self.ack(line=LONG_CHILD))
        self.assertEqual(LR.watch(sx, sx.p[300], LONG_PARENT, LONG_CHILD, "backend", 600, self.log, poll=1), 0,
                         self.lines)
        self.assertNotIn(300, sx.p)
        self.assertIn(400, sx.p)
        self.assertEqual(sx.osa_calls, [("/dev/ttys005", "19220")])

    def tmux_close(self, rec, host=TMUX_SERVER):
        """Предшественник в панели tmux (OPS-82): close_pane подменён — что сторож ему передал."""
        sx = FakeSys(tree(pred_host=host), env={400: CHILD, 300: PARENT})
        L.write_json(L.ldir() / f"{PARENT}.json", rec)
        sx.at(10, self.ack)
        calls = []
        import tmux_host
        with mock.patch.object(tmux_host, "close_pane", lambda r, tty, log: calls.append((r.get("pane"), tty))):
            self.assertEqual(self.run_watch(sx), 0, self.lines)
        return sx, calls

    def test_tmux_pane_closed_by_record(self):
        rec = {"terminal": "tmux", "pane": "%7", "tty": "/dev/ttys005", "pane_pid": "200", "server": "100:1"}
        sx, calls = self.tmux_close(rec)
        self.assertEqual(L.host({100: P(100, 1, 100, "??", TMUX_SERVER)}, P(9, 100, 9, "", "x")), "tmux")
        self.assertNotIn(300, sx.p)
        self.assertEqual(calls, [("%7", "/dev/ttys005")])
        self.assertEqual(sx.osa_calls, [])                        # окна Terminal нет
        self.assertNotIn((201, signal.SIGHUP), sx.sent)           # HUP панели шлёт сам kill-pane

    def test_tmux_host_without_tmux_record_keeps_pane(self):
        _, calls = self.tmux_close({"terminal": "terminal", "window_id": "5", "tty": "/dev/ttys005"})
        self.assertEqual(calls, [])
        self.assertIn("панель не трогаю", " ".join(self.lines))

    def test_tmux_record_in_terminal_keeps_window(self):
        sx, calls = self.tmux_close({"terminal": "tmux", "pane": "%7", "tty": "/dev/ttys005"}, host=TERMINAL)
        self.assertEqual((calls, sx.osa_calls), ([], []))

    def test_successor_died_after_ack(self):
        sx = self.fake()
        self.ack(pid=999)
        self.assertEqual(self.run_watch(sx), 3)
        self.assertEqual(sx.sent, [])
        self.assertIn("не жив", " ".join(self.lines))

    def test_no_ack_until_timeout(self):
        sx = self.fake()
        self.assertEqual(self.run_watch(sx, timeout=30), 3)
        self.assertEqual(sx.sent, [])

    def test_no_tap_means_monitor_not_armed(self):
        sx = self.fake(with_tap=False)
        self.ack()
        self.assertEqual(self.run_watch(sx), 3)
        self.assertEqual(sx.sent, [])
        self.assertIn("nerve.py tap backend", " ".join(self.lines))

    def test_tap_appears_later(self):
        sx = self.fake(with_tap=False)
        self.ack()
        sx.at(60, lambda: sx.p.update({402: P(402, 401, 401, "??", "python3 -I eval/nerve/nerve.py tap backend")}))
        self.assertEqual(self.run_watch(sx), 0, self.lines)
        self.assertNotIn(300, sx.p)

    def test_tap_with_product_flag_in_any_order(self):
        """OPS-25: «tap --product taibe backend» и «tap backend --product taibe» — оба tap роли."""
        for cmd in ("python3 -I eval/nerve/nerve.py tap --product taibe backend",
                    "python3 -I eval/nerve/nerve.py tap backend --product taibe"):
            tap = re.compile(LR.TAP.format("backend"))
            self.assertTrue(tap.search(cmd), cmd)
            self.assertEqual(LR.TAP_PRODUCT.search(cmd).group(1), "taibe")
        self.assertFalse(re.compile(LR.TAP.format("backend")).search("nerve.py tap boards --product backend"))

    def test_successor_taps_other_product_keeps_predecessor(self):
        """Предшественник слушает tAIBE, наследник — HR (оба с флагом): предшественника не снимать."""
        sx = self.fake()
        sx.p[303] = P(303, 302, 302, "??", "python3 -I eval/nerve/nerve.py tap backend --product taibe")
        sx.p[402] = P(402, 401, 401, "??", "python3 -I eval/nerve/nerve.py tap backend --product hr-helper")
        self.ack()
        self.assertEqual(self.run_watch(sx, timeout=200), 3, self.lines)
        self.assertIn(300, sx.p)

    def test_successor_with_other_product_genome_keeps_predecessor(self):
        """OPS-25: наследник с геномом другого продукта — проверка не проходит, предшественник жив."""
        sx = self.fake()
        sx.p[400] = P(400, 211, 400, "ttys006", "claude --settings /x/genome/taibe/backend.json")
        self.ack()
        self.assertEqual(self.run_watch(sx, timeout=200), 3, self.lines)
        self.assertIn(300, sx.p)
        self.assertIn("другого продукта", " ".join(self.lines))

    def test_pid_reused(self):
        sx = self.fake()
        self.ack(start="Tue Nov  3 10:00:00 2026")
        self.assertEqual(self.run_watch(sx), 3)
        self.assertEqual(sx.sent, [])

    def test_other_lineage(self):
        sx = self.fake()
        sx.env[400] = "r.zzzz.yyyy"
        self.ack()
        self.assertEqual(self.run_watch(sx), 3)
        self.assertEqual(sx.sent, [])

    def test_successor_inside_predecessor_tree(self):
        sx = self.fake(successor_parent=302)
        self.ack()
        self.assertEqual(self.run_watch(sx), 3)
        self.assertEqual(sx.sent, [])
        self.assertIn("в дереве", " ".join(self.lines))

    def test_predecessor_left_by_itself(self):
        sx = self.fake()
        sx.at(10, lambda: sx.p.pop(300))
        self.assertEqual(self.run_watch(sx), 0)
        self.assertEqual(sx.sent, [])

    def test_stubborn_gets_kill_after_term_wait(self):
        sx = self.fake()
        sx.stubborn = {301}
        self.ack()
        t0 = sx.t
        self.assertEqual(self.run_watch(sx), 0)
        self.assertIn((301, signal.SIGKILL), sx.sent)
        self.assertGreaterEqual(sx.t - t0, L.TERM_WAIT)

    def test_waits_until_predecessor_turn_ends(self):
        sx = self.fake()
        sx.st[300] = lambda t: "busy" if t < 1120 else "idle"
        self.ack()
        self.assertEqual(self.run_watch(sx), 0)
        self.assertGreaterEqual(sx.t, 1120)

    def test_successor_dies_while_predecessor_busy(self):
        sx = self.fake()
        sx.st[300] = lambda t: "busy" if t < 1120 else "idle"
        self.ack()
        sx.at(30, lambda: [sx.p.pop(q) for q in (402, 401, 400)])
        self.assertEqual(self.run_watch(sx), 3, self.lines)
        self.assertEqual(sx.sent, [])
        self.assertIn(300, sx.p)
        self.assertIn("не жив", " ".join(self.lines))

    def test_tap_dropped_while_predecessor_busy(self):
        sx = self.fake()
        sx.st[300] = lambda t: "busy" if t < 1120 else "idle"
        self.ack()
        sx.at(30, lambda: sx.p.pop(402))
        self.assertEqual(self.run_watch(sx), 3, self.lines)
        self.assertEqual(sx.sent, [])
        self.assertIn("пропал", " ".join(self.lines))

    def test_no_tap_on_either_side_takes_down(self):
        """Ночь (TEAM-0 §10.6): монитора нет ни у предшественника, ни у наследника — паритет, P снят."""
        sx = self.fake(with_tap=False)
        sx.p.pop(303)
        self.ack()
        self.assertEqual(self.run_watch(sx), 0, self.lines)
        self.assertNotIn(300, sx.p)
        self.assertIn("tap не требую", " ".join(self.lines))

    def test_pre_ack_wait_skips_full_ps(self):
        """До квитанции — только дешёвый alive(p), полный procs() — один раз (паритет tap)."""
        sx = self.fake()
        self.assertEqual(self.run_watch(sx, timeout=300), 3)
        self.assertEqual(sx.n_procs, 1)

    def test_busy_past_idle_wait_kept(self):
        sx = self.fake()
        sx.st[300] = "busy"
        self.ack()
        self.assertEqual(self.run_watch(sx), 3, self.lines)
        self.assertEqual(sx.sent, [])
        self.assertIn("занят дольше", " ".join(self.lines))

    def test_vscode_host_window_untouched(self):
        sx = self.fake(pred_host="/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin)")
        self.ack()
        self.assertEqual(self.run_watch(sx), 0)
        self.assertNotIn(300, sx.p)
        self.assertEqual(sx.osa_calls, [])

    def test_record_of_other_window_falls_back_to_tty(self):
        sx = self.fake()
        L.write_json(L.ldir() / f"{PARENT}.json", {"terminal": "terminal", "window_id": "777", "tty": "/dev/ttys099"})
        self.ack()
        self.run_watch(sx)
        self.assertEqual(sx.osa_calls, [("/dev/ttys005", "")])

    def test_multi_tab_window_not_closed_no_hup(self):
        sx = self.fake()
        sx.osa_reply = "skip 19220: tabs 2"
        self.ack()
        self.assertEqual(self.run_watch(sx), 0)
        self.assertNotIn((201, signal.SIGHUP), sx.sent)
        self.assertIn(201, sx.p)

    def test_iterm_record_window_untouched(self):
        sx = self.fake()
        L.write_json(L.ldir() / f"{PARENT}.json", {"terminal": "iterm"})
        self.ack()
        self.run_watch(sx)
        self.assertEqual(sx.osa_calls, [])


class CommandsTest(Base):
    def test_record_rejects_path_in_line(self):
        sx = FakeSys([])
        with mock.patch("sys.stderr", io.StringIO()):
            self.assertEqual(L.main(["record", "--line", "../x", "--terminal", "terminal"], sx), 2)
        self.assertFalse((self.dir / "x.json").exists())

    def test_record_and_ack(self):
        me = os.getpid()
        sx = FakeSys([P(700, 1, 700, "ttys001", "claude"), P(me, 700, me, "??", "python3 lineage.py ack")])
        self.assertEqual(L.main(["record", "--line", CHILD, "--terminal", "terminal", "--window-id", "5",
                                 "--tty", "/dev/ttys001"], sx), 0)
        self.assertEqual(L.read_json(L.ldir() / f"{CHILD}.json")["window_id"], "5")
        with mock.patch.dict(os.environ, {"TAIBE_LINEAGE": CHILD}), mock.patch("sys.stdout", io.StringIO()):
            self.assertEqual(L.main(["ack"], sx), 0)
        a = L.read_json(L.ldir() / f"{CHILD}.ack")
        self.assertEqual((a["pid"], a["start"]), (700, ST))

    def test_ack_without_env_takes_line_from_own_session(self):
        """SE-132 (N1): без TAIBE_LINEAGE линия квитанции — своя, из живой сессии через ps -E (session_line)."""
        me = os.getpid()
        sx = FakeSys([P(700, 1, 700, "ttys001", "claude"), P(me, 700, me, "??", "python3 lineage.py ack")],
                     env={700: CHILD})
        env = {k: v for k, v in os.environ.items() if k != "TAIBE_LINEAGE"}
        with mock.patch.dict(os.environ, env, clear=True), mock.patch("sys.stdout", io.StringIO()):
            self.assertEqual(L.main(["ack"], sx), 0)
        a = L.read_json(L.ldir() / f"{CHILD}.ack")
        self.assertEqual((a["pid"], a["start"]), (700, ST))

    def test_ack_in_sandbox_prints_one_line_to_rerun_outside(self):
        """OPS-148: в песочнице Bash `ps` даёт PermissionError — одна строка с командой повтора вне песочницы, код 2."""
        class Blocked(FakeSys):
            def procs(self):
                raise PermissionError(1, "Operation not permitted", "ps")

        err = io.StringIO()
        with mock.patch.dict(os.environ, {"TAIBE_LINEAGE": CHILD}), mock.patch("sys.stderr", err):
            self.assertEqual(L.main(["ack"], Blocked([])), 2)
        text = err.getvalue()
        self.assertEqual(text.count("\n"), 1, text)
        self.assertIn("песочница", text)
        self.assertIn("lineage.py ack", text)
        self.assertIn("dangerouslyDisableSandbox", text)
        self.assertFalse((L.ldir() / f"{CHILD}.ack").exists(), "квитанции нет — предшественник не снят")

    def test_ack_write_blocked_outside_allowlist_prints_the_same_line(self):
        me = os.getpid()
        sx = FakeSys([P(700, 1, 700, "ttys001", "claude"), P(me, 700, me, "??", "python3 lineage.py ack")])
        err = io.StringIO()
        blocked = PermissionError(1, "Operation not permitted", str(L.ldir() / f"{CHILD}.ack"))
        with mock.patch.dict(os.environ, {"TAIBE_LINEAGE": CHILD}), mock.patch("sys.stderr", err), \
                mock.patch.object(L, "write_json", side_effect=blocked):
            self.assertEqual(L.main(["ack"], sx), 2)
        self.assertIn("песочница", err.getvalue())
        self.assertEqual(err.getvalue().count("\n"), 1, err.getvalue())

    def test_surplus_mark_only_on_that_role(self):
        """d-team-surplus-1711: метка сверх доли — только на claude той самой роли; повтор — 4, затем 3 после coord."""
        me = os.getpid()
        sx = FakeSys([P(700, 1, 700, "ttys001", "claude --settings /x/genome/taibe/plan.json"),
                      P(me, 700, me, "??", "python3 lineage.py surplus")], env={700: CHILD})
        args = ["surplus", "--role", "plan", "--product", "taibe", "--slug", "taibe", "--handoff", "/h.md"]
        with mock.patch.dict(os.environ, {"TAIBE_LINEAGE": CHILD}), mock.patch("sys.stderr", io.StringIO()):
            self.assertEqual(L.main(args, sx), 0)
            m = L.read_json(L.ldir() / f"{CHILD}.surplus")
            self.assertEqual((m["pid"], m["role"], m["product"], m["slug"], m["coord"]), (700, "plan", "taibe", "taibe", False))
            self.assertEqual(L.main(args, sx), 4)                      # координатор ещё не подтверждён
            done = ["surplus", "--coord-done", "--role", "plan", "--product", "taibe", "--slug", "taibe"]
            self.assertEqual(L.main(done, sx), 0)
            self.assertEqual(L.main(args, sx), 3)                      # повтор — событие второй раз не нужно
            # Сессия линии — координатор, а просят plan: метку не ставить (её сняла бы автоуборка).
            (L.ldir() / f"{CHILD}.surplus").unlink()
            coord = FakeSys([P(700, 1, 700, "ttys001", "claude --settings /x/genome/taibe/coord.json"),
                             P(me, 700, me, "??", "python3 lineage.py surplus")], env={700: CHILD})
            self.assertEqual(L.main(args, coord), 2)
            self.assertEqual(L.main(done, coord), 2)               # --coord-done новую метку не ставит
            self.assertEqual(L.main(["surplus", "--coord-done"], coord), 2)  # и без роли — тоже
            self.assertFalse((L.ldir() / f"{CHILD}.surplus").exists())

    def test_predecessor_latest_same_role_and_product(self):
        """SE-100: предшественник — последняя запись линии той же роли и продукта; исключены линия запуска и её потомки."""
        L.ldir().mkdir(parents=True)
        for i, (line, role, product) in enumerate([
            ("r.a1", "backend", "taibe"), ("r.a2", "backend", "taibe"), ("r.b1", "coord", "taibe"),
            ("r.c1", "backend", "hr"), ("r.a2.d3", "backend", "taibe"),
        ]):
            L.write_json(L.lfile(line, ".json"), {"line": line, "role": role, "product": product, "at": "x"})
            os.utime(L.lfile(line, ".json"), (1000 + i, 1000 + i))
        out = io.StringIO()
        with mock.patch("sys.stdout", out):
            self.assertEqual(L.main(["predecessor", "--role", "backend", "--product", "taibe"], FakeSys([])), 0)
        self.assertEqual(out.getvalue().strip(), "r.a2.d3")
        out = io.StringIO()
        with mock.patch("sys.stdout", out):
            self.assertEqual(L.main(["predecessor", "--role", "backend", "--product", "taibe", "--exclude", "r.a2"],
                                    FakeSys([])), 0)
        self.assertEqual(out.getvalue().strip(), "r.a1")
        out = io.StringIO()
        with mock.patch("sys.stdout", out):
            self.assertEqual(L.main(["predecessor", "--role", "release", "--product", "taibe"], FakeSys([])), 1)
        self.assertEqual(out.getvalue(), "")

    def test_predecessor_line_and_record_time(self):
        """SE-100: --line своей линии; при смене роли — поиск по role; время записи — at, а не mtime."""
        L.ldir().mkdir(parents=True)
        recs = [
            ("r.a1", "2026-12-25T10:00:00+0300", "backend", "taibe"),
            ("r.a2", "2026-12-25T11:00:00+0300", "backend", "taibe"),
            ("r.c1", "2026-12-25T12:00:00+0300", "coord", "taibe"),
        ]
        for i, (line, at, role, product) in enumerate(recs):
            L.write_json(L.lfile(line, ".json"), {"line": line, "role": role, "product": product, "at": at})
            os.utime(L.lfile(line, ".json"), (900 + i, 900 + i))  # mtime обратный порядку at
        os.utime(L.lfile("r.a2", ".json"), (1, 1))

        def run(args):
            out = io.StringIO()
            with mock.patch("sys.stdout", out):
                rc = L.main(args, FakeSys([]))
            return rc, out.getvalue().strip()

        self.assertEqual(run(["predecessor", "--line", "r.a1", "--role", "backend", "--product", "taibe"]),
                         (0, "r.a1"))
        self.assertEqual(run(["predecessor", "--line", "r.c1", "--role", "backend", "--product", "taibe"]),
                         (0, "r.a2"))
        self.assertEqual(run(["predecessor", "--role", "backend", "--product", "taibe", "--exclude", "r.a2"]),
                         (0, "r.a1"))

    def test_retire_refuses_foreign_child_line(self):
        with mock.patch.dict(os.environ, {"TAIBE_LINEAGE": PARENT}), mock.patch("sys.stderr", io.StringIO()):
            self.assertEqual(L.main(["retire", "--child", "r.other.x1y2", "--foreground"], FakeSys([])), 2)

    def test_long_line_record_and_ack(self):
        """SE-57: линия из 60 сегментов — record и ack пишут файлы с именем ≤ 255, полная линия — в поле line."""
        me = os.getpid()
        sx = FakeSys([P(700, 1, 700, "ttys001", "claude"), P(me, 700, me, "??", "python3 lineage.py ack")])
        self.assertGreater(len(LONG_CHILD), 255)
        self.assertEqual(L.main(["record", "--line", LONG_CHILD, "--terminal", "terminal", "--window-id", "5",
                                 "--tty", "/dev/ttys001", "--role", "plan"], sx), 0)
        with mock.patch.dict(os.environ, {"TAIBE_LINEAGE": LONG_CHILD}), mock.patch("sys.stdout", io.StringIO()):
            self.assertEqual(L.main(["ack"], sx), 0)
        self.assertEqual(L.read_json(L.lfile(LONG_CHILD, ".json"))["line"], LONG_CHILD)
        self.assertEqual(L.read_json(L.lfile(LONG_CHILD, ".ack"))["pid"], 700)
        self.assertTrue(all(len(f.name) <= 40 for f in L.ldir().iterdir()), list(L.ldir().iterdir()))
        self.assertEqual(L.line_records(), [(LONG_CHILD, L.lfile(LONG_CHILD, ".json"))])
        self.assertEqual(L.child_acks(LONG_PARENT), [(LONG_CHILD, L.lfile(LONG_CHILD, ".ack"))])

    def test_fake_h_record_is_not_a_second_record(self):
        """SE-64: файл h<хэш>.<сегмент>.json с чужим полем line не дублирует запись линии. Запись засчитывается,
        только если её имя — lfile(line), поэтому window_plan не обрабатывает линию дважды."""
        L.ldir().mkdir(parents=True)
        for line in ("r.a1", LONG_CHILD):
            L.lfile(line, ".json").write_text(json.dumps({"line": line}), encoding="utf-8")
        fakes = {"h0000000000000000.a1": "r.a1", L.line_hash("r.zz") + ".a1": "r.a1",
                 "h1111111111111111.zz99": LONG_CHILD, L.line_hash(LONG_CHILD) + ".zz99": LONG_CHILD}
        for stem, line in fakes.items():
            (L.ldir() / f"{stem}.json").write_text(json.dumps({"line": line}), encoding="utf-8")
        self.assertEqual(len(list(L.ldir().glob("*.json"))), 6)
        self.assertEqual(L.line_records(), [(LONG_CHILD, L.lfile(LONG_CHILD, ".json")),
                                            ("r.a1", L.ldir() / "r.a1.json")])

    def test_line_key_keeps_short_names(self):
        """Линия до 200 символов — имя прежнее; длиннее — h<хэш родителя>.<сегмент>, LINE_RE его не принимает."""
        mid = "r" + "".join(f".{i:04d}" for i in range(39))   # 197 символов
        self.assertEqual(L.line_key(mid), mid)
        self.assertEqual(L.line_key(mid + ".ab12"), L.line_hash(mid) + ".ab12")
        self.assertFalse(L.valid_line(L.line_key(LONG_CHILD)))
        self.ack(line=mid + ".ab12")                              # длинный наследник короткого родителя
        self.ack(line=mid + ".ab12.cd34")                         # внук — не наследник mid
        self.ack(line=mid + "1.ab12")                             # другая линия с тем же началом
        self.assertEqual([c for c, _ in L.child_acks(mid)], [mid + ".ab12"])

    def test_procs_skips_exiting_process_without_argv(self):
        """SE-190: на macOS ps у выходящего процесса вместо аргументов печатает «(Python)» — это уже не живая сессия."""
        out = ("  700     1   700 S  ttys001 Wed Nov  4 20:00:00 2026 claude --settings /x/genome/backend.json\n"
               "  701     1   701 Z  ??       Wed Nov  4 20:00:00 2026 (Python)\n"
               "  702     1   702 S  ??       Wed Nov  4 20:00:00 2026 (Python) -I lineage.py ack\n")
        with mock.patch.object(L.subprocess, "run", return_value=mock.Mock(stdout=out)):
            self.assertEqual(sorted(L.Sys().procs()), [700])

    def test_retire_outside_claude_is_noop(self):
        with mock.patch.dict(os.environ, {"TAIBE_LINEAGE": PARENT}), mock.patch("sys.stdout", io.StringIO()) as out:
            self.assertEqual(L.main(["retire", "--child", CHILD, "--foreground"], FakeSys([])), 0)
        self.assertIn("снимать некого", out.getvalue())


class LauncherTest(unittest.TestCase):
    def test_launcher_of_second_session(self):
        """#324: пусковой скрипт второй сессии — backend-2.sh; без него её пусковой bash не снимается с сессией."""
        for name, ok in (("backend.sh", True), ("backend-2.sh", True), ("successor.sh", True),
                         ("backend-10.sh", False), ("backend-2.shx", False)):
            self.assertEqual(bool(L.LAUNCHER_RE.search(f"bash /tmp/claude-spawn.AbC123/{name}")), ok, name)


class ReapTest(Base):
    def setUp(self):
        super().setUp()
        self.root = self.dir / "proj"
        (self.root / "worktrees" / "x").mkdir(parents=True)
        self.me = os.getpid()
        self.procs = [P(100, 1, 100, "??", TERMINAL), P(700, 100, 700, "ttys001", "claude"),
                      P(self.me, 700, self.me, "??", "python3 lineage.py reap")]
        self.env_l = {}
        self.now = 1.8e9  # часы FakeSys: updatedAt в sessions/*.json — мс от эпохи

    def sess(self, pid, line=None, role="backend", status="idle", idle_h=1.0, cwd=None, start=ST, pstart=None, key=None):
        cmd = "claude" + (f" --settings /x/genome/{role}.json" if role else "")
        cmd += f" Сборка Т3, ключ реестра {key}, роль 7." if key else ""
        self.procs.append(P(pid, 100, pid, f"ttys{pid % 1000:03d}", cmd, start))
        if line:
            self.env_l[pid] = line
        now = self.now
        L.write_json(L.sessions_dir() / f"{pid}.json", {
            "pid": pid, "procStart": pstart or start, "name": f"s-{pid}", "status": status,
            "cwd": str(cwd or self.root / "worktrees" / "x"), "startedAt": (now - 48 * 3600) * 1000,
            "updatedAt": (now - idle_h * 3600) * 1000})

    def reap(self, *args, stdin=None):
        sx = FakeSys(self.procs, env=self.env_l)
        sx.t = self.now
        out = io.StringIO()
        with mock.patch("sys.stdout", out), mock.patch("sys.stderr", out), \
                mock.patch("sys.stdin", stdin or io.StringIO("")):
            rc = L.main(["reap", "--root", str(self.root), *args], sx)
        return rc, out.getvalue(), sx

    def verdicts(self, text):
        return {int(ln.split()[0]): ln for ln in text.splitlines()[1:] if ln.strip()[:1].isdigit()}

    def test_candidates_and_protected(self):
        self.sess(701, line="r.a1", idle_h=2)                       # принят наследником 702
        self.sess(702, line="r.a1.b2", idle_h=0.1)                  # наследник, текущая роль
        L.write_json(L.ldir() / "r.a1.b2.ack", {"pid": 702, "start": ST})
        self.sess(703, line="r.c3", role="plan", idle_h=25)         # простой, не текущая роль plan
        self.sess(704, line="r.x9.d4", role="plan", idle_h=30)      # текущая роль plan (не наследник 703), хоть и простой
        self.sess(705, line="r.e5", role="coord", idle_h=40, cwd="/elsewhere/proj")
        self.sess(706, line="r.f6", role="boards", status="waiting", idle_h=50)
        self.sess(707, line="r.g7", role=None, idle_h=3)             # не роль Т3, простой меньше суток
        self.sess(708, line="r.h8", pstart="Mon Nov  2 10:00:00 2026")  # файл от другого процесса — не в списке
        (L.sessions_dir() / "x.key").write_text("k")
        rc, out, _ = self.reap()
        v = self.verdicts(out)
        self.assertEqual(rc, 0, out)
        self.assertIn("наследник принял", v[701])
        self.assertIn("текущая роль", v[702])
        self.assertIn("простой 25", v[703])
        self.assertIn("текущая роль", v[704])
        self.assertIn("чужой проект", v[705])
        self.assertIn("ждёт ввода", v[706])
        self.assertIn("живая", v[707])
        self.assertNotIn(708, v)
        shown = L.read_json(L.ldir() / "reap-list.json")
        self.assertEqual(sorted(c["pid"] for c in shown["candidates"]), [701, 703])

    def test_second_session_of_a_role_is_not_superseded(self):
        """backend-2 — геном backend и свой ключ: обе сессии — текущие роли, ни одна не кандидат по простою."""
        self.sess(701, line="r.a1", idle_h=30, key="backend")
        self.sess(702, line="r.b2", idle_h=30, key="backend-2")
        self.sess(703, line="r.c3.d4", idle_h=30, key="backend-2")   # наследник другой линии backend-2 — моложе
        self.sess(704, line="r.c3", idle_h=30, key="backend-2")
        L.write_json(L.ldir() / "r.c3.d4.ack", {"pid": 703, "start": ST})
        _, out, _ = self.reap()
        v = self.verdicts(out)
        self.assertIn("текущая роль", v[701])
        self.assertIn("backend-2", v[703])
        self.assertIn("текущая роль", v[703])
        self.assertIn("наследник принял", v[704])
        self.assertIn("простой 30", v[702], "из двух сессий backend-2 текущая — с длинной линией")
        shown = L.read_json(L.ldir() / "reap-list.json")
        self.assertNotIn(701, [c["pid"] for c in shown["candidates"]])

    def test_resumed_session_line_from_transcript(self):
        """--resume теряет TAIBE_LINEAGE: линия — из первого промпта транскрипта по sessionId (05.11, роль 4)."""
        sid = "3904fd53-0ebf-4dcc-a5a9-10b640809dcd"
        self.sess(701, line=None, idle_h=1)
        self.sess(702, line="r.a1", idle_h=30)                         # предшественник, gen 1
        d = L.read_json(L.sessions_dir() / "701.json")
        d["sessionId"] = sid
        L.write_json(L.sessions_dir() / "701.json", d)
        proj = self.dir / "projects" / "-x-proj"
        proj.mkdir(parents=True)
        recs = [{"type": "mode"}, {"type": "user", "isMeta": True, "message": {"content": "Линия: r.zz.zz"}},
                {"type": "user", "message": {"content": "Сборка Т3, ключ реестра backend, роль 4, наследник. Handoff: "
                                             "/h.md — прочитай. Линия: r.a1.b2 (поколение 2) — метка session."}},
                {"type": "user", "message": {"content": [{"type": "text", "text": "Линия: r.q.q"}]}}]
        (proj / f"{sid}.jsonl").write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in recs), encoding="utf-8")
        with mock.patch.dict(os.environ, {"CLAUDE_PROJECTS_DIR": str(self.dir / "projects")}):
            _, out, _ = self.reap()
        v = self.verdicts(out)
        self.assertIn("текущая роль", v[701])                          # линия r.a1.b2 длиннее, чем у 702
        self.assertIn(" 2 ", v[701])
        self.assertIn("сменён наследником (поколение 2)", v[702])  # 701 продолжает линию 702

    def test_superseded_without_ack(self):
        """Наследник той же роли продолжает линию, квитанции нет (--resume, ночные передачи) — кандидат через 1 ч."""
        self.sess(701, line="r.a1", idle_h=2)
        self.sess(702, line="r.a1.b2.c3", idle_h=0.1)
        _, out, _ = self.reap()
        v = self.verdicts(out)
        self.assertIn("сменён наследником (поколение 3)", v[701])
        self.assertIn("текущая роль", v[702])
        self.assertEqual([c["pid"] for c in L.read_json(L.ldir() / "reap-list.json")["candidates"]], [701])

    def test_successor_of_other_product_does_not_supersede(self):
        """OPS-25: линия роли tAIBE под линией роли HR (запуск из сессии HR) — HR не «сменён наследником»."""
        self.sess(701, line="r.a1", idle_h=2)
        self.sess(702, line="r.a1.b2", role="taibe/backend", idle_h=0.1)
        v = self.verdicts(self.reap()[1])
        self.assertNotIn("сменён наследником", v[701])

    def test_superseded_short_idle_kept(self):
        self.sess(701, line="r.a1", idle_h=0.5)
        self.sess(702, line="r.a1.b2", idle_h=0.1)
        self.assertIn("живая", self.verdicts(self.reap()[1])[701])
        _, out, _ = self.reap("--superseded-idle-hours", "0.25")
        self.assertIn("сменён наследником", self.verdicts(out)[701])

    def test_sibling_or_other_role_is_not_successor(self):
        self.sess(701, line="r.a1.b2", idle_h=5)                    # сиблинг: та же длина, другая ветка
        self.sess(702, line="r.a1.c3", idle_h=0.1)
        self.sess(703, line="r.a10.x1", idle_h=0.1)                  # префикс без точки — не наследник r.a1
        self.sess(704, line="r.a1", role="plan", idle_h=5)           # наследник есть, но роли backend
        self.sess(705, line="r.e5", role=None, idle_h=5)             # не роль Т3
        self.sess(706, line="r.e5.f6", role=None, idle_h=0.1)
        v = self.verdicts(self.reap()[1])
        for pid in (701, 704, 705):
            self.assertNotIn("сменён", v[pid])
            self.assertNotIn("кандидат", v[pid])

    def test_superseded_busy_or_waiting_kept(self):
        self.sess(701, line="r.a1", status="busy", idle_h=5)
        self.sess(702, line="r.a1.b2", idle_h=0.1)
        self.sess(703, line="r.c3", role="plan", status="waiting", idle_h=5)
        self.sess(704, line="r.c3.d4", role="plan", idle_h=0.1)
        self.sess(705, line="r.e5", role="coord", status="shell", idle_h=5)  # гоняет команду — не «сменён»
        self.sess(706, line="r.e5.f6", role="coord", idle_h=0.1)
        _, out, _ = self.reap("--superseded-idle-hours", "0")
        v = self.verdicts(out)
        self.assertIn("живая", v[701])
        self.assertIn("ждёт ввода", v[703])
        self.assertIn("живая", v[705])
        self.assertEqual(L.read_json(L.ldir() / "reap-list.json")["candidates"], [])

    def test_prune_old_lineage_records(self):
        old = time.time() - 31 * 86400
        L.ldir().mkdir(parents=True, exist_ok=True)
        for name in ("r.old.json", "r.old.x1y2.ack", "r.old.log", "notes.txt"):
            f = L.ldir() / name
            f.write_text("{}")
            os.utime(f, (old, old))
        fresh = L.ldir() / "r.new.json"
        fresh.write_text("{}")
        _, out, _ = self.reap()
        self.assertIn("удалено: 3", out)
        left = sorted(f.name for f in L.ldir().iterdir())
        self.assertEqual(left, ["notes.txt", "r.new.json", "reap-list.json"])
        (L.ldir() / "r.old2.json").write_text("{}")
        os.utime(L.ldir() / "r.old2.json", (old, old))
        _, out, _ = self.reap("--prune-days", "0")
        self.assertNotIn("удалено", out)
        self.assertTrue((L.ldir() / "r.old2.json").exists())

    def test_long_line_ack_seen_by_reap(self):
        """SE-57: квитанция наследника с линией из 60 сегментов — reap видит приём."""
        self.sess(701, line=LONG_PARENT, idle_h=2)
        self.sess(702, line=LONG_CHILD, idle_h=0.1)
        L.write_json(L.lfile(LONG_CHILD, ".ack"), {"line": LONG_CHILD, "pid": 702, "start": ST})
        rc, out, _ = self.reap()
        self.assertEqual(rc, 0, out)
        self.assertIn("наследник принял", self.verdicts(out)[701])

    def test_prune_migrates_old_long_names(self):
        """SE-57: старые имена линий длиннее 200 символов один раз переходят на короткие; короткие не трогаются."""
        old = "r" + "".join(f".{i:04d}" for i in range(45))   # 227 символов: старое имя ещё помещалось
        L.ldir().mkdir(parents=True, exist_ok=True)
        for ext in (".json", ".ack", ".retire.log"):
            (L.ldir() / (old + ext)).write_text(json.dumps({"line": old}))
        (L.ldir() / "r.a1.json").write_text("{}")
        self.reap()
        left = sorted(f.name for f in L.ldir().iterdir())
        self.assertEqual(left, sorted([L.lfile(old, e).name for e in (".json", ".ack", ".retire.log")]
                                      + ["r.a1.json", "reap-list.json"]))
        self.assertEqual(L.line_records(), [(old, L.lfile(old, ".json")), ("r.a1", L.ldir() / "r.a1.json")])
        self.assertEqual(L.migrate_names(), 0)

    def test_line_subcommand(self):
        sx = FakeSys([P(700, 1, 700, "ttys001", "claude --resume x"), P(self.me, 700, self.me, "??", "python3")])
        with mock.patch.dict(os.environ, {"TAIBE_LINEAGE": ""}), mock.patch("sys.stdout", io.StringIO()) as out:
            self.assertEqual(L.main(["line"], sx), 1)
            sx.env[700] = "r.k1.k2"
            self.assertEqual(L.main(["line"], sx), 0)
        self.assertEqual(out.getvalue().strip(), "r.k1.k2")

    def test_own_session_never_candidate(self):
        self.procs = [q for q in self.procs if q.pid != 700]
        self.sess(700, line="r.me", idle_h=99)
        _, out, _ = self.reap()
        self.assertIn("своя", self.verdicts(out)[700])

    def test_kill_needs_fresh_list(self):
        self.sess(703, line="r.c3", role="plan", idle_h=25)
        self.sess(704, line="r.c3.d4", role="plan", idle_h=1)
        rc, out, sx = self.reap("--kill", "--yes")
        self.assertEqual(rc, 2, out)
        self.assertEqual(sx.sent, [])

    def test_kill_only_listed_and_confirmed(self):
        self.sess(703, line="r.c3", role="plan", idle_h=25)
        self.sess(704, line="r.c3.d4", role="plan", idle_h=1)        # текущая plan — 703 кандидат
        self.reap()
        self.sess(709, line="r.k9", role=None, idle_h=26)            # стал кандидатом после показа
        rc, out, sx = self.reap("--kill")                             # нет tty и нет --yes
        self.assertEqual(rc, 2, out)
        self.assertEqual(sx.sent, [])
        rc, out, sx = self.reap("--kill", "--yes")
        self.assertEqual(rc, 0, out)
        self.assertNotIn(703, sx.p)
        self.assertIn(709, sx.p)
        self.assertIn("claude: ", out)
        rc, out, sx = self.reap("--kill", "--yes")                    # список израсходован
        self.assertEqual(rc, 2, out)

    def test_kill_stale_list(self):
        self.sess(703, line="r.c3", role="plan", idle_h=25)
        self.sess(704, line="r.c3.d4", role="plan", idle_h=1)
        self.assertIn("кандидатов 1", self.reap()[1])
        shown = L.read_json(L.ldir() / "reap-list.json")
        shown["at"] -= L.LIST_TTL + 1
        L.write_json(L.ldir() / "reap-list.json", shown)
        rc, _, sx = self.reap("--kill", "--yes")
        self.assertEqual((rc, sx.sent), (2, []))


FAKE_CLAUDE = r"""
import subprocess, sys, time
mode, lin, child = sys.argv[1:4]
py = sys.executable
if mode == "pred":
    subprocess.Popen(["sleep", "600"])                                   # MCP-сервер: в группе
    subprocess.run(["sh", "-c", "sleep 600 &"])                          # сирота в группе (ppid 1)
    subprocess.Popen([py, "-c", "import time; time.sleep(600)"], process_group=0)  # Bash-инструмент: своя группа
    subprocess.run([py, "-I", lin, "retire", "--child", child, "--role", "backend", "--poll", "0.2",
                    "--timeout", "60"])
elif mode == "succ":
    subprocess.Popen(["sh", "-c", "sleep 600; :", "x", "nerve.py", "tap", "backend"])  # Monitor наследника
    time.sleep(0.3)
    subprocess.run([py, "-I", lin, "ack"])
else:                                                                     # наследник упал сразу после квитанции
    subprocess.run([py, "-I", lin, "ack"])
    sys.exit(0)
time.sleep(600)
"""


@unittest.skipUnless(sys.platform == "darwin", "ps -E и lstart — macOS")
class RealProcessTest(Base):
    """Настоящие процессы. Предшественник — лидер своей группы: потомок в группе, сирота в группе, потомок в своей
    группе, сторож retire. Наследник — такой же «claude» с потомком `… nerve.py tap backend`. osascript — заглушка,
    у процессов нет tty: окна не трогаются."""

    def setUp(self):
        super().setUp()
        osa = self.dir / "osa.sh"
        osa.write_text('#!/bin/sh\necho "$@" >> "%s"\necho "not found"\n' % (self.dir / "osa.log"))
        osa.chmod(0o700)
        os.environ["LINEAGE_OSASCRIPT"] = str(osa)  # Base.setUp патчит os.environ целиком — вернётся в tearDown
        self.real = subprocess.run(["ps", "-o", "comm=", "-p", str(os.getpid())], capture_output=True,
                                   text=True, errors="replace").stdout.strip()
        self.started = []

    def tearDown(self):
        for p in self.started:
            for pid in self.group_and_kids(p.pid) | {p.pid}:
                try:
                    os.kill(pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
            p.wait(timeout=5)
        for ln in subprocess.run(["ps", "-A", "-o", "pid=,command="], capture_output=True, text=True, errors="replace").stdout.splitlines():
            if f"retire --child {CHILD}" in ln and str(L.ldir()) not in ln:  # сторож этого теста (отцеплен, ppid 1)
                env = subprocess.run(["ps", "-E", "-ww", "-o", "command=", "-p", ln.split()[0]], capture_output=True,
                                     text=True, errors="replace").stdout
                if f"TAIBE_LINEAGE_DIR={L.ldir()}" in env:
                    os.kill(int(ln.split()[0]), signal.SIGKILL)
        super().tearDown()

    def spawn(self, line, mode):
        p = subprocess.Popen(["claude", "-I", "-c", FAKE_CLAUDE, mode, os.path.join(HERE, "lineage.py"), CHILD],
                             executable=self.real, env=clean_env(TAIBE_LINEAGE=line), start_new_session=True,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.started.append(p)
        return p

    def alive(self, pid):
        st = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True, errors="replace").stdout.strip()
        return st[:1] not in ("", "Z")

    def wait_log(self, needle, secs=40):
        log = L.ldir() / f"{CHILD}.retire.log"
        until = time.time() + secs
        while time.time() < until:
            text = log.read_text(encoding="utf-8") if log.exists() else ""
            if needle in text:
                return text
            time.sleep(0.2)
        self.fail(f"нет «{needle}» в журнале: {log.read_text(encoding='utf-8') if log.exists() else '—'}")

    def group_and_kids(self, pid):
        out = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,pgid="], capture_output=True, text=True, errors="replace").stdout
        rows = [tuple(map(int, ln.split())) for ln in out.splitlines() if ln.strip()]
        res = {r[0] for r in rows if r[2] == pid}
        res |= L.descendants({r[0]: L.Proc(r[0], r[1], r[2], "", "", "") for r in rows}, pid)
        return res - {pid}

    def test_successor_accepted_predecessor_gone(self):
        pred = self.spawn(PARENT, "pred")
        until = time.time() + 15  # под нагрузкой передний план retire (ps -A ≈0,4 с) ещё в группе — ждём, пока уйдёт
        while len(doomed := self.group_and_kids(pred.pid) | {pred.pid}) != 4 and time.time() < until:
            time.sleep(0.2)
        self.assertEqual(len(doomed), 4, doomed)  # claude, sleep в группе, сирота в группе, потомок в своей группе
        succ = self.spawn(CHILD, "succ")
        text = self.wait_log("TERM")
        time.sleep(0.5)
        self.assertEqual([p for p in doomed if self.alive(p)], [], text)
        self.assertTrue(self.alive(succ.pid), text)
        self.assertTrue(any(self.alive(p) for p in self.group_and_kids(succ.pid)), text)
        # тест-раннер под tmux — предок поддельного claude ведёт к серверу tmux, поэтому «панель», иначе «окно»
        self.assertRegex(text, r"(окно|панель) не трогаю")
        self.assertFalse((self.dir / "osa.log").exists())  # окно не трогали — osascript не звали

    def test_successor_crashed_predecessor_kept(self):
        pred = self.spawn(PARENT, "pred")
        time.sleep(0.5)
        self.spawn(CHILD, "crash")
        text = self.wait_log("предшественника не трогаю")
        self.assertIn("не жив", text)
        self.assertTrue(self.alive(pred.pid), text)


if __name__ == "__main__":
    unittest.main(verbosity=1)
