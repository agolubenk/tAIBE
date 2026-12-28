#!/usr/bin/env python3
"""IDEA-65: the staging canary PII run follows the shared canary file and flags a leaky path."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import pii_canary  # noqa: E402


class PiiCanaryTest(unittest.TestCase):
    def test_shared_canaries_are_the_three_pii_kinds(self):
        items = pii_canary.canaries()
        self.assertEqual([c["kind"] for c in items], ["email", "phone", "card"])
        self.assertEqual(len({c["value"] for c in items}), 3)

    def test_every_python_ai_path_blocks_every_canary(self):
        rows = pii_canary.run()
        self.assertEqual({row["path"] for row in rows}, {"local-leaves", "ai-council", "swarm"})
        self.assertEqual(len(rows), 9)
        leaks = [row for row in rows if not row["blocked"]]
        self.assertEqual(leaks, [])

    def test_a_leaky_path_is_reported(self):
        rows = pii_canary.run(paths={"leaky": lambda text, canary: False})
        self.assertEqual(len(rows), 3)
        self.assertTrue(all(not row["blocked"] for row in rows))


if __name__ == "__main__":
    unittest.main()
