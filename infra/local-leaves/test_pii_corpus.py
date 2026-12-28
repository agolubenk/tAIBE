#!/usr/bin/env python3
"""IDEA-67: golden corpus of the PII detectors in egress.scan. Run: python3 -I infra/local-leaves/test_pii_corpus.py

Every case of fixtures/pii-corpus.json fixes the expected findings of one detector kind (e-mail, phone, Russian
passport, SNILS, bank card by Luhn) or a clean line. infra CI runs this file with the other local-leaves tests
on every change to infra/**.
"""
import json
import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import egress  # noqa: E402

CORPUS = os.path.join(HERE, "fixtures", "pii-corpus.json")
KINDS = ("e-mail", "phone", "passport", "snils", "bank card")
FINDING = re.compile(r"^line \d+: (?:%s|secret \S+)$" % "|".join(re.escape(k) for k in KINDS))


class PiiCorpusTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(CORPUS, encoding="utf-8") as f:
            cls.cases = json.load(f)["cases"]

    def test_corpus_shape_and_detector_coverage(self):
        ids = [case["id"] for case in self.cases]
        self.assertEqual(len(ids), len(set(ids)), "duplicate case ids")
        self.assertGreaterEqual(len(self.cases), 30)
        detectors = {case["detector"] for case in self.cases}
        self.assertLessEqual(detectors, set(KINDS) | {"mixed", "clean"})
        for kind in KINDS:
            with self.subTest(kind):
                positive = [c for c in self.cases if c["detector"] == kind and c["expect"]]
                quiet = [c for c in self.cases if c["detector"] == kind and not c["expect"]]
                self.assertTrue(positive, "no positive case for %s" % kind)
                self.assertTrue(quiet, "no quiet case for %s" % kind)

    def test_corpus_matches_egress_scan(self):
        for case in self.cases:
            with self.subTest(case["id"]):
                got = egress.scan(case["text"])
                self.assertEqual(got, case["expect"])
                for finding in got:
                    self.assertRegex(finding, FINDING)


if __name__ == "__main__":
    unittest.main()
