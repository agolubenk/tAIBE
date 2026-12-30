#!/usr/bin/env python3
"""Tests of release_doc.py (SE-60 S60-2): wait reason, row, pick, order, build, version, file.
Run: python3 -I eval/nerve/test_release_doc.py"""
import copy
import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import release_doc  # noqa: E402

H = "a" * 40
H2 = "b" * 40
THREE = ["r1", "r4", "r6"]


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


class WaitOfTest(unittest.TestCase):
    def test_ready_wins_over_everything(self):
        p = {"ready": True, "head": H, "rebase_head": H, "hold": "конфликт", "changes_by": ["r1"]}
        self.assertEqual(release_doc.wait_of(p, "failure", 3), "")

    def test_rebase_when_the_approves_are_old(self):
        p = {"head": H, "rebase_head": H, "hold": "конфликт", "approved": THREE}
        self.assertEqual(release_doc.wait_of(p, "ok", 3), "rebase")

    def test_empty_head_is_not_rebase(self):
        self.assertEqual(release_doc.wait_of({"head": "", "rebase_head": "", "approved": THREE}, "ok", 3), "кворум")

    def test_hold_text(self):
        self.assertEqual(release_doc.wait_of({"approved": ["a", "b", "c"], "hold": "конфликт"}, "ok", 3), "конфликт")

    def test_hold_that_is_not_a_text_is_skipped(self):
        self.assertEqual(release_doc.wait_of({"head": H, "hold": True, "approved": THREE}, "ok", 3), "кворум")

    def test_ci_pending_and_failure(self):
        p = {"head": H, "approved": THREE}
        self.assertEqual([release_doc.wait_of(p, ci, 3) for ci in ("pending", "failure", "ok")],
                         ["CI pending", "CI failure", "кворум"])

    def test_lenses_short_or_changes(self):
        self.assertEqual(release_doc.wait_of({"head": H, "approved": ["r1", "r4"]}, "ok", 3), "линзы")
        self.assertEqual(release_doc.wait_of({"head": H, "approved": THREE, "changes_by": ["r4"]}, "ok", 3),
                         "линзы")

    def test_else_quorum(self):
        self.assertEqual(release_doc.wait_of({"head": H, "approved": THREE}, "ok", 3), "кворум")


class MakeRowTest(unittest.TestCase):
    def test_contract_example(self):
        p = {"head": "h", "ready": True, "approved": ["a"], "mergeable": "MERGEABLE",
             "route": {"head": "h", "key": "k", "via": "control", "why": ""}}
        self.assertEqual(release_doc.make_row(5, p, "ok", 1, "k"),
                         {"pr": 5, "head": "h", "lenses": ["a"], "ci": "ok", "merge": "MERGEABLE", "via": "control"})

    def test_empty_values_are_left_out_and_merge_defaults_to_unknown(self):
        p = {"head": H, "approved": [], "after": False, "mergeable": ""}
        self.assertEqual(release_doc.make_row(7, p, "", 3, "k"),
                         {"pr": 7, "head": H, "merge": "UNKNOWN", "wait": "линзы"})

    def test_waiting_row_has_no_route_and_marks_old_and_after(self):
        p = {"head": H, "rebase_head": H, "approved": THREE, "after": True,
             "route": {"head": H, "key": "k", "via": "control", "why": ""}}
        self.assertEqual(release_doc.make_row(8, p, "ok", 3, "k"),
                         {"pr": 8, "head": H, "lenses": THREE, "old": True, "ci": "ok", "merge": "UNKNOWN",
                          "wait": "rebase", "after": True})

    def test_route_of_another_head_or_key_is_not_trusted(self):
        for route in ({"head": H2, "key": "k", "via": "control"}, {"head": H, "key": "old", "via": "control"}, None):
            p = {"head": H, "ready": True, "route": route}
            self.assertEqual(release_doc.make_row(9, p, "ok", 3, "k"),
                             {"pr": 9, "head": H, "ci": "ok", "merge": "UNKNOWN", "via": "m",
                              "why": "файлы не сверены"}, route)

    def test_route_without_via_is_m_and_why_is_cut(self):
        p = {"head": H, "ready": True, "route": {"head": H, "key": "k", "why": "x" * 90}}
        row = release_doc.make_row(10, p, "ok", 3, "k")
        self.assertEqual((row["via"], row["why"]), ("m", "x" * release_doc.WHY_MAX))

    def test_size_of_a_row_and_of_a_document(self):
        p = {"head": H, "ready": True, "approved": ["a" * 10, "b" * 10, "c" * 10], "mergeable": "MERGEABLE",
             "route": {"head": H, "key": "k", "via": "m", "why": "режим owner_item"}}
        row = release_doc.make_row(1234, p, "ok", 3, "k")
        self.assertEqual(row["via"], "m")
        self.assertLessEqual(len(compact(row)), 200)
        rows = [dict(row, pr=1000 + i) for i in range(15)]
        doc = {"version": 1764750000, "mode": "owner_item (нет github.merge)", "order": [r["pr"] for r in rows],
               "rows": rows, "decisions": {}}
        self.assertLessEqual(len(compact(doc)), 4096)


