"""Tests for the merge train: green-PR selection, merge flow, periodic health and local checks."""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import merge_train  # noqa: E402

CFG = {
    "repo": "agolubenk/taibe",
    "base_branch": "board-agents",
    "merge_train": {"health_every": 1, "check_every": 1, "merge_method": "merge"},
}


HEAD = "%040x"


def say(text, login="agolubenk"):
    return {"author": {"login": login}, "body": text}


def approvals(sha):
    return [say("Линза отказы (роль 5): approve на " + sha), say("Линза инструмент (роль 6): approve на " + sha)]


class FakeGh:
    def __init__(self, prs, checks=None, merge_rc=0):
        self.prs = prs
        self.checks = checks if checks is not None else [
            {"name": "ci", "status": "completed", "conclusion": "success"}]
        self.merge_rc = merge_rc
        self.calls = []

    def __call__(self, args, timeout=120):
        args = list(args)
        self.calls.append(args)
        if args[:2] == ["pr", "list"]:
            return 0, json.dumps(self.prs)
        if args[:2] == ["pr", "view"]:
            found = next(p for p in self.prs if str(p["number"]) == args[2])
            return 0, json.dumps(dict({"headRefOid": found["head"]["sha"], "isDraft": False,
                                       "baseRefName": "board-agents", "labels": found.get("labels")}, **found.get("view") or {
                                           "body": "", "comments": approvals(found["head"]["sha"])}))
        if args[:1] == ["api"]:
            return 0, json.dumps({"check_runs": self.checks})
        if args[:2] == ["pr", "merge"]:
            return self.merge_rc, "merged" if self.merge_rc == 0 else "conflict"
        return 0, ""


def pr(num, **extra):
    base = {"number": num, "title": "PR %d" % num, "url": "https://github.com/agolubenk/taibe/pull/%d" % num,
            "body": "", "headRefName": "fix/pr%d" % num, "draft": False,
            "head": {"sha": HEAD % num}, "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
            "labels": []}
    base.update(extra)
    return base


class ChecksStateTest(unittest.TestCase):
    def test_green_conclusions(self):
        ok, bad = merge_train.checks_state([
            {"name": "a", "status": "completed", "conclusion": "success"},
            {"name": "b", "status": "completed", "conclusion": "skipped"},
            {"name": "c", "status": "completed", "conclusion": "neutral"},
        ])
        self.assertTrue(ok)
        self.assertEqual(bad, [])

    def test_pending_or_failed_or_empty_is_red(self):
        for checks in ([], [{"name": "a", "status": "in_progress", "conclusion": None}],
                       [{"name": "a", "status": "completed", "conclusion": "failure"}]):
            ok, bad = merge_train.checks_state(checks)
            self.assertFalse(ok)
            self.assertTrue(bad)


