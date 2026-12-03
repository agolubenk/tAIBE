#!/usr/bin/env python3
"""TB-170 (S23-4): findings -> cards, the pure part — tests of the contract (spec of leaves v0.6: Claude writes the
tests, the model writes the code). Run: python3 -I eval/tools/test_findings_core.py"""
import copy
import hashlib
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import findings_core as m  # noqa: E402


def finding(**kw):
    base = {"tool": "react-doctor", "rule": "no-tiny-text", "path": "boards/apps/web/src/a.tsx", "line": 12,
            "message": "Text smaller than 12px is hard to read.", "fragment": '<span className="text-[10px]">'}
    base.update(kw)
    return base


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class FingerprintTest(unittest.TestCase):
    def test_constants(self):
        self.assertEqual(m.FIELDS, ("tool", "rule", "path", "line", "message", "fragment"))
        self.assertEqual((m.BASELINE_VERSION, m.TITLE_MAX, m.FRAGMENT_MAX), (1, 120, 400))

    def test_normalize(self):
        self.assertEqual(m.normalize("  a \t b\n\n c  "), "a b c")
        self.assertEqual(m.normalize(""), "")

    def test_fingerprint(self):
        f = finding(fragment='  <span\n   className="text-[10px]">  ')
        want = sha('react-doctor\0no-tiny-text\0boards/apps/web/src/a.tsx\0<span className="text-[10px]">')
        self.assertEqual(m.fingerprint(f), want)
        self.assertEqual(len(m.fingerprint(f)), 64)

    def test_line_and_message_are_not_in_the_fingerprint(self):
        self.assertEqual(m.fingerprint(finding(line=99, message="other")), m.fingerprint(finding()))
        for key in ("tool", "rule", "path", "fragment"):
            self.assertNotEqual(m.fingerprint(finding(**{key: "x"})), m.fingerprint(finding()), key)


class CheckTest(unittest.TestCase):
    def test_valid(self):
        self.assertEqual(m.check(finding()), "")
        self.assertEqual(m.check(finding(line=0, message="", fragment="")), "")

    def test_reasons(self):
        cases = [
            ([], "not a dict"),
            ({k: v for k, v in finding().items() if k != "rule"}, "no rule"),
            ({"line": 1}, "no tool"),
            (finding(tool="  "), "bad tool"),
            (finding(path=None), "bad path"),
            (finding(rule=3), "bad rule"),
            (finding(message=None), "bad message"),
            (finding(fragment=b"x"), "bad fragment"),
            (finding(line=-1), "bad line"),
            (finding(line=True), "bad line"),
            (finding(line="3"), "bad line"),
            (finding(tool="", line=-1), "bad tool"),
        ]
        for value, want in cases:
            self.assertEqual(m.check(value), want, value)


class BaselineTest(unittest.TestCase):
    def test_load(self):
        text = json.dumps({"version": 1, "fingerprints": {"ab": {"tool": "react-doctor", "rule": "r", "path": "p"}}})
        self.assertEqual(m.load_baseline(text), {"ab": {"tool": "react-doctor", "rule": "r", "path": "p"}})
        self.assertEqual(m.load_baseline('{"version": 1, "fingerprints": {}}'), {})

    def test_bad_baseline_stops(self):
        for text in ("{not json", "[]", '{"version": 2, "fingerprints": {}}', '{"fingerprints": {}}',
                     '{"version": 1}', '{"version": 1, "fingerprints": ["ab"]}',
                     '{"version": 1, "fingerprints": {"ab": "x"}}', '{"version": 1, "fingerprints": {"ab": {}}}',
                     '{"version": 1, "fingerprints": {"ab": {"tool": 1}}}'):
            with self.assertRaises(ValueError, msg=text) as ctx:
                m.load_baseline(text)
            self.assertEqual(str(ctx.exception), "bad baseline")

    def test_dump_sorted_and_round_trip(self):
        b = {"b2": m.entry(finding(rule="ы")), "a1": m.entry(finding())}
        text = m.dump_baseline(b)
        self.assertEqual(text, json.dumps({"version": 1, "fingerprints": {"a1": b["a1"], "b2": b["b2"]}}, indent=1,
                                          ensure_ascii=False) + "\n")
        self.assertIn("ы", text)
        self.assertEqual(m.load_baseline(text), b)

    def test_entry(self):
        self.assertEqual(m.entry(finding()), {"tool": "react-doctor", "rule": "no-tiny-text",
                                              "path": "boards/apps/web/src/a.tsx"})