class PickOrderTest(unittest.TestCase):
    def test_pick(self):
        known = {"12": {"ready": True}, "3": {"approved": THREE}, "4": {"approved": THREE, "changes_by": ["r1"]},
                 "5": {"approved": ["r1"]}, "100": {}, "6": {"ready": "yes"}}
        self.assertEqual(release_doc.pick(known, {"100": {"d": "hold"}}, 3), ["3", "12", "100"])

    def test_first_before_others_and_skip_last(self):
        rows = [{"pr": 1}, {"pr": 2}, {"pr": 3}]
        known = {"1": {"quorum_at": "2026-12-03T10:00:00"}, "2": {"quorum_at": "2026-12-03T11:00:00"},
                 "3": {"quorum_at": "2026-12-03T09:00:00"}}
        decisions = {"2": {"d": "first", "at": "2026-12-03T12:00:00"}, "3": {"d": "skip"}}
        self.assertEqual(release_doc.order(rows, decisions, known), [2, 1, 3])

    def test_two_first_by_decision_time(self):
        rows = [{"pr": 1}, {"pr": 2}]
        decisions = {"1": {"d": "first", "at": "2026-12-03T12:00:00"}, "2": {"d": "first", "at": "2026-12-03T11:00:00"}}
        self.assertEqual(release_doc.order(rows, decisions, {"1": {}, "2": {}}), [2, 1])

    def test_hold_and_waiting_rows_are_out_of_the_order(self):
        rows = [{"pr": 1}, {"pr": 2, "wait": "линзы"}, {"pr": 3}]
        self.assertEqual(release_doc.order(rows, {"1": {"d": "hold"}}, {"1": {}, "2": {}, "3": {}}), [3])

    def test_ties_by_quorum_at_then_pr_and_missing_time_last(self):
        rows = [{"pr": 9}, {"pr": 4}, {"pr": 7}, {"pr": 2}]
        known = {"9": {"quorum_at": "2026-12-03T10:00:00"}, "4": {"quorum_at": "2026-12-03T10:00:00"},
                 "7": {"quorum_at": "2026-12-03T08:00:00"}, "2": {}}
        self.assertEqual(release_doc.order(rows, {}, known), [7, 4, 9, 2])


