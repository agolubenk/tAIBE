"""TB-172 (S23-6): review «по кнопке» — the decision on the label `review-requested`. Tests of the contract (spec of
leaves v0.6: Claude writes the tests, the model writes the code). Run: python3 -I eval/nerve/test_review_button.py"""
import copy
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import review_button as m  # noqa: E402

REPO = "agolubenk/tAIBE"
NOW = 1_000_000


def pr(number=7, labels=("review-requested",), cross=False, owner="agolubenk", name="tAIBE"):
    return {"number": number, "labels": [{"name": n} for n in labels], "isCrossRepository": cross,
            "headRepository": {"name": name}, "headRepositoryOwner": {"login": owner}}


class LabelTest(unittest.TestCase):
    def test_constants(self):
        self.assertEqual(m.LABEL, "review-requested")
        self.assertEqual(m.FORK_COMMENT, "Ревью по кнопке — только для PR из репозитория: метка снята, прогона нет.")
        self.assertEqual(m.RUN_MAX_S, 7200)
        self.assertEqual(m.ACTIONS, ("none", "unknown", "fork", "busy", "stale", "start"))

    def test_has_label(self):
        self.assertTrue(m.has_label(pr()))
        self.assertTrue(m.has_label({"labels": ["x", None, {"name": "bug"}, {"name": "review-requested"}]}))
        for value in ({}, {"labels": None}, {"labels": "review-requested"}, {"labels": [{"name": "Review-Requested"}]},
                      {"labels": [{"nam": "review-requested"}]}, pr(labels=("bug",))):
            self.assertFalse(m.has_label(value), value)


class RepoTest(unittest.TestCase):
    def test_head_repo(self):
        self.assertEqual(m.head_repo(pr()), "agolubenk/tAIBE")
        for value in ({}, {**pr(), "headRepository": None}, {**pr(), "headRepositoryOwner": {"login": ""}},
                      {**pr(), "headRepository": {"name": 5}}, {**pr(), "headRepositoryOwner": "agolubenk"}):
            self.assertIsNone(m.head_repo(value), value)

    def test_same_repo(self):
        self.assertIs(m.same_repo(pr(), REPO), True)
        self.assertIs(m.same_repo(pr(owner="AGOLUBENK", name="taibe"), REPO), True)
        self.assertIs(m.same_repo(pr(cross=True), REPO), False)
        self.assertIs(m.same_repo(pr(owner="evil"), REPO), False)
        self.assertIs(m.same_repo(pr(name="tAIBE-fork"), REPO), False)
        self.assertIs(m.same_repo({**pr(cross=True), "headRepository": None}, REPO), False)
        for cross in (None, "false", 0):
            self.assertIsNone(m.same_repo(pr(cross=cross), REPO), cross)
        self.assertIsNone(m.same_repo({k: v for k, v in pr().items() if k != "isCrossRepository"}, REPO))
        self.assertIsNone(m.same_repo({**pr(), "headRepositoryOwner": None}, REPO))


class DecideTest(unittest.TestCase):
    def test_rules_in_order(self):
        cases = [
            (pr(labels=()), {}, "none"),
            ({**pr(labels=()), "number": "x"}, {}, "none"),
            ({**pr(), "number": "7"}, {}, "unknown"),
            ({**pr(), "number": True}, {}, "unknown"),
            (pr(cross=None), {}, "unknown"),
            (pr(cross=True), {"7": NOW}, "fork"),
            (pr(), {"7": NOW - 10}, "busy"),
            (pr(), {"7": NOW - 7200}, "busy"),
            (pr(), {"7": NOW - 7201}, "stale"),
            (pr(), {"8": NOW}, "start"),
            (pr(), {}, "start"),
        ]
        for value, marks, want in cases:
            self.assertEqual(m.decide(value, REPO, marks, NOW), want, (value, marks))


class PlanTest(unittest.TestCase):
    def test_one_press_one_run(self):
        first = m.plan([pr()], REPO, {}, NOW)
        self.assertEqual(first, {"start": [7], "fork": [], "stale": [], "unknown": [], "marks": {"7": NOW}})
        second = m.plan([pr()], REPO, first["marks"], NOW + 60)
        self.assertEqual(second, {"start": [], "fork": [], "stale": [], "unknown": [], "marks": {"7": NOW}})

    def test_label_removed_ends_the_run_and_a_new_press_starts_again(self):
        ended = m.plan([pr(labels=())], REPO, {"7": NOW}, NOW + 600)
        self.assertEqual(ended["marks"], {})
        again = m.plan([pr()], REPO, ended["marks"], NOW + 700)
        self.assertEqual((again["start"], again["marks"]), ([7], {"7": NOW + 700}))

    def test_mixed_pass(self):
        marks = {"1": NOW - 8000, "2": NOW - 5, "3": NOW - 5, "99": NOW - 5, "4": NOW, "60": NOW - 5}
        before = copy.deepcopy(marks)
        prs = [pr(number=1), pr(number=2), pr(number=3, labels=()), pr(number=4, cross=True), pr(number=5),
               {**pr(), "number": None}, pr(number=60, cross=None), pr(number=8, labels=("bug",))]
        got = m.plan(prs, REPO, marks, NOW + 0.9)
        self.assertEqual(got, {"start": [5], "fork": [4], "stale": [1], "unknown": [5, 6],
                               "marks": {"1": NOW - 8000, "2": NOW - 5, "5": NOW, "60": NOW - 5}})
        self.assertEqual(marks, before)

    def test_empty(self):
        self.assertEqual(m.plan([], REPO, {"3": NOW}, NOW),
                         {"start": [], "fork": [], "stale": [], "unknown": [], "marks": {}})


if __name__ == "__main__":
    unittest.main()