class CardTest(unittest.TestCase):
    def test_title(self):
        self.assertEqual(m.title(finding()), "react-doctor/no-tiny-text: boards/apps/web/src/a.tsx")
        long = m.title(finding(path="p/" + "x" * 200))
        self.assertEqual(len(long), 120)
        self.assertTrue(long.endswith("…"))
        self.assertEqual(long[:119], ("react-doctor/no-tiny-text: p/" + "x" * 200)[:119])
        exact = finding(path="x" * (120 - len("react-doctor/no-tiny-text: ")))
        self.assertEqual(m.title(exact), "react-doctor/no-tiny-text: " + exact["path"])

    def test_description(self):
        fp = m.fingerprint(finding())
        self.assertEqual(m.description(finding(fragment='  <span\n className="text-[10px]">'), fp), "\n".join([
            "Находка инструмента `react-doctor`, правило `no-tiny-text`.",
            "Файл: `boards/apps/web/src/a.tsx:12`",
            "",
            "Text smaller than 12px is hard to read.",
            "",
            "```",
            '<span className="text-[10px]">',
            "```",
            "",
            f"Отпечаток: `{fp}`. Источник: react-doctor — выборка агентов-улучшателей эту карточку не берёт (N-005).",
        ]))

    def test_description_no_line_and_long_fragment(self):
        lines = m.description(finding(line=0, fragment="y" * 500), "f").split("\n")
        self.assertEqual(lines[1], "Файл: `boards/apps/web/src/a.tsx`")
        self.assertEqual(lines[6], "y" * 399 + "…")
        self.assertEqual(len(m.description(finding(fragment="z" * 400), "f").split("\n")[6]), 400)

    def test_payload(self):
        f = finding()
        fp = m.fingerprint(f)
        self.assertEqual(m.payload(f, fp), {"fingerprint": fp, "kind": "bug", "source": "react-doctor",
                                            "title": m.title(f), "description": m.description(f, fp)})


class PlanTest(unittest.TestCase):
    def setUp(self):
        self.old = finding(rule="old", fragment="a")          # in the baseline, still in the code
        self.gone = finding(rule="gone", fragment="b")        # in the baseline, fixed in the code
        self.other = finding(tool="review", rule="r1", fragment="c")  # in the baseline, its tool did not run
        self.new = finding(rule="new", fragment="d")
        self.base = {m.fingerprint(f): m.entry(f) for f in (self.old, self.gone, self.other)}

    def test_first_run_on_the_baseline_makes_no_cards(self):
        got = m.plan([self.old, self.gone, self.other], self.base, {"react-doctor", "review"})
        self.assertEqual((got["payloads"], got["known"], got["invalid"]), ([], 3, []))
        self.assertEqual(got["baseline"], self.base)

    def test_new_invalid_repeat_and_prune(self):
        before = copy.deepcopy(self.base)
        findings = [self.new, {"tool": "x"}, self.old, finding(rule="new", fragment=" d ", line=40), self.old]
        got = m.plan(findings, self.base, {"react-doctor"})
        self.assertEqual(got["payloads"], [m.payload(self.new, m.fingerprint(self.new))])
        self.assertEqual(got["invalid"], [(1, "no rule")])
        self.assertEqual(got["known"], 1)
        self.assertEqual(got["baseline"], {m.fingerprint(self.old): m.entry(self.old),
                                           m.fingerprint(self.other): m.entry(self.other)})
        self.assertEqual(self.base, before)

    def test_tool_that_did_not_run_keeps_its_entries(self):
        got = m.plan([], self.base, set())
        self.assertEqual(got, {"invalid": [], "payloads": [], "known": 0, "baseline": self.base})
        self.assertIsNot(got["baseline"], self.base)

    def test_returned_fixed_finding_is_a_new_card(self):
        pruned = m.plan([self.old, self.other], self.base, {"react-doctor"})["baseline"]
        again = m.plan([self.old, self.gone, self.other], pruned, {"react-doctor"})
        self.assertEqual([p["title"] for p in again["payloads"]], [m.title(self.gone)])


if __name__ == "__main__":
    unittest.main()
