#!/usr/bin/env python3
"""test_tree.py: checks validate, order, leaf and parse of tree.py. Run: python3 -I infra/local-leaves/test_tree.py"""
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tree as m  # noqa: E402


class TreeTest(unittest.TestCase):
    def _valid_tree(self):
        return {
            "key": "OPS-99",
            "branch": "feature/OPS-99-tree",
            "model": "m1",
            "defaults": {"max_answer_tokens": 12000, "timeout_min": 15},
            "common": {"constraints": ["c0"], "skeleton": "skeleton text"},
            "leaves": [
                {"id": "L1", "card": "OPS-100", "goal": "g1", "after": [],
                 "context": [{"title": "t", "skeleton": True}],
                 "files": ["infra/x.py"], "constraints": ["c1"],
                 "gate": "python3 -I infra/test_x.py", "acceptance": ["a1"],
                 "max_answer_tokens": 8000},
                {"id": "L2", "card": "OPS-101", "goal": "g2", "after": ["L1"],
                 "context": [{"title": "t", "path": "infra/y.py"}],
                 "files": ["infra/y.py"], "constraints": ["c2"],
                 "gate": "python3 -I infra/test_y.py", "acceptance": ["a2"],
                 "max_answer_tokens": 9000},
                {"id": "L3", "card": "OPS-102", "goal": "g3", "after": [],
                 "context": [{"title": "t", "text": "body", "lang": "text"}],
                 "files": ["infra/z.py"], "constraints": ["c3"],
                 "gate": "python3 -I infra/test_z.py", "acceptance": ["a3"],
                 "max_answer_tokens": 10000},
            ],
        }

    def test_valid_tree(self):
        self.assertEqual(m.validate(self._valid_tree()), [])

    def test_missing_top_key(self):
        tree = self._valid_tree()
        del tree["key"]
        self.assertIn("missing key: key", m.validate(tree))

    def test_no_leaves(self):
        tree = self._valid_tree()
        tree["leaves"] = []
        self.assertIn("no leaves", m.validate(tree))

    def test_missing_leaf_key(self):
        tree = self._valid_tree()
        del tree["leaves"][0]["gate"]
        self.assertIn("L1: missing key: gate", m.validate(tree))

    def test_bad_id(self):
        tree = self._valid_tree()
        tree["leaves"][0]["id"] = "X1"
        self.assertIn("X1: bad id", m.validate(tree))

    def test_duplicate_id(self):
        tree = self._valid_tree()
        tree["leaves"][1]["id"] = "L1"
        self.assertIn("L1: duplicate id", m.validate(tree))

    def test_empty_gate(self):
        tree = self._valid_tree()
        tree["leaves"][0]["gate"] = ""
        self.assertIn("L1: empty gate", m.validate(tree))

    def test_no_files(self):
        tree = self._valid_tree()
        tree["leaves"][0]["files"] = []
        self.assertIn("L1: no files", m.validate(tree))

    def test_unsafe_path(self):
        tree = self._valid_tree()
        tree["leaves"][0]["files"] = ["../x.py"]
        self.assertIn("L1: unsafe path: ../x.py", m.validate(tree))

    def test_v06_tests_and_exact_ok(self):
        tree = self._valid_tree()
        tree["leaves"][0].update(tests=["infra/test_x.py"], exact=["a = b // 60"])
        self.assertEqual(m.validate(tree), [])
        self.assertEqual(m.leaf(tree, "L1")["tests"], ["infra/test_x.py"])

    def test_v06_test_file_in_files(self):
        tree = self._valid_tree()
        tree["leaves"][0]["tests"] = ["infra/x.py"]
        self.assertEqual(m.validate(tree), ["L1: test file in files: infra/x.py"])

    def test_v06_unsafe_test_path(self):
        tree = self._valid_tree()
        tree["leaves"][0]["tests"] = ["/etc/test_x.py"]
        self.assertEqual(m.validate(tree), ["L1: unsafe path: /etc/test_x.py"])

    def test_v06_bad_types(self):
        tree = self._valid_tree()
        tree["leaves"][0].update(tests="infra/test_x.py", exact=[""])
        self.assertEqual(m.validate(tree), ["L1: tests is not a list of non-empty strings",
                                            "L1: exact is not a list of non-empty strings"])

    def test_bad_context_item(self):
        tree = self._valid_tree()
        tree["leaves"][0]["context"] = [{"title": "t", "path": 5}]
        self.assertIn("L1: bad context item 0", m.validate(tree))

    def test_unknown_after(self):
        tree = self._valid_tree()
        tree["leaves"][1]["after"] = ["L9"]
        self.assertIn("L2: unknown after L9", m.validate(tree))

    def test_after_itself(self):
        tree = self._valid_tree()
        tree["leaves"][0]["after"] = ["L1"]
        self.assertIn("L1: after itself", m.validate(tree))

    def test_out_of_range(self):
        tree = self._valid_tree()
        tree["leaves"][0]["max_answer_tokens"] = 99999
        self.assertIn("L1: max_answer_tokens out of range", m.validate(tree))

    def test_cycle(self):
        tree = self._valid_tree()
        tree["leaves"][0]["after"] = ["L2"]
        tree["leaves"][1]["after"] = ["L1"]
        self.assertIn("cycle: L1 -> L2 -> L1", m.validate(tree))

    def test_skeleton_context_ok(self):
        tree = self._valid_tree()
        tree["common"] = {"skeleton": "sk"}
        tree["leaves"][0]["context"] = [{"title": "t", "skeleton": True}]
        self.assertEqual(m.validate(tree), [])

    def test_skeleton_context_missing(self):
        tree = self._valid_tree()
        tree["common"] = {}
        tree["leaves"][0]["context"] = [{"title": "t", "skeleton": True}]
        self.assertIn("L1: bad context item 0", m.validate(tree))

    def test_order(self):
        tree = self._valid_tree()
        self.assertEqual(m.order(tree), ["L1", "L2", "L3"])

    def test_leaf_merges_defaults(self):
        tree = self._valid_tree()
        result = m.leaf(tree, "L1")
        self.assertEqual(result["max_answer_tokens"], 8000)
        self.assertEqual(result["timeout_min"], 15)

    def test_leaf_after_default(self):
        tree = self._valid_tree()
        del tree["leaves"][0]["after"]
        result = m.leaf(tree, "L1")
        self.assertEqual(result["after"], [])

    def test_leaf_constraints_order(self):
        tree = self._valid_tree()
        result = m.leaf(tree, "L1")
        self.assertEqual(result["constraints"], ["c0", "c1"])

    def test_leaf_does_not_change_tree(self):
        tree = self._valid_tree()
        before = m.parse(json.dumps(tree))
        m.leaf(tree, "L1")
        self.assertEqual(m.parse(json.dumps(tree)), before)

    def test_leaf_unknown_id(self):
        tree = self._valid_tree()
        with self.assertRaises(KeyError):
            m.leaf(tree, "LX")

    def test_parse_valid(self):
        tree = self._valid_tree()
        self.assertEqual(m.parse(json.dumps(tree)), tree)

    def test_parse_bad_json(self):
        with self.assertRaises(m.TreeError) as ctx:
            m.parse("{not json")
        self.assertTrue(str(ctx.exception).startswith("bad json:"))

    def test_parse_invalid_tree(self):
        tree = self._valid_tree()
        tree["leaves"][0]["id"] = "bad"
        with self.assertRaises(m.TreeError) as ctx:
            m.parse(json.dumps(tree))
        self.assertIn("bad id", str(ctx.exception))

    def test_load_temp_file(self):
        tree = self._valid_tree()
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False,
                                         encoding="utf-8") as handle:
            handle.write(json.dumps(tree))
            path = handle.name
        try:
            self.assertEqual(m.load(path), tree)
        finally:
            os.unlink(path)

    def test_parse_rejects_non_object_json(self):
        for text in ("[]", "5", "null"):
            with self.assertRaises(m.TreeError) as ctx:
                m.parse(text)
            self.assertEqual(str(ctx.exception), "not a JSON object")

    def test_cycle_through_a_second_dependency(self):
        def leaf(lid, after):
            return {"id": lid, "card": "C", "goal": "g", "context": [], "files": ["a.py"], "constraints": [],
                    "gate": "x", "acceptance": [], "after": after}
        tree = {"key": "K", "branch": "b", "model": "m",
                "leaves": [leaf("L1", ["L3", "L2"]), leaf("L2", ["L1"]), leaf("L3", [])]}
        self.assertEqual(m.validate(tree), ["cycle: L1 -> L2 -> L1"])


if __name__ == '__main__':
    unittest.main()
