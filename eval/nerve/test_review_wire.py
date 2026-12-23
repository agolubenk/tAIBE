# -*- coding: utf-8 -*-
"""TB-172 (S23-6): источник `review` — ИИ-ревью по кнопке (review_wire.py)."""
import os
import signal
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import gh_source  # noqa: E402
import review_button  # noqa: E402
import review_wire  # noqa: E402

REPO = "acme/repo"
NOW = datetime(2026, 12, 12, 10, 0, tzinfo=timezone.utc)
OLD = int(NOW.timestamp()) - review_button.RUN_MAX_S - 1     # возраст больше RUN_MAX_S


def pr(number, cross=False, owner="acme", labeled=True):
    return {"number": number, "labels": [{"name": review_button.LABEL}] if labeled else [],
            "isCrossRepository": cross, "headRepository": {"name": "repo"},
            "headRepositoryOwner": {"login": "other" if cross else owner}}


class Ctx:
    def __init__(self, state_dir):
        self.cfg = {"github": {"repo": REPO}, "repo_root": state_dir}
        self.state_dir = state_dir
        self.state = {}
        self.now = NOW
        self.events = []

    def emit(self, key, kind, cls, to, text, src=""):
        self.events.append((key, kind, to))
        return True


class Proc:
    next_pid = 4000

    def __init__(self, cmd, **kw):
        Proc.next_pid += 1
        self.pid = Proc.next_pid
        self.cmd = cmd
        self.kw = kw
        self.code = None

    def poll(self):
        return self.code


class ReviewWireTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ctx = Ctx(self.tmp.name)
        self.prs = []
        self.calls = []
        self.started = []
        review_wire._PROCS.clear()
        self.addCleanup(review_wire._PROCS.clear)
        gh_source._PASS_PRS.pop(REPO, None)
        self.addCleanup(gh_source._PASS_PRS.pop, REPO, None)

        def run(cmd, stdin=None, timeout=30):
            self.calls.append(cmd)
            return 0, self.ps if cmd[0] == "ps" else "", ""

        self.ps = ""

        def popen(cmd, **kw):
            proc = Proc(cmd, **kw)
            self.started.append(proc)
            return proc

        for p in (mock.patch.object(review_wire.sources, "run", run),
                  mock.patch.object(review_wire.subprocess, "Popen", popen)):
            p.start()
            self.addCleanup(p.stop)

    def listed(self):
        """Список открытых PR — как его оставил проход GitHub (gh_source._PASS_PRS)."""
        gh_source._PASS_PRS[REPO] = self.prs

    def test_one_run_at_a_time_and_one_run_per_press(self):
        self.prs = [pr(7), pr(8)]
        self.listed()
        self.assertEqual(review_wire.poll_review(self.ctx), 1)
        self.assertEqual(len(self.started), 1)
        run = self.started[0]
        self.assertEqual(run.cmd[0:2], ["bash", review_wire.RUNNER])
        self.assertEqual(run.cmd[3:], [REPO, run.cmd[4], "7"])
        self.assertTrue(run.kw["start_new_session"])
        self.assertEqual(list(self.ctx.state["review_button"]["marks"]), ["7"])

        self.assertEqual(review_wire.poll_review(self.ctx), 0)     # #7 runs: #8 waits, #7 is not started again
        self.assertEqual(len(self.started), 1)

        run.code = 0                                               # #7 is done, its label is still on (busy)
        self.assertEqual(review_wire.poll_review(self.ctx), 1)
        self.assertEqual(self.started[1].cmd[-1], "8")
        self.assertEqual(sorted(self.ctx.state["review_button"]["marks"]), ["7", "8"])

        self.prs = [pr(8)]                                         # the runner removed the label of #7
        self.listed()
        review_wire.poll_review(self.ctx)
        self.assertEqual(list(self.ctx.state["review_button"]["marks"]), ["8"])

    def test_the_labeled_list_comes_from_the_github_pass_without_an_own_gh_call(self):
        self.prs = [pr(7)]
        self.listed()
        review_wire.poll_review(self.ctx)
        self.assertEqual(len(self.started), 1)
        self.assertEqual([c for c in self.calls if c[:3] == ["gh", "pr", "list"]], [])

    def test_no_github_list_yet_is_an_idle_pass(self):
        self.ctx.state["review_button"] = {"marks": {"7": int(NOW.timestamp())}}
        self.prs = [pr(7)]            # проход GitHub не состоялся: списка нет — ревью без дел, без вызовов
        self.assertEqual(review_wire.poll_review(self.ctx), 0)
        self.assertEqual((self.started, self.calls), ([], []))
        self.assertEqual(list(self.ctx.state["review_button"]["marks"]), ["7"])     # иначе — второй платный прогон

    def edits(self, verb):
        return [c[3] for c in self.calls if c[:3] == ["gh", "pr", verb]]

    def test_a_crashed_run_gives_the_button_back_after_the_grace(self):
        self.prs = [pr(7)]
        self.listed()
        review_wire.poll_review(self.ctx)
        self.started[0].code = 1                                   # крах: метка осталась
        for minutes, edits in ((1, []), (5, []), (7, ["7"])):
            self.ctx.now = NOW + timedelta(minutes=minutes)
            review_wire.poll_review(self.ctx)
            self.assertEqual(self.edits("edit"), edits)
        self.assertEqual(self.edits("comment"), ["7"])
        self.assertEqual([kind for _, kind, _ in self.ctx.events], ["review.stale"])
        self.assertEqual(len(self.started), 1)
        self.assertEqual(self.ctx.state["review_button"], {"marks": {}, "ended": {}})
        self.assertEqual(review_wire.poll_review(self.ctx), 1)     # новое нажатие — новый прогон

    def test_a_failed_removal_of_a_lost_label_keeps_the_mark_and_does_not_comment(self):
        self.ctx.state["review_button"] = {"marks": {"7": OLD}}
        self.prs = [pr(7)]
        self.listed()
        with mock.patch.object(review_wire.sources, "run", lambda cmd, **kw: (1, "", "HTTP 502")):
            self.assertEqual(review_wire.poll_review(self.ctx), 0)
        self.assertEqual(self.edits("comment"), [])
        self.assertEqual(self.ctx.state["review_button"]["marks"], {"7": OLD})

    def test_a_run_of_a_former_daemon_is_known_by_its_command(self):
        run = {"pr": 7, "pid": 4242, "out": "/x/7-1", "at": int(NOW.timestamp()) - 60}
        self.prs = [pr(7), pr(8)]
        self.listed()
        for ps, started in ((f"bash {review_wire.RUNNER} /r {REPO} /x/7-1 7", 0), ("/usr/bin/ssh-agent -l", 1)):
            self.ps = ps
            self.ctx.state["review_button"] = {"marks": {"7": run["at"]}, "run": dict(run)}
            self.assertEqual(review_wire.poll_review(self.ctx), started, ps)

    def test_the_runner_removes_the_same_label(self):
        with open(review_wire.RUNNER, encoding="utf-8") as f:
            self.assertIn(f'label="{review_button.LABEL}"\n', f.read())

    def test_old_run_logs_are_removed(self):
        root = os.path.join(self.tmp.name, "review")
        for i in range(review_wire.KEEP_RUNS + 5):
            os.makedirs(os.path.join(root, f"{900 - i}-{1000 + i}"))
        review_wire._prune(root)
        left = sorted(int(n.split("-")[1]) for n in os.listdir(root))
        self.assertEqual(left, list(range(1005, 1005 + review_wire.KEEP_RUNS)))

    def test_fork_removes_the_label_before_the_comment(self):
        self.prs = [pr(9, cross=True)]
        self.listed()
        self.assertEqual(review_wire.poll_review(self.ctx), 1)
        self.assertEqual(self.started, [])
        edits = [c for c in self.calls if c[:3] in (["gh", "pr", "comment"], ["gh", "pr", "edit"])]
        self.assertEqual(edits[0][:3], ["gh", "pr", "edit"])
        self.assertEqual(edits[0][-2:], ["--remove-label", review_button.LABEL])
        self.assertEqual(edits[1][:4], ["gh", "pr", "comment", "9"])
        self.assertIn(review_button.FORK_COMMENT, edits[1])

    def test_failed_removal_of_a_fork_label_raises_without_a_comment(self):
        self.prs = [pr(9, cross=True)]
        self.listed()

        def run(cmd, stdin=None, timeout=30):
            self.calls.append(cmd)
            return (1, "", "HTTP 502") if cmd[:3] == ["gh", "pr", "edit"] else (0, "", "")

        for _ in range(2):             # каждый проход: снятие без комментария, тихий повтор
            with mock.patch.object(review_wire.sources, "run", run):
                with self.assertRaises(RuntimeError):
                    review_wire.poll_review(self.ctx)
        self.assertEqual(len([c for c in self.calls if c[:3] == ["gh", "pr", "edit"]]), 2)
        self.assertEqual([c for c in self.calls if c[:3] == ["gh", "pr", "comment"]], [])

    def test_a_stale_run_and_a_bad_read_go_to_the_coordinator(self):
        self.ctx.state["review_button"] = {"marks": {"7": OLD}}
        self.prs = [pr(7), {"labels": [{"name": review_button.LABEL}]}]
        self.listed()
        review_wire.poll_review(self.ctx)
        self.assertEqual(self.started, [])
        kinds = sorted(kind for _, kind, _ in self.ctx.events)
        self.assertEqual(kinds, ["review.stale", "review.unknown"])
        self.assertEqual((self.edits("edit"), self.edits("comment")), (["7"], ["7"]))

    def test_a_wedged_run_is_killed_and_the_slot_frees(self):
        self.prs = [pr(7)]
        self.listed()
        review_wire.poll_review(self.ctx)                          # прогон #7 пошёл
        wedged = self.started[0]
        st = self.ctx.state["review_button"]
        st["run"]["at"], st["marks"]["7"] = OLD, OLD               # метка и прогон зависли
        self.prs = [pr(7), pr(8)]
        self.listed()
        killpg = mock.patch.object(review_wire.os, "killpg",
                                   side_effect=lambda pid, sig: setattr(wedged, "code", 0))
        with killpg as k:
            self.assertEqual(review_wire.poll_review(self.ctx), 2)  # слот свободен: #8 стартует, #7 снят
            k.assert_called_once_with(wedged.pid, signal.SIGTERM)   # SIGTERM хватило: SIGKILL не нужен
        self.assertEqual(self.started[1].cmd[-1], "8")
        self.assertEqual(self.ctx.state["review_button"]["run"]["pr"], 8)
        self.assertIn("review.stale", [kind for _, kind, _ in self.ctx.events])
        self.assertEqual(self.ctx.state["review_button"]["marks"], {"8": int(NOW.timestamp())})
        self.assertEqual(self.edits("edit"), ["7"])               # метка #7 снята, второго прогона нет

    def test_a_wedged_run_of_a_former_daemon_is_dead_and_gets_no_signal(self):
        self.ctx.state["review_button"] = {"marks": {}, "run": {"pr": 7, "pid": 4242, "out": "/x", "at": OLD}}
        self.prs = [pr(8)]
        self.listed()
        with mock.patch.object(review_wire.os, "killpg", side_effect=AssertionError("killpg")), \
             mock.patch.object(review_wire.os, "kill", side_effect=AssertionError("kill")):
            self.assertEqual(review_wire.poll_review(self.ctx), 1)  # команда pid не наша: сигнала нет
        self.assertEqual(self.started[0].cmd[-1], "8")
        self.assertEqual(self.ctx.state["review_button"]["run"]["pr"], 8)

    def test_the_kill_escalates_to_sigkill_after_the_grace(self):
        self.prs = [pr(7)]
        self.listed()
        review_wire.poll_review(self.ctx)
        st = self.ctx.state["review_button"]
        st["run"]["at"], st["marks"]["7"] = OLD, OLD
        self.prs = [pr(7)]
        self.listed()
        sigs = []
        with mock.patch.object(review_wire, "KILL_GRACE_S", 0), \
             mock.patch.object(review_wire.os, "killpg", side_effect=lambda pid, sig: sigs.append(sig)):
            review_wire.poll_review(self.ctx)
        self.assertEqual(sigs, [signal.SIGTERM, signal.SIGKILL])
        self.assertNotIn("run", self.ctx.state["review_button"])   # прогон забыт, событие ушло
        self.assertIn("review.stale", [kind for _, kind, _ in self.ctx.events])


if __name__ == "__main__":
    unittest.main()
