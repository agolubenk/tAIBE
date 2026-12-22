#!/usr/bin/env python3
"""test_state.py: checks the leaf-state machine and tree helpers. Run: python3 -I infra/local-leaves/test_state.py"""
import copy
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import state as m  # noqa: E402



def returned(rec=None):
    """One attempt up to the answer: send, start, answer."""
    r = m.new() if rec is None else rec
    for event in ("send", "start", "answer"):
        r = m.step(r, event)
    return r


class StateTest(unittest.TestCase):
    def test_new(self):
        self.assertEqual(m.new(), {"state": "ready", "attempts": 0, "last_error": None, "edited": False, "history": []})

    def test_ready_send_sent(self):
        r = m.step(m.new(), "send")
        self.assertEqual(r["state"], "sent")
        self.assertEqual(r["attempts"], 1)
        self.assertEqual(r["history"], [["ready", "send"]])

    def test_sent_start_running(self):
        r = m.step(m.step(m.new(), "send"), "start")
        self.assertEqual(r["state"], "running")
        self.assertEqual(r["history"], [["ready", "send"], ["sent", "start"]])

    def test_running_answer_returned(self):
        r = m.step(m.step(m.step(m.new(), "send"), "start"), "answer")
        self.assertEqual(r["state"], "returned")
        self.assertEqual(r["history"], [["ready", "send"], ["sent", "start"], ["running", "answer"]])

    def test_sent_answer_returned(self):
        r = m.step(m.step(m.new(), "send"), "answer")
        self.assertEqual(r["state"], "returned")
        self.assertEqual(r["history"], [["ready", "send"], ["sent", "answer"]])

    def test_returned_gate_ok(self):
        r = m.step(returned(), "gate_ok")
        self.assertEqual(r["state"], "gate_ok")

    def test_gate_ok_accept(self):
        r = m.step(m.step(returned(), "gate_ok"), "accept")
        self.assertEqual(r["state"], "accepted")

    def test_full_path(self):
        r = m.new()
        for event in ("send", "start", "answer", "gate_ok", "accept"):
            r = m.step(r, event)
        self.assertEqual(r["state"], "accepted")
        self.assertEqual(r["attempts"], 1)
        self.assertEqual(r["history"], [["ready", "send"], ["sent", "start"], ["running", "answer"], ["returned", "gate_ok"], ["gate_ok", "accept"]])

    def test_gate_fail_retry_first(self):
        r = m.step(returned(), "gate_fail")
        self.assertEqual(r["state"], "ready")
        self.assertEqual(r["attempts"], 1)
        self.assertEqual(r["last_error"], "gate_fail")

    def test_gate_fail_retry_third(self):
        r = m.step(returned(), "gate_fail")
        r = m.step(returned(r), "gate_fail")
        r = m.step(returned(r), "gate_fail")
        self.assertEqual(r["state"], "back_to_claude")
        self.assertEqual(r["attempts"], 3)
        self.assertEqual(r["last_error"], "gate_fail")

    def test_bad_diff_retry(self):
        r = m.step(m.step(m.step(m.new(), "send"), "start"), "answer")
        r = m.step(r, "bad_diff")
        self.assertEqual(r["state"], "ready")
        self.assertEqual(r["last_error"], "bad_diff")

    def test_extra_file_back_to_claude(self):
        r = m.step(m.step(m.step(m.new(), "send"), "start"), "answer")
        r = m.step(r, "extra_file")
        self.assertEqual(r["state"], "back_to_claude")
        self.assertEqual(r["last_error"], "extra_file")

    def test_extra_file_back_to_claude_attempts(self):
        r = m.step(returned(), "extra_file")
        self.assertEqual(r["state"], "back_to_claude")
        self.assertEqual(r["attempts"], 1)

    def test_accept_stores_edited(self):
        r = m.step(m.step(returned(), "gate_ok"), "accept", edited=True)
        self.assertEqual(r["state"], "accepted")
        self.assertEqual(r["edited"], True)

    def test_reject_back_to_claude(self):
        r = m.step(m.step(returned(), "gate_ok"), "reject")
        self.assertEqual(r["state"], "back_to_claude")
        self.assertEqual(r["last_error"], "reject")

    def test_pause_resume(self):
        r = m.step(m.new(), "pause")
        self.assertEqual(r["state"], "paused")
        self.assertEqual(m.step(r, "resume")["state"], "ready")

    def test_invalid_transition(self):
        with self.assertRaises(m.InvalidTransition) as ctx:
            m.step(m.new(), "accept")
        self.assertEqual(str(ctx.exception), "ready --accept-->")

    def test_step_immutable(self):
        before = copy.deepcopy(m.new())
        m.step(m.new(), "send")
        self.assertEqual(before, m.new())

    def test_pause_dependents_immutable(self):
        leaves = [{"id": "a", "after": []}, {"id": "b", "after": ["a"]}]
        recs = {"a": m.step(m.new(), "send")}
        before = copy.deepcopy(recs)
        m.pause_dependents(leaves, recs, "a")
        self.assertEqual(before, recs)

    def test_resume_dependents_immutable(self):
        leaves = [{"id": "a", "after": []}, {"id": "b", "after": ["a"]}]
        recs = {"a": m.step(m.new(), "send"), "b": m.step(m.new(), "pause")}
        before = copy.deepcopy(recs)
        m.resume_dependents(leaves, recs, "a")
        self.assertEqual(before, recs)

    def test_next_ready_first(self):
        leaves = [{"id": "a", "after": []}, {"id": "b", "after": []}]
        self.assertEqual(m.next_ready(leaves, {"a": m.new(), "b": m.new()}), "a")

    def test_next_ready_skips_dependency(self):
        leaves = [{"id": "b", "after": ["a"]}, {"id": "a", "after": []}]
        self.assertEqual(m.next_ready(leaves, {}), "a")

    def test_next_ready_no_record_is_ready(self):
        leaves = [{"id": "a", "after": []}]
        self.assertEqual(m.next_ready(leaves, {}), "a")

    def test_next_ready_none(self):
        leaves = [{"id": "a", "after": []}]
        recs = {"a": m.step(m.new(), "send")}
        self.assertIsNone(m.next_ready(leaves, recs))

    def test_next_ready_requires_accepted(self):
        leaves = [{"id": "a", "after": []}, {"id": "b", "after": ["a"]}]
        recs = {"a": m.step(m.step(m.new(), "send"), "start")}
        self.assertIsNone(m.next_ready(leaves, recs))

    def test_dependents_transitive(self):
        leaves = [{"id": "a", "after": []}, {"id": "b", "after": ["a"]}, {"id": "c", "after": ["b"]}]
        self.assertEqual(m.dependents(leaves, "a"), ["b", "c"])

    def test_dependents_list_order(self):
        leaves = [{"id": "a", "after": []}, {"id": "b", "after": ["a"]}, {"id": "c", "after": ["a"]}]
        self.assertEqual(m.dependents(leaves, "a"), ["b", "c"])

    def test_dependents_skips_self(self):
        leaves = [{"id": "a", "after": []}]
        self.assertEqual(m.dependents(leaves, "a"), [])

    def test_pause_dependents_only_ready(self):
        leaves = [{"id": "a", "after": []}, {"id": "b", "after": ["a"]}, {"id": "c", "after": ["a"]}]
        recs = {"a": m.step(m.new(), "send"), "b": m.new(), "c": m.step(m.new(), "pause")}
        out = m.pause_dependents(leaves, recs, "a")
        self.assertEqual(out["b"]["state"], "paused")
        self.assertEqual(out["c"]["state"], "paused")

    def test_pause_dependents_new_record(self):
        leaves = [{"id": "a", "after": []}, {"id": "b", "after": ["a"]}]
        out = m.pause_dependents(leaves, {}, "a")
        self.assertEqual(out["b"]["state"], "paused")

    def test_resume_dependents_only_paused(self):
        leaves = [{"id": "a", "after": []}, {"id": "b", "after": ["a"]}, {"id": "c", "after": ["a"]}]
        recs = {"a": m.step(m.new(), "send"), "b": m.step(m.new(), "pause"), "c": m.step(m.new(), "send")}
        out = m.resume_dependents(leaves, recs, "a")
        self.assertEqual(out["b"]["state"], "ready")
        self.assertEqual(out["c"]["state"], "sent")


if __name__ == '__main__':
    unittest.main()
