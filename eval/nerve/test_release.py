#!/usr/bin/env python3
"""Tests of release.py (SE-60 S60-2): the source «release» — CI of a row, mode text, one pass of the document.
Run: python3 -I eval/nerve/test_release.py"""
import copy
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается
import release  # noqa: E402
import release_doc  # noqa: E402
import release_inbox  # noqa: E402
import sources  # noqa: E402
from journal import DIGEST, Journal, read_from  # noqa: E402
from test_nerve import CFG, FakeCtx  # noqa: E402

H5, H7 = "5" * 40, "7" * 40
AT = "2026-12-03T08:00:00Z"


def pr(head, quorum_at):
    return {"head": head, "ready": True, "quorum_at": quorum_at, "approved": ["r1", "r4", "r6"],
            "checks": ["SUCCESS"], "mergeable": "MERGEABLE"}


class CiModeTest(unittest.TestCase):
    def test_ci_of(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        ctx = FakeCtx(d)
        self.assertEqual([release.ci_of(ctx, {"checks": c}) for c in (["SUCCESS", "SKIPPED"], ["FAILURE", "SUCCESS"],
                                                                      ["IN_PROGRESS"])], ["ok", "failure", "pending"])

    def test_mode_text(self):
        self.assertEqual(release.mode_text({"mode": "owner_item", "note": "нет github.merge"}),
                         "owner_item (нет github.merge)")
        self.assertEqual(release.mode_text({"mode": "control", "note": ""}), "control")


class PollReleaseTest(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d, True)
        self.ctx = FakeCtx(self.d)
        self.ctx.state_dir = self.d
        self.ctx.state["github"] = {"prs": {"5": pr(H5, "2026-12-03T10:00:00Z"), "7": pr(H7, "2026-12-03T09:00:00Z")}}
        self.path = os.path.join(self.d, release_doc.DOC)
        self.calls, self.gh = [], (0, "", "")
        real = sources.run

        def fake(cmd, *args, **kwargs):
            self.calls.append(cmd)
            return self.gh

        sources.run = fake
        self.addCleanup(setattr, sources, "run", real)

    def doc(self):
        return release_doc.load_doc(self.path)

    def events(self):
        return [r for r in read_from(os.path.join(self.d, "j.jsonl"), 0)[0] if r.get("kind") == "release.decision"]

    def old_journal(self, *decisions):
        j = Journal(os.path.join(self.d, "journal.jsonl"))
        for i, (n, d) in enumerate(decisions):
            j.emit(f"release:decision:{i}", "release.decision", DIGEST, [], "t", "release", pr=n, d=d, why="x",
                   by="r.a", at=AT)

    def test_two_ready_prs_by_quorum_time_without_gh(self):
        self.assertIsNone(release.poll_release(self.ctx))
        doc = self.doc()
        self.assertEqual((doc["mode"], doc["order"], doc["decisions"]), ("owner_item (нет github.merge)", [7, 5], {}))
        self.assertEqual(doc["rows"][0], {"pr": 5, "head": H5, "lenses": ["r1", "r4", "r6"], "ci": "ok",
                                          "merge": "MERGEABLE", "via": "m", "why": "режим owner_item"})
        self.assertEqual(self.calls, [])

    def test_second_pass_without_change_keeps_version_and_file(self):
        release.poll_release(self.ctx)
        version, mtime = self.doc()["version"], os.stat(self.path).st_mtime_ns
        self.ctx.now = self.ctx.now.replace(hour=self.ctx.now.hour + 1)
        release.poll_release(self.ctx)
        self.assertEqual((self.doc()["version"], os.stat(self.path).st_mtime_ns), (version, mtime))

    def test_inbox_request_goes_to_the_journal_and_the_document(self):
        req = release_inbox.request(5, "hold", "ждём #7", "r.zsc6", AT)
        release_inbox.append(self.d, req)
        release.poll_release(self.ctx)
        events = self.events()
        self.assertEqual(len(events), 1)
        self.assertEqual((events[0]["to"], events[0]["key"], events[0]["pr"], events[0]["d"]),
                         ([], f"release:decision:{req['id']}", 5, "hold"))
        doc = self.doc()
        self.assertEqual((doc["decisions"], doc["order"]),
                         ({"5": {"d": "hold", "why": "ждём #7", "by": "r.zsc6", "at": AT}}, [7]))
        self.assertEqual(os.path.getsize(os.path.join(self.d, release_inbox.INBOX)), 0)

    def test_lost_document_takes_the_hold_from_the_journal(self):
        self.old_journal((5, "hold"))
        release.poll_release(self.ctx)
        doc = self.doc()
        self.assertEqual((doc["decisions"]["5"]["d"], doc["order"]), ("hold", [7]))

    def test_hold_then_resume_in_the_journal_gives_no_decision(self):
        self.old_journal((5, "hold"), (5, "resume"))
        release.poll_release(self.ctx)
        self.assertEqual((self.doc()["decisions"], self.doc()["order"]), ({}, [7, 5]))

    def test_control_mode_and_gh_failure_still_writes_the_document(self):
        self.ctx.cfg = copy.deepcopy(CFG)
        self.ctx.cfg["github"]["merge"] = {"mode": "control", "owner_paths": ["infra/"]}
        self.gh = (1, "", "boom")
        with self.assertRaises(RuntimeError) as err:
            release.poll_release(self.ctx)
        self.assertIn("#5: ", str(err.exception))
        self.assertIn("#7: ", str(err.exception))
        doc = self.doc()
        self.assertEqual(doc["mode"], "control")
        self.assertEqual([(r["via"], r["why"]) for r in doc["rows"]], [("m", "файлы не сверены")] * 2)
        self.assertEqual(len(self.calls), 2)

    def test_bad_inbox_line_raises_after_the_good_request(self):
        release_inbox.append(self.d, release_inbox.request(7, "first", "срочно", "r.a", AT))
        with open(os.path.join(self.d, release_inbox.INBOX), "ab") as fh:
            fh.write(b"{bad\n")
        with self.assertRaises(RuntimeError) as err:
            release.poll_release(self.ctx)
        self.assertEqual(str(err.exception), "inbox: 1 bad lines")
        self.assertEqual(self.doc()["decisions"]["7"]["d"], "first")
        self.assertEqual(os.path.getsize(os.path.join(self.d, release_inbox.INBOX)), 0)


if __name__ == "__main__":
    unittest.main()
