# -*- coding: utf-8 -*-
"""TB-172 (S23-6): источник `review` — ИИ-ревью по кнопке (review_wire.py)."""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import review_button  # noqa: E402
import review_wire  # noqa: E402

REPO = "acme/repo"
NOW = datetime(2026, 12, 12, 10, 0, tzinfo=timezone.utc)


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
        self.ctx = Ctx(self.tmp.name)
        self.prs = []
        self.calls = []
        self.started = []
        review_wire._PROCS.clear()

        def run(cmd, stdin=None, timeout=30):
            self.calls.append(cmd)
            if cmd[:3] == ["gh", "pr", "list"]:
                return 0, json.dumps(self.prs), ""
            return 0, "", ""

        def popen(cmd, **kw):
            proc = Proc(cmd, **kw)
            self.started.append(proc)
            return proc

        self.patches = [mock.patch.object(review_wire.sources, "run", run),
                        mock.patch.object(review_wire.subprocess, "Popen", popen)]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def test_one_run_at_a_time_and_one_run_per_press(self):
        self.prs = [pr(7), pr(8)]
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
        review_wire.poll_review(self.ctx)
        self.assertEqual(list(self.ctx.state["review_button"]["marks"]), ["8"])

    def test_fork_loses_the_label_with_a_comment_and_no_run(self):
        self.prs = [pr(9, cross=True)]
        self.assertEqual(review_wire.poll_review(self.ctx), 1)
        self.assertEqual(self.started, [])
        edits = [c for c in self.calls if c[:3] in (["gh", "pr", "comment"], ["gh", "pr", "edit"])]
        self.assertEqual(edits[0][:4], ["gh", "pr", "comment", "9"])
        self.assertIn(review_button.FORK_COMMENT, edits[0])
        self.assertEqual(edits[1][-2:], ["--remove-label", review_button.LABEL])

    def test_a_stale_run_and_a_bad_read_go_to_the_coordinator(self):
        self.ctx.state["review_button"] = {"marks": {"7": int(NOW.timestamp()) - review_button.RUN_MAX_S - 1}}
        self.prs = [pr(7), {"labels": [{"name": review_button.LABEL}]}]
        review_wire.poll_review(self.ctx)
        self.assertEqual(self.started, [])
        kinds = sorted(kind for _, kind, _ in self.ctx.events)
        self.assertEqual(kinds, ["review.stale", "review.unknown"])
        self.assertIn("7", self.ctx.state["review_button"]["marks"])

    def test_gh_failure_is_a_source_failure(self):
        with mock.patch.object(review_wire.sources, "run", lambda *a, **k: (1, "", "HTTP 502")):
            with self.assertRaises(RuntimeError):
                review_wire.poll_review(self.ctx)


if __name__ == "__main__":
    unittest.main()
