#!/usr/bin/env python3
"""Tests of release_cli.py (SE-60 S60-2): row and show text, age of the Nerve, show, decide, main.
Run: python3 -I eval/nerve/test_release_cli.py"""
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается
import release_cli  # noqa: E402
import release_doc  # noqa: E402
import release_inbox  # noqa: E402
from test_nerve import CFG  # noqa: E402

H = "0123456789" * 4
NOW = datetime(2026, 12, 3, 8, 0, tzinfo=timezone.utc)
ROW = {"pr": 5, "head": H, "lenses": ["r1", "r4"], "ci": "ok", "merge": "MERGEABLE", "via": "control"}
HOLD = {"d": "hold", "why": "ждём #7", "by": "r.zsc6", "at": "2026-12-03T07:00:00Z"}


class RowTextTest(unittest.TestCase):
    def test_full_head_and_control(self):
        self.assertEqual(release_cli.row_text(ROW, None, True),
                         f"#5 {H} · approve r1, r4 · CI ok · MERGEABLE · вливает Контроль")

    def test_short_head_old_lenses_and_wait(self):
        row = dict(ROW, old=True, wait="rebase")
        self.assertEqual(release_cli.row_text(row, None, False),
                         "#5 012345678 · approve r1, r4 (старые) · CI ok · MERGEABLE · ждёт: rebase")

    def test_no_lenses_m_item_after_and_decision(self):
        row = {"pr": 7, "head": H, "ci": "pending", "merge": "UNKNOWN", "via": "m", "why": "режим owner_item",
               "after": True}
        self.assertEqual(release_cli.row_text(row, HOLD, False),
                         "#7 012345678 · approve — · CI pending · UNKNOWN · m-пункт: режим owner_item · "
                         "после мёржа: раздел PR · hold (r.zsc6: ждём #7)")


class ShowTextTest(unittest.TestCase):
    def doc(self, order, rows, decisions=None):
        return {"version": 12, "mode": "control", "order": order, "rows": rows, "decisions": decisions or {}}

    def test_order_waiting_and_pending(self):
        wait = {"pr": 9, "head": H, "ci": "failure", "merge": "MERGEABLE", "wait": "CI failure"}
        pending = [release_inbox.request(9, "skip", "x", "r.a", "2026-12-03T07:00:00Z")]
        text = release_cli.show_text(self.doc([5], [ROW, wait], {"9": HOLD}), pending, "taibe", 3, False)
        self.assertEqual(text.split("\n"), [
            "релиз taibe · v12 · режим control · Нерв: 3 мин назад",
            "порядок:",
            f"1. #5 {H} · approve r1, r4 · CI ok · MERGEABLE · вливает Контроль",
            "ждут:",
            "- #9 012345678 · approve — · CI failure · MERGEABLE · ждёт: CI failure · hold (r.zsc6: ждём #7)",
            "заявки ждут прохода: #9 skip (r.a)"])

    def test_empty_order_default_product_no_pulse_and_stale(self):
        text = release_cli.show_text(self.doc([], []), [], "", None, True)
        self.assertEqual(text.split("\n"), [
            "релиз по умолчанию · v12 · режим control · Нерв: пульса нет — УСТАРЕЛ: Нерв молчит дольше 2 проходов, "
            "сверять gh pr view",
            "порядок: пусто"])

    def test_numbering_follows_the_order(self):
        rows = [dict(ROW, pr=n) for n in (3, 4)]
        lines = release_cli.show_text(self.doc([4, 3], rows), [], "taibe", 1, False).split("\n")
        self.assertEqual([line[:5] for line in lines[2:]], ["1. #4", "2. #3"])