class MergeTrainTest(unittest.TestCase):
    def test_merges_green_prs_and_skips_conflicting(self):
        fake = FakeGh([pr(2), pr(1, mergeable="CONFLICTING")])
        recorded, health, local = [], [], []
        out = merge_train.merge_train(CFG, runner=fake, record=recorded.append,
                                      health=lambda n: health.append(n) or {"ok": True},
                                      local_check=lambda: local.append(1) or {"ok": True},
                                      log=lambda *a: None)
        self.assertEqual(out["merged"], [2])
        self.assertEqual([s["pr"] for s in out["skipped"]], [1])
        self.assertEqual([p["number"] for p in recorded], [2])
        self.assertEqual(health, [1])
        self.assertEqual(local, [1])
        merge_calls = [c for c in fake.calls if c[:2] == ["pr", "merge"]]
        self.assertEqual(len(merge_calls), 1)
        self.assertIn("--match-head-commit", merge_calls[0])
        self.assertIn(HEAD % 2, merge_calls[0])

    def test_skips_prs_targeting_another_base_branch(self):
        fake = FakeGh([pr(3, baseRefName="main"), pr(4, baseRefName="board-agents")])
        out = merge_train.merge_train(CFG, runner=fake, log=lambda *a: None)
        self.assertEqual(out["merged"], [4])
        self.assertEqual(out["skipped"][0]["pr"], 3)
        self.assertIn("main", out["skipped"][0]["why"])
        merge_calls = [c for c in fake.calls if c[:2] == ["pr", "merge"]]
        self.assertEqual(len(merge_calls), 1)
        self.assertIn("4", merge_calls[0])

    def test_do_not_merge_label_is_skipped(self):
        fake = FakeGh([pr(9, labels=[{"name": "do-not-merge"}]), pr(10, labels=[{"name": "enhancement"}])])
        out = merge_train.merge_train(CFG, runner=fake, log=lambda *a: None)
        self.assertEqual(out["merged"], [10])
        self.assertEqual(out["skipped"][0]["pr"], 9)
        self.assertIn("do-not-merge", out["skipped"][0]["why"])
        merge_calls = [c for c in fake.calls if c[:2] == ["pr", "merge"]]
        self.assertEqual(len(merge_calls), 1)
        self.assertIn("10", merge_calls[0])

    def test_missing_labels_are_skipped(self):
        unlabeled = pr(11)
        del unlabeled["labels"]
        fake = FakeGh([unlabeled])
        out = merge_train.merge_train(CFG, runner=fake, log=lambda *a: None)
        self.assertEqual(out["merged"], [])
        self.assertEqual(out["skipped"][0]["pr"], 11)
        self.assertIn("метки", out["skipped"][0]["why"])
        self.assertFalse([c for c in fake.calls if c[:2] == ["pr", "merge"]])

    def test_open_prs_requests_labels(self):
        fake = FakeGh([])
        merge_train.open_prs("agolubenk/taibe", runner=fake)
        listing = [c for c in fake.calls if c[:2] == ["pr", "list"]][0]
        fields = listing[listing.index("--json") + 1]
        self.assertIn("labels", fields.split(","))

    def blocked(self, view, **extra):
        fake = FakeGh([pr(12, view=dict({"body": ""}, **view), **extra)])
        out = merge_train.merge_train(CFG, runner=fake, log=lambda *a: None)
        self.assertEqual(out["merged"], [])
        self.assertFalse([c for c in fake.calls if c[:2] == ["pr", "merge"]])
        return out["skipped"][0]["why"]

    def test_green_pr_without_lenses_is_not_merged(self):
        self.assertIn("нет кворума", self.blocked({"comments": []}))
        self.assertIn("1 из 2", self.blocked({"comments": approvals(HEAD % 12)[:1]}))

    def test_approvals_of_an_older_head_do_not_count(self):
        """#1246, 30.12: three approves on ebb07b7c8, then three commits, and the train merged dc15a654d."""
        self.assertIn("0 из 2", self.blocked({"comments": approvals(HEAD % 11)}))

    def test_changes_on_the_head_stop_the_merge(self):
        said = approvals(HEAD % 12) + [say("Бэкенд (роль 4): changes на " + HEAD % 12)]
        self.assertIn("changes", self.blocked({"comments": said}))

    def test_the_last_verdict_of_a_lens_wins(self):
        said = [say("Линза отказы (роль 5): changes на " + HEAD % 12)] + approvals(HEAD % 12)
        fake = FakeGh([pr(12, view={"body": "", "comments": said})])
        self.assertEqual(merge_train.merge_train(CFG, runner=fake, log=lambda *a: None)["merged"], [12])

    def test_only_trusted_comments_and_not_the_author_count(self):
        foreign = [say(c["body"], login="someone") for c in approvals(HEAD % 12)]
        self.assertIn("0 из 2", self.blocked({"comments": foreign}))
        body = "\n".join(c["body"] for c in approvals(HEAD % 12))
        self.assertIn("0 из 2", self.blocked({"comments": [], "body": body}))
        self.assertIn("1 из 2", self.blocked({"comments": approvals(HEAD % 12), "body": "роль 6 — автор"}))

    def test_pr_changed_after_the_list_is_not_merged(self):
        said = {"comments": approvals(HEAD % 12)}
        self.assertIn("голова PR сменилась", self.blocked(dict(said, headRefOid=HEAD % 13)))
        self.assertIn("main", self.blocked(dict(said, baseRefName="main")))
        self.assertIn("не прочитана", self.blocked(dict(said, baseRefName=None)))
        self.assertIn("do-not-merge", self.blocked(dict(said, labels=[{"name": "do-not-merge"}])))
        self.assertEqual("draft", self.blocked(dict(said, isDraft=True)))
        self.assertIn("комментарии", self.blocked({}))

    def test_nothing_merges_without_the_quorum_rules(self):
        with tempfile.TemporaryDirectory() as root:
            fake = FakeGh([pr(1)])
            out = merge_train.merge_train(CFG, runner=fake, root=root, log=lambda *a: None)
        self.assertEqual(out["merged"], [])
        self.assertIn("правила кворума", out["errors"][0])
        self.assertFalse(fake.calls)

    def test_non_green_checks_are_skipped(self):
        fake = FakeGh([pr(5)], checks=[{"name": "ci", "status": "completed", "conclusion": "failure"}])
        out = merge_train.merge_train(CFG, runner=fake, log=lambda *a: None)
        self.assertEqual(out["merged"], [])
        self.assertEqual(out["skipped"][0]["why"], "проверки не зелёные")
        self.assertFalse([c for c in fake.calls if c[:2] == ["pr", "merge"]])

    def test_a_cut_list_of_checks_is_not_green(self):
        run = {"name": "ci", "status": "completed", "conclusion": "success"}
        for total, ok in ((1, True), (101, False)):
            answer = json.dumps({"total_count": total, "check_runs": [run]})
            self.assertEqual(merge_train.pr_checks("o/r", HEAD % 1, runner=lambda args: (0, answer))[0], ok)

    def test_dry_run_lists_eligible_without_merging(self):
        fake = FakeGh([pr(7)])
        out = merge_train.merge_train(CFG, runner=fake, dry=True, log=lambda *a: None)
        self.assertEqual(out["eligible"], [7])
        self.assertEqual(out["merged"], [])
        self.assertFalse([c for c in fake.calls if c[:2] == ["pr", "merge"]])

    def test_merge_failure_is_reported(self):
        fake = FakeGh([pr(8)], merge_rc=1)
        out = merge_train.merge_train(CFG, runner=fake, log=lambda *a: None)
        self.assertEqual(out["merged"], [])
        self.assertIn("gh pr merge", out["skipped"][0]["why"])

    def test_limit_stops_after_n_merges(self):
        fake = FakeGh([pr(1), pr(2), pr(3)])
        out = merge_train.merge_train(CFG, runner=fake, limit=2, log=lambda *a: None)
        self.assertEqual(out["merged"], [1, 2])

    def test_local_failed_check_stops_train(self):
        fake = FakeGh([pr(1), pr(2)])
        out = merge_train.merge_train(CFG, runner=fake, local_check=lambda: {"ok": False, "tail": "boom"},
                                      log=lambda *a: None)
        self.assertEqual(out["merged"], [1])
        self.assertEqual(out["local_checks"][0]["result"]["ok"], False)


class RunGhTest(unittest.TestCase):
    def run_gh(self, code, out, err):
        done = mock.Mock(returncode=code, stdout=out, stderr=err)
        with mock.patch.object(merge_train.subprocess, "run", return_value=done):
            return merge_train.run_gh(["pr", "view", "1"])

    def test_a_hint_on_stderr_does_not_break_the_answer(self):
        self.assertEqual(self.run_gh(0, "{}", "hint: use gh event listen"), (0, "{}"))

    def test_a_failure_keeps_the_reason(self):
        self.assertEqual(self.run_gh(1, "", "not found"), (1, "not found"))


class RecordTest(unittest.TestCase):
    def test_record_merge_puts_check_item(self):
        with mock.patch.object(merge_train, "_queue_put", return_value={"ok": True}) as put:
            merge_train.record_merge(CFG, pr(42, title="fix: TB-1"), "tok", suffix="2912")
        args = put.call_args[0]
        self.assertEqual(args[0], CFG)
        self.assertEqual(args[1], "taibe-c-merge-42-2912")
        self.assertEqual(args[2]["kind"], "check")
        self.assertIn("#42", args[2]["title"])
        self.assertEqual(args[3], "tok")


if __name__ == "__main__":
    unittest.main()
