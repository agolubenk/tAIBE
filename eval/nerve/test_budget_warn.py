#!/usr/bin/env python3
"""OPS-36: метка budget.warn от Нерва — файл состояния для хука context-threshold.py."""
import json
import os
import tempfile
import unittest

import actions


class BudgetWarnFileTest(unittest.TestCase):
    def test_write_budget_warn(self):
        with tempfile.TemporaryDirectory() as d:
            old = os.environ.get("CTX_BUDGET_DIR")
            os.environ["CTX_BUDGET_DIR"] = d
            try:
                actions._write_budget_warn(["backend", "coord"], "окно 5 ч израсходовано на 80%", "2026-12-25T10:00")
                with open(os.path.join(d, "warn.json"), encoding="utf-8") as fh:
                    raw = json.load(fh)
                self.assertEqual(raw, {"at": "2026-12-25T10:00", "roles": ["backend", "coord"],
                                       "text": "окно 5 ч израсходовано на 80%"})
            finally:
                if old is None:
                    os.environ.pop("CTX_BUDGET_DIR", None)
                else:
                    os.environ["CTX_BUDGET_DIR"] = old


if __name__ == "__main__":
    unittest.main()
