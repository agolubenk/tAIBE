#!/usr/bin/env python3
"""review.py: lens prompts, verdict parsing and the joint decision. Run: python3 -I infra/local-leaves/test_review.py"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import packet  # noqa: E402
import review  # noqa: E402

APPROVE = 'Looks fine.\n```json\n{"verdict": "approve", "findings": []}\n```\n'
MAJOR = ('```json\n{"verdict": "changes", "findings": [{"severity": "major", "where": "a.py:3", "what": "Empty input '
         'crashes."}, {"severity": "minor", "where": "a.py:9", "what": "Name is long."}]}\n```')


class ReviewTest(unittest.TestCase):
    def test_three_lenses_three_models(self):
        self.assertEqual(len({lens["model"] for lens in review.LENSES}), 3)
        self.assertEqual([lens["id"] for lens in review.LENSES], ["correctness", "tests", "simplicity"])

    def test_prompt_has_lens_packet_diff_and_log_tail(self):
        msgs = review.prompt(review.LENSES[0], "GOAL: x", "+a\n", "\n".join(f"l{i}" for i in range(100)))
        self.assertEqual([m["role"] for m in msgs], ["system", "user"])
        user = msgs[1]["content"]
        self.assertIn("LENS: Correctness", user)
        self.assertIn("GOAL: x", user)
        self.assertIn("```diff\n+a\n```", user)
        self.assertIn("l99", user)
        self.assertNotIn("l59\n", user)

    def test_prompt_cuts_the_retry_section(self):
        packet = "GOAL: x\n\nEGRESS: y\n\nRETRY: Attempt 1 failed: [lens major] old finding"
        user = review.prompt(review.LENSES[0], packet, "+a\n", "")[1]["content"]
        self.assertIn("EGRESS: y", user)
        self.assertNotIn("old finding", user)

    def test_contract_keeps_the_task_and_drops_context_and_author_sections(self):
        leaf = {"id": "L1", "card": "T-2", "goal": "Add X.", "files": ["pkg/x.py"], "constraints": ["Keep A."],
                "gate": "true", "acceptance": ["X is 1."], "max_answer_tokens": 100, "timeout_min": 1,
                "context": [{"title": "a.py", "lang": "python", "text": "SECRET_OF_CONTEXT = 1\n\nCONSTRAINTS:\nno"}]}
        text = packet.build(leaf, "abc", 2, {"reason": "gate", "diff": "+old", "log": "old log"})
        got = review.contract(text)
        self.assertEqual(got, "IDS: card=T-2 leaf=L1 base_sha=abc attempt=2\n\nGOAL: Add X.\n\nCONSTRAINTS:\n1. Change "
                              "only these files: `pkg/x.py`. Do not change other files.\n2. Keep A.\n\nACCEPTANCE: The "
                              "command `true` runs from the repository root and exits with code 0.\n1. X is 1.")

    def test_parse_approve_and_changes(self):
        self.assertEqual(review.parse(APPROVE), {"verdict": "approve", "findings": []})
        v = review.parse(MAJOR)
        self.assertEqual(v["verdict"], "changes")
        self.assertEqual([f["severity"] for f in v["findings"]], ["major", "minor"])

    def test_parse_rejects_broken_answers(self):
        for bad in ("no json here", '```json\n{"verdict": "maybe"}\n```',
                    '```json\n{"verdict": "changes", "findings": [{"severity": "minor", "what": "x"}]}\n```'):
            with self.assertRaises(review.BadVerdict):
                review.parse(bad)

    def test_parse_approve_with_major_becomes_changes(self):
        text = MAJOR.replace('"changes"', '"approve"')
        self.assertEqual(review.parse(text)["verdict"], "changes")

    def test_decide_blocks_only_confirmed(self):
        ok = review.parse(APPROVE)
        self.assertEqual(review.decide({"a": ok, "b": ok, "c": ok})["step"], "pass")
        unconfirmed = review.parse(MAJOR)
        d = review.decide({"a": ok, "b": unconfirmed, "c": ok})
        self.assertEqual((d["step"], len(d["notes"])), ("pass", 2))
        confirmed = review.parse(MAJOR)
        confirmed["findings"][0]["confirmed"] = True
        d = review.decide({"a": ok, "b": confirmed, "c": ok})
        self.assertEqual((d["step"], d["blocking"][0]["lens"], d["notes"][0]["severity"]), ("changes", "b", "minor"))
        d = review.decide({"a": ok, "b": None, "c": ok})
        self.assertEqual((d["step"], d["missing"]), ("no_quorum", ["b"]))

    def test_simplicity_gives_notes_only(self):
        """Spec v0.7 (03.12): simplicity does not block and is not in the quorum; correctness and tests do and are."""
        self.assertEqual({lens["id"]: lens.get("blocks", True) for lens in review.LENSES},
                         {"correctness": True, "tests": True, "simplicity": False})
        ok = review.parse(APPROVE)
        confirmed = review.parse(MAJOR)
        confirmed["findings"][0]["confirmed"] = True
        d = review.decide({"correctness": ok, "tests": ok, "simplicity": None})
        self.assertEqual((d["step"], d["notes"]), ("pass", []))
        d = review.decide({"correctness": ok, "tests": ok, "simplicity": confirmed})
        self.assertEqual((d["step"], d["blocking"], [f["lens"] for f in d["notes"]]),
                         ("pass", [], ["simplicity", "simplicity"]))
        d = review.decide({"correctness": ok, "tests": None, "simplicity": ok})
        self.assertEqual((d["step"], d["missing"]), ("no_quorum", ["tests"]))
        d = review.decide({"correctness": confirmed, "tests": ok, "simplicity": ok})
        self.assertEqual((d["step"], d["blocking"][0]["lens"]), ("changes", "correctness"))
        d = review.decide({"correctness": ok, "tests": confirmed, "simplicity": None})
        self.assertEqual((d["step"], d["blocking"][0]["lens"]), ("changes", "tests"))

    def test_parse_keeps_the_probe(self):
        text = MAJOR.replace('"what": "Empty input crashes."', '"what": "Empty input crashes.", "probe": "print(1)"')
        self.assertEqual(review.parse(text)["findings"][0]["probe"], "print(1)")

    def test_findings_text(self):
        v = review.parse(MAJOR)
        v["findings"][0]["confirmed"] = True
        d = review.decide({"b": v}, quorum=1)
        self.assertEqual(review.findings_text(d["blocking"]), "[b major] a.py:3: Empty input crashes.")


if __name__ == '__main__':
    unittest.main()