class BuildTest(unittest.TestCase):
    def test_build_drops_the_decision_of_a_closed_pr_and_keeps_inputs(self):
        known = {"5": {"head": H, "ready": True, "quorum_at": "2026-12-03T10:00:00",
                       "route": {"head": H, "key": "k", "via": "control", "why": ""}},
                 "6": {"head": H2, "approved": ["r1"]}}
        decisions = {"6": {"d": "hold", "why": "ждём", "by": "r.x", "at": "2026-12-03T09:00:00"},
                     "77": {"d": "first", "why": "x", "by": "r.x", "at": "2026-12-03T09:00:00"}}
        before = copy.deepcopy((known, decisions))
        doc = release_doc.build(known, decisions, "control", lambda p: "ok", 3, "k")
        self.assertEqual(doc, {
            "mode": "control", "order": [5],
            "rows": [{"pr": 5, "head": H, "ci": "ok", "merge": "UNKNOWN", "via": "control"},
                     {"pr": 6, "head": H2, "lenses": ["r1"], "ci": "ok", "merge": "UNKNOWN", "wait": "линзы"}],
            "decisions": {"6": decisions["6"]}})
        self.assertEqual((known, decisions), before)
        self.assertNotIn("version", doc)

    def test_ci_of_gets_the_pr_state(self):
        known = {"5": {"head": H, "ready": True, "ci": "pending"}}
        doc = release_doc.build(known, {}, "owner_item", lambda p: p["ci"], 3, "k")
        self.assertEqual(doc["rows"][0]["ci"], "pending")

    def test_merged_deploy_row_without_text_stays_out_of_order(self):
        """S60-3: строка итога деплоя — не повод снова ставить влитый PR в порядок мёржа."""
        known = {"5": {"head": H, "ready": True}}
        doc = release_doc.build(known, {}, "control", lambda p: "ok", 3, "k", {"7": {"text": "", "outcome": "ok"}})
        self.assertEqual(doc["order"], [5])
        self.assertIn({"pr": 7, "deploy": ""}, doc["rows"])


class VersionTest(unittest.TestCase):
    def test_changed_ignores_version(self):
        a = {"version": 1, "mode": "m", "order": [], "rows": [], "decisions": {}}
        self.assertFalse(release_doc.changed(a, dict(a, version=2)))
        self.assertTrue(release_doc.changed(a, dict(a, order=[5])))
        self.assertTrue(release_doc.changed(None, a))

    def test_next_version(self):
        self.assertEqual(release_doc.next_version(None, 1764750000), 1764750000)
        self.assertEqual(release_doc.next_version(1764750000, 1764750000), 1764750001)
        self.assertEqual(release_doc.next_version(5, 1764750000), 1764750000)


class FileTest(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d, True)
        self.path = os.path.join(self.d, release_doc.DOC)

    def put(self, text):
        with open(self.path, "w", encoding="utf-8") as fh:
            fh.write(text)

    def test_write_then_load(self):
        doc = {"version": 1764750000, "mode": "owner_item", "order": [5],
               "rows": [{"pr": 5, "head": H, "why": "файлы не сверены"}], "decisions": {}}
        release_doc.write_doc(self.path, doc)
        self.assertEqual(release_doc.load_doc(self.path), doc)
        self.assertEqual(os.listdir(self.d), [release_doc.DOC])
        with open(self.path, encoding="utf-8") as fh:
            text = fh.read()
        self.assertEqual(text, json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n")

    def test_load_bad_cases(self):
        self.assertIsNone(release_doc.load_doc(self.path))
        good = {"version": 1, "mode": "m", "order": [], "rows": [], "decisions": {}}
        bad = ["{", "[]", json.dumps(dict(good, version=True)), json.dumps(dict(good, version="1")),
               json.dumps(dict(good, rows={})), json.dumps(dict(good, order=None)),
               json.dumps(dict(good, decisions=[])), json.dumps({k: v for k, v in good.items() if k != "version"})]
        for text in bad:
            self.put(text)
            self.assertIsNone(release_doc.load_doc(self.path), text)
        with open(self.path, "wb") as fh:
            fh.write(b"\xff\xfe")
        self.assertIsNone(release_doc.load_doc(self.path))
        self.put(json.dumps(good))
        self.assertEqual(release_doc.load_doc(self.path), good)


if __name__ == "__main__":
    unittest.main()
