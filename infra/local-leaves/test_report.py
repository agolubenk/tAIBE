#!/usr/bin/env python3
"""test_report.py: the outcome, summary and render functions of report.py. Run: python3 -I infra/local-leaves/test_report.py"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import report as m  # noqa: E402


class ReportTest(unittest.TestCase):
    def test_accepted(self):
        self.assertEqual(
            m.outcome({"state": "accepted", "attempts": 1, "edited": False}),
            "accepted@1",
        )

    def test_accepted_edit(self):
        self.assertEqual(
            m.outcome({"state": "accepted", "attempts": 2, "edited": True}),
            "accepted@2+edit",
        )

    def test_back_to_claude(self):
        self.assertEqual(
            m.outcome({"state": "back_to_claude", "last_error": "gate_fail"}),
            "back_to_claude:gate_fail",
        )

    def test_open(self):
        self.assertEqual(
            m.outcome({"state": "sent", "attempts": 3}),
            "open:sent",
        )

    def test_summary_five_leaves(self):
        leaves = [
            {"id": "a", "card": "C1"},
            {"id": "b", "card": "C2"},
            {"id": "c", "card": "C3"},
            {"id": "d", "card": "C4"},
            {"id": "e", "card": "C5"},
        ]
        recs = {
            "a": {"state": "accepted", "attempts": 1, "edited": False},
            "b": {"state": "accepted", "attempts": 2, "edited": True},
            "c": {"state": "back_to_claude", "last_error": "gate_fail"},
            "d": {"state": "sent", "attempts": 4},
        }
        self.assertEqual(
            m.summary(leaves, recs),
            {
                "total": 5,
                "accepted": 2,
                "accepted_clean": 1,
                "first_try": 1,
                "back_to_claude": 1,
                "open": 2,
                "clean_share": 0.2,
                "ac4_leaves_ok": False,
            },
        )

    def test_clean_share_half(self):
        leaves = [{"id": "a"}, {"id": "b"}]
        recs = {"a": {"state": "accepted", "attempts": 1, "edited": False}}
        self.assertTrue(m.summary(leaves, recs)["ac4_leaves_ok"])

    def test_clean_share_below_half(self):
        leaves = [{"id": "a"}, {"id": "b"}]
        recs = {"a": {"state": "sent", "attempts": 1}}
        self.assertFalse(m.summary(leaves, recs)["ac4_leaves_ok"])

    def test_empty(self):
        self.assertEqual(
            m.summary([], {}),
            {
                "total": 0,
                "accepted": 0,
                "accepted_clean": 0,
                "first_try": 0,
                "back_to_claude": 0,
                "open": 0,
                "clean_share": 0.0,
                "ac4_leaves_ok": False,
            },
        )

    def test_render(self):
        leaves = [{"id": "a", "card": "C1"}, {"id": "b"}]
        recs = {"a": {"state": "accepted", "attempts": 1, "edited": False}}
        self.assertEqual(
            m.render(leaves, recs),
            "| Leaf | Card | Outcome |\n|---|---|---|\n| a | C1 | accepted@1 |\n| b | - | open:ready |\n\nClean share: 50% (1 of 2). AC-4 leaves: yes.\n",
        )


if __name__ == '__main__':
    unittest.main()
