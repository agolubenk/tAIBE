#!/usr/bin/env python3
"""Tests of release_inbox.py (SE-60 S60-2): request, inbox file, apply, replay.
Run: python3 -I eval/nerve/test_release_inbox.py"""
import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import release_inbox  # noqa: E402

AT = "2026-12-02T08:00:00Z"


def req(pr=565, d="hold", why="wait for #559", by="r.zsc6", at=AT):
    return release_inbox.request(pr, d, why, by, at)


class RequestTest(unittest.TestCase):
    def test_contract_example_and_id(self):
        r = release_inbox.request(565, "hold", " wait for #559 ", "r.zsc6", AT)
        digest = hashlib.sha1("wait for #559".encode("utf-8")).hexdigest()[:8]
        self.assertEqual(r, {"id": f"{AT}:r.zsc6:565:hold:{digest}", "pr": 565, "d": "hold", "why": "wait for #559",
                             "by": "r.zsc6", "at": AT})

    def test_bad_values(self):
        for args in ((0, "hold", "x"), (True, "hold", "x"), ("5", "hold", "x"), (5, "stop", "x"), (5, "hold", "  "),
                     (5, "hold", ""), (-1, "skip", "x")):
            with self.assertRaises(ValueError, msg=repr(args)):
                release_inbox.request(*args, "r.x", AT)

    def test_why_is_cut_and_by_defaults(self):
        r = release_inbox.request(5, "first", "я" * 300, "  ", AT)
        self.assertEqual((len(r["why"]), r["by"]), (release_inbox.WHY_IN, "?"))
        self.assertTrue(r["id"].startswith(f"{AT}:?:5:first:"))


class ValidTest(unittest.TestCase):
    def test_good_record(self):
        self.assertTrue(release_inbox.valid(req()))
        self.assertTrue(release_inbox.valid(json.loads(json.dumps(req(why="решение")))))

    def test_extra_key_changed_id_or_not_normal(self):
        self.assertFalse(release_inbox.valid(dict(req(), extra=1)))
        self.assertFalse(release_inbox.valid(dict(req(), id="x")))
        self.assertFalse(release_inbox.valid(dict(req(), why=" wait for #559")))
        self.assertFalse(release_inbox.valid({k: v for k, v in req().items() if k != "at"}))
        self.assertFalse(release_inbox.valid([req()]))
        self.assertFalse(release_inbox.valid(dict(req(), pr="565")))


class InboxFileTest(unittest.TestCase):
    def setUp(self):
        self.pdir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.pdir, True)
        self.path = os.path.join(self.pdir, release_inbox.INBOX)

    def raw(self, data):
        with open(self.path, "ab") as fh:
            fh.write(data)

    def test_no_file(self):
        self.assertEqual(release_inbox.take(self.pdir), ([], 0, 0))
        release_inbox.done(self.pdir, 10)
        self.assertFalse(os.path.exists(self.path))

    def test_append_and_take_keep_the_order(self):
        a, b = req(pr=1, why="один"), req(pr=2, d="skip")
        release_inbox.append(self.pdir, a)
        release_inbox.append(self.pdir, b)
        size = os.path.getsize(self.path)
        self.assertEqual(release_inbox.take(self.pdir), ([a, b], 0, size))
        with open(self.path, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), json.dumps(a, ensure_ascii=False) + "\n" + json.dumps(b, ensure_ascii=False)
                             + "\n")

    def test_last_line_without_newline_is_not_read_and_bad_lines_are_counted(self):
        a = req(pr=1)
        release_inbox.append(self.pdir, a)
        self.raw(b"{not json\n" + json.dumps(dict(a, id="x")).encode() + b"\n\xff\n")
        size = os.path.getsize(self.path)
        self.raw(json.dumps(req(pr=2)).encode())
        self.assertEqual(release_inbox.take(self.pdir), ([a], 3, size))

    def test_take_does_not_change_the_file_and_done_keeps_the_rest(self):
        release_inbox.append(self.pdir, req(pr=1))
        _, _, size = release_inbox.take(self.pdir)
        self.assertEqual(os.path.getsize(self.path), size)
        late = req(pr=2, d="first")
        release_inbox.append(self.pdir, late)
        self.raw(b'{"half')
        release_inbox.done(self.pdir, size)
        with open(self.path, "rb") as fh:
            self.assertEqual(fh.read(), json.dumps(late).encode() + b'\n{"half')
        self.assertEqual(release_inbox.take(self.pdir)[0], [late])

    def test_done_with_size_zero_does_nothing(self):
        release_inbox.append(self.pdir, req())
        before = os.path.getsize(self.path)
        release_inbox.done(self.pdir, 0)
        self.assertEqual(os.path.getsize(self.path), before)


class ApplyReplayTest(unittest.TestCase):
    def test_hold_then_resume_leaves_no_key(self):
        decisions = {}
        release_inbox.apply(decisions, req(pr=5, d="hold"))
        release_inbox.apply(decisions, req(pr=5, d="resume", why="готово"))
        self.assertEqual(decisions, {})
        release_inbox.apply(decisions, req(pr=5, d="resume", why="ещё раз"))
        self.assertEqual(decisions, {})

    def test_first_replaces_hold_and_why_is_cut(self):
        decisions = {"7": {"d": "skip", "why": "x", "by": "r.a", "at": AT}}
        release_inbox.apply(decisions, req(pr=5, d="hold"))
        release_inbox.apply(decisions, req(pr=5, d="first", why="ж" * 100, by="r.b", at="2026-12-02T09:00:00Z"))
        self.assertEqual(decisions, {"7": {"d": "skip", "why": "x", "by": "r.a", "at": AT},
                                     "5": {"d": "first", "why": "ж" * release_inbox.WHY_DOC, "by": "r.b",
                                           "at": "2026-12-02T09:00:00Z"}})

    def test_replay(self):
        def event(d, why="x", **extra):
            return dict({"seq": 1, "kind": "release.decision", "pr": 5, "d": d, "why": why, "by": "r.a", "at": AT},
                        **extra)

        records = [event("hold"), {"kind": "pr.quorum", "pr": 6, "d": "hold", "why": "x", "by": "r", "at": AT},
                   event("resume"), event("first", pr=True), event("skip", why=""), event("hold", why="снова"),
                   "not a dict", event("first", pr=8)]
        self.assertEqual(release_inbox.replay(records),
                         {"5": {"d": "hold", "why": "снова", "by": "r.a", "at": AT},
                          "8": {"d": "first", "why": "x", "by": "r.a", "at": AT}})


if __name__ == "__main__":
    unittest.main()
