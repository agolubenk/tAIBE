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
    def test_two_lenses_on_gpt_oss(self):
        """Owner decision taibe-d-leaves-lenses-0312 = a: correctness and tests on gpt-oss:20b, no simplicity lens."""
        self.assertEqual([(lens["id"], lens["model"], lens["think"]) for lens in review.LENSES],
                         [("correctness", "gpt-oss:20b", "low"), ("tests", "gpt-oss:20b", "low")])
        self.assertEqual(review.LENSES[0]["options"], review.LENSES[1]["options"])
        self.assertNotIn("blocks", review.LENSES[0])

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

    def test_return_requires_a_probe_that_separates_the_diff_from_the_base(self):
        """OPS-149: a probe with a wrong fixture prints DEFECT on both trees and confirms nothing."""
        self.assertIn("OK before the diff", review.RETURN)
        self.assertIn("wrong fixture", review.RETURN)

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

    def test_parse_rejects_malformed_findings_in_approve(self):
        for findings in ('null', '[null]', '[{"severity":"minor","what":"x"}]',
                         '[{"severity":"major","where":"a.py:1","what":""}]'):
            with self.subTest(findings=findings), self.assertRaises(review.BadVerdict):
                review.parse(f'{{"verdict":"approve","findings":{findings}}}')

    def test_parse_accepts_approve_without_findings_key(self):
        self.assertEqual(review.parse('{"verdict": "approve"}'),
                         {"verdict": "approve", "findings": []})

    def test_parse_rejects_scalar_findings(self):
        for findings in ('5', '"none"', '{}'):
            with self.subTest(findings=findings), self.assertRaises(review.BadVerdict):
                review.parse(f'{{"verdict":"approve","findings":{findings}}}')

    def test_parse_rejects_more_than_eight_findings_and_non_string_fields(self):
        many = "[" + ",".join('{"severity":"minor","where":"a.py:1","what":"x"}' for _ in range(9)) + "]"
        for findings in (many, '[{"severity":"minor","where":5,"what":"x"}]',
                         '[{"severity":"minor","where":"a.py:1","what":7}]'):
            with self.subTest(findings=findings[:40]), self.assertRaises(review.BadVerdict):
                review.parse(f'{{"verdict":"approve","findings":{findings}}}')

    def test_parse_approve_with_major_becomes_changes(self):
        text = MAJOR.replace('"changes"', '"approve"')
        self.assertEqual(review.parse(text)["verdict"], "changes")

    def test_decide_blocks_only_confirmed(self):
        ok = review.parse(APPROVE)
        self.assertEqual(review.decide({"correctness": ok, "tests": ok})["step"], "pass")
        unconfirmed = review.parse(MAJOR)
        d = review.decide({"correctness": ok, "tests": unconfirmed})
        self.assertEqual((d["step"], len(d["notes"])), ("pass", 2))
        confirmed = review.parse(MAJOR)
        confirmed["findings"][0]["confirmed"] = True
        d = review.decide({"correctness": ok, "tests": confirmed})
        self.assertEqual((d["step"], d["blocking"][0]["lens"], d["notes"][0]["severity"]),
                         ("changes", "tests", "minor"))
        d = review.decide({"correctness": confirmed, "tests": None})
        self.assertEqual((d["step"], d["blocking"][0]["lens"]), ("changes", "correctness"))

    def test_quorum_is_both_lenses(self):
        """Spec v0.8: a leaf without a verdict of one of the 2 lenses goes to Claude as no_quorum."""
        ok = review.parse(APPROVE)
        d = review.decide({"correctness": ok, "tests": None})
        self.assertEqual((d["step"], d["missing"]), ("no_quorum", ["tests"]))
        d = review.decide({"correctness": None, "tests": None})
        self.assertEqual((d["step"], d["missing"]), ("no_quorum", ["correctness", "tests"]))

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