class CliTest(unittest.TestCase):
    def setUp(self):
        self.pdir, self.sdir = tempfile.mkdtemp(), tempfile.mkdtemp()
        for d in (self.pdir, self.sdir):
            self.addCleanup(shutil.rmtree, d, True)
        real = release_cli.context
        release_cli.context = lambda product=None: (CFG, self.pdir, "taibe", self.sdir)
        self.addCleanup(setattr, release_cli, "context", real)

    def beat(self, text):
        with open(os.path.join(self.sdir, "heartbeat"), "w", encoding="utf-8") as fh:
            fh.write(text)

    def put_doc(self, version=3):
        release_doc.write_doc(os.path.join(self.pdir, release_doc.DOC),
                              {"version": version, "mode": "control", "order": [5], "rows": [ROW], "decisions": {}})

    def put_state(self, *prs):
        with open(os.path.join(self.pdir, "state.json"), "w", encoding="utf-8") as fh:
            json.dump({"github": {"prs": {str(n): {"head": H} for n in prs}}}, fh)

    def inbox(self):
        with open(os.path.join(self.pdir, release_inbox.INBOX), encoding="utf-8") as fh:
            return [json.loads(line) for line in fh]

    def test_nerve_age(self):
        self.beat((NOW - timedelta(minutes=2, seconds=30)).isoformat())
        self.assertEqual(release_cli.nerve_age(CFG, self.sdir, NOW), (2, False))
        self.beat((NOW - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"))
        self.assertEqual(release_cli.nerve_age(CFG, self.sdir, NOW), (120, True))
        self.beat("not a time")
        self.assertEqual(release_cli.nerve_age(CFG, self.sdir, NOW), (None, True))
        os.remove(os.path.join(self.sdir, "heartbeat"))
        self.assertEqual(release_cli.nerve_age(CFG, self.sdir, NOW), (None, True))

    def test_show_without_document(self):
        rc, text = release_cli.show(None, None, NOW)
        self.assertEqual((rc, text), (1, "документа нет: Нерв его ещё не собрал или файл битый — сверять gh pr view"))

    def test_show_if_version(self):
        self.put_doc(3)
        self.beat(NOW.isoformat())
        self.assertEqual(release_cli.show(3, None, NOW), (0, ""))
        rc, text = release_cli.show(2, None, NOW)
        self.assertEqual((rc, text.split("\n")[0]), (0, "релиз taibe · v3 · режим control · Нерв: 0 мин назад"))
        self.beat((NOW - timedelta(hours=1)).isoformat())
        rc, text = release_cli.show(3, None, NOW)
        self.assertEqual(rc, 0)
        self.assertIn("УСТАРЕЛ", text)

    def test_decide(self):
        self.put_state(5)
        self.assertEqual(release_cli.decide(6, "hold", "x", None, NOW),
                         (2, "#6: Нерв не видит открытого PR — заявка не записана"))
        self.assertFalse(os.path.exists(os.path.join(self.pdir, release_inbox.INBOX)))
        self.assertEqual(release_cli.decide(5, "hold", "  ", None, NOW)[0], 2)
        os.environ["TAIBE_LINEAGE"] = "r.zsc6"
        self.addCleanup(os.environ.pop, "TAIBE_LINEAGE", None)
        self.assertEqual(release_cli.decide(5, "hold", "ждём #7", None, NOW),
                         (0, "заявка #5 hold записана — Нерв применит её в следующем проходе"))
        self.assertEqual(self.inbox(), [release_inbox.request(5, "hold", "ждём #7", "r.zsc6", "2026-12-03T08:00:00Z")])

    def test_main(self):
        self.put_doc(3)
        self.put_state(5)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.assertEqual(release_cli.main(["show", "--if-version", "3"]), 0)
            self.assertEqual(release_cli.main(["decide", "5", "hold", "x"]), 0)
            self.assertEqual(release_cli.main(["decide", "8", "skip", "x", "--product", "taibe"]), 2)
        self.assertIn("релиз taibe · v3", out.getvalue())
        self.assertIn("заявка #5 hold записана", out.getvalue())
        self.assertEqual(err.getvalue(), "#8: Нерв не видит открытого PR — заявка не записана\n")
        self.assertEqual(len(self.inbox()), 1)


if __name__ == "__main__":
    unittest.main()
