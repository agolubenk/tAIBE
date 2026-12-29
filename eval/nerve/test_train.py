# -*- coding: utf-8 -*-
"""SE-60, срез S60-1 (`docs/specs/merge-train.md`, Ф1, «Приёмка» п. 3): mergeable, база и стопка перед pr.quorum.
Ответы gh — FakeGh из test_nerve: mergeable по номеру PR, origin/HEAD копии — default_branch."""
import os
import sys
import tempfile
import unittest
from datetime import timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается

import gh_source  # noqa: E402
import quorum  # noqa: E402
import sources  # noqa: E402
import train  # noqa: E402
from journal import read_from  # noqa: E402
from test_nerve import CFG, FakeCtx, FakeGh, _pr  # noqa: E402

AUTHOR = quorum.author_roles("backend", CFG["team"]["roles"])   # FakeGh.FILES — apps/backend/
CONTROL = CFG["github"]["quorum_to"]
VIEW = train.VIEW + ",headRefOid"
LENSES = ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")


def lenses(sha, k=3):
    return [f"{x}: approve на {sha[:7]}" for x in LENSES[:k]]


class TrainTest(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.ctx = FakeCtx(self.d)
        self.t0 = self.ctx.now
        self.addCleanup(setattr, sources, "run", sources.run)

    def poll(self, fake, after=0):
        self.ctx.now = self.t0 + timedelta(seconds=after)
        sources.run = fake
        gh_source.poll_github(self.ctx)
        return fake

    def events(self, kind):
        return [e for e in read_from(os.path.join(self.d, "j.jsonl"), 0)[0] if e["kind"] == kind]

    def pr(self, n):
        return self.ctx.state["github"]["prs"][str(n)]

    @staticmethod
    def views(fake):
        return [c[c.index("--json") + 1] for c in fake.calls if c[:3] == ["gh", "pr", "view"]]

    @staticmethod
    def reads(fake):
        return len([c for c in fake.calls if c[:2] == ["gh", "api"]])

    def test_conflicting_is_pr_conflict_to_the_author_not_quorum(self):
        head = "a1" * 20
        self.poll(FakeGh([_pr(601, head)], comments={601: lenses(head)}, mergeable={601: "CONFLICTING"}))
        self.assertEqual(self.events("pr.quorum"), [])
        self.assertEqual([(e["to"], e["class"], e["text"][:24]) for e in self.events("pr.conflict")],
                         [(AUTHOR, "nervous", "#601: конфликт с базой  ")], "автору PR, сразу")
        self.assertEqual(self.pr(601)["merge_state"], "DIRTY")
        comments = {601: lenses(head) + ["комментарий без вердикта"]}   # PR изменился, голова та же
        self.poll(FakeGh([_pr(601, head, "2026-11-04T10:30:00Z")], comments=comments, mergeable={601: "CONFLICTING"}))
        self.assertEqual(len(self.events("pr.conflict")), 1, "одно событие на голову")
        self.assertEqual(self.events("pr.quorum"), [])

    def test_unknown_is_reread_each_pass_and_after_30_min_tells_the_coordinator_once(self):
        head = "b2" * 20
        gh = {"comments": {602: lenses(head)}, "mergeable": {602: "UNKNOWN"}}
        self.poll(FakeGh([_pr(602, head)], **gh))
        self.assertEqual(self.events("pr.quorum"), [])
        self.assertTrue(self.pr(602)["await_merge"])
        fake = self.poll(FakeGh([_pr(602, head)], **gh), after=60)   # PR не менялся
        self.assertEqual((self.views(fake), self.reads(fake)), ([VIEW], 0), "один gh pr view, комментарии не читаются")
        self.assertEqual(self.events("pr.mergeable_unknown"), [])
        for s in (train.UNKNOWN_AFTER + 1, train.UNKNOWN_AFTER + 120):
            self.poll(FakeGh([_pr(602, head)], **gh), after=s)
        self.assertEqual([(e["to"], e["class"]) for e in self.events("pr.mergeable_unknown")], [(["coord"], "digest")])
        self.assertEqual(self.events("pr.quorum"), [])
        fake = self.poll(FakeGh([_pr(602, head)], comments=gh["comments"]), after=train.UNKNOWN_AFTER + 180)
        self.assertEqual([e["text"] for e in self.events("pr.quorum")],
                         ["#602 собран: approve backend, boards, plan на b2b2b2b2b, CI ok"])
        self.assertNotIn("await_merge", self.pr(602))
        self.assertNotIn("unknown", self.pr(602))

    def test_conflict_after_another_merge_on_the_same_head(self):
        head = "c3" * 20
        self.poll(FakeGh([_pr(603, head), _pr(604, "d4" * 20)], comments={603: lenses(head)}))
        self.assertEqual(len(self.events("pr.quorum")), 1)
        self.assertEqual(self.pr(603)["quorum_head"], head)
        self.poll(FakeGh([_pr(603, head)], comments={603: lenses(head)}, merged=[604]), after=60)   # #604 влит
        self.assertTrue(self.pr(603)["await_merge"], "PR с кворумом перечитывается после мёржа")
        fake = self.poll(FakeGh([_pr(603, head)], comments={603: lenses(head)}, mergeable={603: "CONFLICTING"}),
                         after=120)
        self.assertEqual((self.views(fake), self.reads(fake)), ([VIEW], 0))
        self.assertEqual([e["to"] for e in self.events("pr.conflict")], [AUTHOR + CONTROL],
                         "кворум уже ушёл: автору и Контролю")
        fake = self.poll(FakeGh([_pr(603, head)], comments={603: lenses(head)}, mergeable={603: "CONFLICTING"}),
                         after=180)
        self.assertEqual(self.views(fake), [], "дальше — без перечитывания до новой головы")
        self.assertEqual(len(self.events("pr.quorum")), 1)

    def test_merge_rereads_a_quorum_pr_that_stays_mergeable_once(self):
        head = "c5" * 20
        self.poll(FakeGh([_pr(605, head), _pr(606, "d6" * 20)], comments={605: lenses(head)}))
        self.poll(FakeGh([_pr(605, head)], comments={605: lenses(head)}, merged=[606]), after=60)
        fake = self.poll(FakeGh([_pr(605, head)], comments={605: lenses(head)}), after=120)
        self.assertEqual((self.views(fake), self.reads(fake)), ([VIEW], 0))
        fake = self.poll(FakeGh([_pr(605, head)], comments={605: lenses(head)}), after=180)
        self.assertEqual(self.views(fake), [])
        self.assertEqual((len(self.events("pr.quorum")), self.events("pr.conflict")), (1, []))

    def test_conflict_after_a_merge_reaches_a_ci_none_quorum_pr(self):
        """Кворум «CI: none» оставляет await_ci: перечитывание идёт через _recheck_ci раз в 15 мин, и там тоже."""
        head = "c7" * 20
        gh = {"comments": {616: lenses(head)}, "ci": {616: ""}}
        self.poll(FakeGh([_pr(616, head), _pr(617, "d7" * 20)], **gh))
        after = gh_source.NO_CHECKS_AFTER + 1
        self.poll(FakeGh([_pr(616, head, "2026-11-04T10:40:00Z"), _pr(617, "d7" * 20)], **gh), after=after)
        self.assertEqual([("CI: none" in e["text"]) for e in self.events("pr.quorum")], [True])
        self.poll(FakeGh([_pr(616, head, "2026-11-04T10:40:00Z")], merged=[617], **gh), after=after + 60)
        later = after + 60 + gh_source.NO_CHECKS_EVERY
        self.poll(FakeGh([_pr(616, head, "2026-11-04T10:40:00Z")], mergeable={616: "CONFLICTING"}, **gh), after=later)
        self.assertEqual([e["to"] for e in self.events("pr.conflict")], [AUTHOR + CONTROL])

    def test_third_approve_after_another_merge_gets_a_fresh_view(self):
        """Спека, п. 3: третий approve при прежней голове после чужого мёржа — свежий gh pr view даёт CONFLICTING."""
        head = "e7" * 20
        self.poll(FakeGh([_pr(607, head)], comments={607: lenses(head, 2)}))
        self.assertEqual(self.pr(607)["mergeable"], "MERGEABLE")
        fake = self.poll(FakeGh([_pr(607, head, "2026-11-04T11:00:00Z")], comments={607: lenses(head)},
                                mergeable={607: "CONFLICTING"}), after=600)
        self.assertEqual(self.views(fake), ["body,headRefOid", VIEW], "тело, затем свежий взгляд перед кворумом")
        self.assertEqual((self.events("pr.quorum"), len(self.events("pr.conflict"))), ([], 1))

    def test_base_of_another_open_pr_is_a_stack(self):
        head = "f8" * 20
        prs = [dict(_pr(608, "08" * 20), branch="fix/a", base="main"),
               dict(_pr(609, head), branch="fix/b", base="fix/a")]
        self.poll(FakeGh(prs, comments={609: lenses(head)}, default_branch="main"))
        self.assertEqual(self.pr(609)["stack"], 608)
        self.assertEqual(self.events("pr.quorum"), [])
        self.assertEqual([(e["to"], e["class"], "ждёт #608" in e["text"]) for e in self.events("pr.stacked")],
                         [(["coord"], "digest", True)])

    def test_base_that_is_not_the_default_branch_holds_the_quorum(self):
        head = "f9" * 20
        prs = [dict(_pr(610, head), branch="fix/c", base="release/x")]
        self.poll(FakeGh(prs, comments={610: lenses(head)}, default_branch="main"))
        self.assertEqual(self.events("pr.quorum"), [])
        self.assertIn("база release/x — не main", self.events("pr.stacked")[0]["text"])

    def test_default_branch_base_or_unknown_default_gives_the_quorum(self):
        for n, default in ((611, "main"), (612, None)):
            head = f"{n}" * 13 + "a"
            self.poll(FakeGh([dict(_pr(n, head), branch=f"fix/{n}", base="main")], comments={n: lenses(head)},
                             default_branch=default))
        self.assertEqual(len(self.events("pr.quorum")), 2, "origin/HEAD не прочитан — стопка только по открытым PR")
        self.assertEqual(self.events("pr.stacked"), [])

    def test_base_change_on_the_same_head_is_pr_rebase_and_no_quorum(self):
        """Спека: база влита squash, GitHub перевёл PR на ветку по умолчанию, голова прежняя — автору pr.rebase."""
        head, new = "ab" * 20, "cd" * 20
        base_pr = dict(_pr(613, "13" * 20), branch="fix/a", base="main")
        self.poll(FakeGh([base_pr, dict(_pr(614, head), branch="fix/b", base="fix/a")], comments={614: lenses(head)},
                         default_branch="main"))
        self.assertEqual(self.events("pr.quorum"), [])
        moved = dict(_pr(614, head), branch="fix/b", base="main")   # updated тот же: смена базы видна по списку
        self.poll(FakeGh([moved], comments={614: lenses(head)}, merged=[613], default_branch="main"), after=60)
        self.assertEqual([(e["to"], "fix/a → main" in e["text"]) for e in self.events("pr.rebase")], [(AUTHOR, True)])
        self.assertNotIn("stack", self.pr(614))
        changed = dict(moved, updated_at="2026-11-04T11:00:00Z")   # новый комментарий, голова та же
        self.poll(FakeGh([changed], comments={614: lenses(head) + ["ок"]}, default_branch="main"), after=120)
        self.assertEqual(self.events("pr.quorum"), [], "approve прежней головы — старые")
        rebased = dict(_pr(614, new, "2026-11-04T12:00:00Z"), branch="fix/b", base="main")
        self.poll(FakeGh([rebased], comments={614: lenses(head) + lenses(new)}, default_branch="main"), after=180)
        self.assertEqual([e["text"][:12] for e in self.events("pr.quorum")], ["#614 собран:"])
        self.assertEqual(len(self.events("pr.rebase")), 1)

    def test_base_change_after_the_base_merge_was_pushed_is_no_rebase(self):
        """Контроль #565 B1: порядок OPS-83 — автор влил базу и запушил, проход Нерва, затем `gh pr edit --base`. База уже
        в голове (behind_by 0): pr.rebase нет, кворум обычным путём на той же голове."""
        head = "a9" * 20
        gh = {"comments": {618: lenses(head)}, "default_branch": "main", "behind": {head: 0}}
        self.poll(FakeGh([dict(_pr(618, head), branch="fix/b", base="feature/old")], **gh))
        self.assertEqual((len(self.events("pr.stacked")), self.events("pr.quorum")), (1, []))
        moved = [dict(_pr(618, head), branch="fix/b", base="main")]   # updated тот же: смена базы видна по списку
        fake = self.poll(FakeGh(moved, **gh), after=60)
        compares = [c[-1] for c in fake.calls if c[:2] == ["gh", "api"] and "/compare/" in c[-1]]
        self.assertEqual(compares, [f"repos/{FakeGh.REPO}/compare/main...{head}"], "одно сравнение на смену базы")
        self.assertEqual((self.events("pr.rebase"), len(self.events("pr.quorum"))), ([], 1))
        fake = self.poll(FakeGh(moved, **gh), after=120)
        self.assertFalse([c for c in fake.calls if "/compare/" in c[-1]], "база та же — без сравнения")
        self.assertEqual(self.views(fake), [], "PR не менялся — без gh pr view")

    def test_compare_failure_rechecks_the_base_next_pass(self):
        head = "b9" * 20
        prs = lambda base, upd="2026-11-04T10:00:00Z": [dict(_pr(619, head, upd), branch="fix/b", base=base)]  # noqa: E731
        self.poll(FakeGh(prs("feature/old"), comments={619: lenses(head)}, default_branch="main"))
        fake = FakeGh(prs("main", "2026-11-04T11:00:00Z"), comments={619: lenses(head)}, default_branch="main",
                      behind={head: -1})
        with self.assertRaises(RuntimeError):
            self.poll(fake, after=60)
        comments = [c for c in fake.calls if c[:2] == ["gh", "api"] and "/issues/" in c[-1]]
        self.assertEqual((comments, self.views(fake)), ([], []), "PR не разбирается со старой базой")
        self.assertEqual((self.pr(619)["base"], self.events("pr.rebase"), self.events("pr.quorum")),
                         ("feature/old", [], []))
        self.poll(FakeGh(prs("main", "2026-11-04T11:00:00Z"), comments={619: lenses(head)}, default_branch="main",
                         behind={head: 0}), after=120)
        self.assertEqual((self.events("pr.rebase"), len(self.events("pr.quorum"))), ([], 1))

    def test_stack_reason_change_on_the_same_base_is_a_new_event(self):
        """Линза backend #565 N2: родитель влит, ветка базы осталась — «ждёт #N» → «база X — не main», второе событие."""
        head = "c8" * 20
        parent = dict(_pr(620, "20" * 20), branch="fix/a", base="main")
        child = dict(_pr(621, head), branch="fix/b", base="fix/a")
        self.poll(FakeGh([parent, child], comments={621: lenses(head)}, default_branch="main"))
        self.poll(FakeGh([dict(child, updated_at="2026-11-04T11:00:00Z")], comments={621: lenses(head)}, merged=[620],
                         default_branch="main"), after=60)
        self.assertEqual([("ждёт #620" in e["text"], "не main" in e["text"]) for e in self.events("pr.stacked")],
                         [(True, False), (False, True)])
        self.assertEqual(self.events("pr.quorum"), [])

    def test_ci_none_unknown_twice_then_mergeable_gets_quorum(self):
        """Линза backend #565 B1: PR без CI, задержанный по UNKNOWN и на перепроверке, получает кворум, когда GitHub
        досчитал mergeable. До правки _recheck_ci выходил по none_head раньше разбора."""
        head = "c9" * 20
        gh = {"comments": {626: lenses(head)}, "ci": {626: ""}}
        unk = {"mergeable": {626: "UNKNOWN"}}
        self.poll(FakeGh([_pr(626, head)], **gh, **unk))
        after = gh_source.NO_CHECKS_AFTER + 1
        self.poll(FakeGh([_pr(626, head, "2026-11-04T10:40:00Z")], **gh, **unk), after=after)
        t = after + gh_source.NO_CHECKS_EVERY + 1
        self.poll(FakeGh([_pr(626, head, "2026-11-04T10:40:00Z")], **gh, **unk), after=t)
        for _ in range(5):
            t += gh_source.NO_CHECKS_EVERY + 1
            self.poll(FakeGh([_pr(626, head, "2026-11-04T10:40:00Z")], **gh), after=t)
        self.assertEqual(len(self.events("pr.quorum")), 1)

    def test_state_without_s601_fields_gets_a_fresh_view_before_the_quorum(self):
        """PR, разобранный до S60-1 (нет mergeable): кворум на прежней голове — после свежего gh pr view."""
        head = "ef" * 20
        self.ctx.state["github"] = {"rev": gh_source.GH_STATE_REV, "prs": {"615": {
            "head": head, "updated": "x", "seen": [], "changes_by": [], "author": "backend", "author_line": None,
            "body_verdicts": [], "checks": ["SUCCESS"]}}}
        fake = self.poll(FakeGh([_pr(615, head)], comments={615: lenses(head)}))
        self.assertEqual(self.views(fake), ["body,headRefOid", VIEW])
        self.assertEqual(len(self.events("pr.quorum")), 1)

    # S60-2 (Ф2), лист L-D: поля строки документа релиза — ready, approved, quorum_at, hold, after

    def test_quorum_sets_ready_approved_and_quorum_at_once_per_head(self):
        head = "d1" * 20
        self.poll(FakeGh([_pr(630, head)], comments={630: lenses(head)}))
        p = self.pr(630)
        at = self.t0.strftime("%Y-%m-%dT%H:%M:%SZ")
        self.assertEqual((p["ready"], p["approved"], p["quorum_at"]), (True, ["backend", "boards", "plan"], at))
        self.assertNotIn("hold", p)
        self.poll(FakeGh([_pr(630, head, "2026-11-04T11:00:00Z")], comments={630: lenses(head) + ["ок"]}), after=60)
        self.assertEqual((self.pr(630)["ready"], self.pr(630)["quorum_at"]), (True, at), "та же голова — то же время")

    def test_conflicting_before_quorum_is_not_ready_with_hold(self):
        head = "d2" * 20
        self.poll(FakeGh([_pr(631, head)], comments={631: lenses(head)}, mergeable={631: "CONFLICTING"}))
        self.assertEqual((self.pr(631)["ready"], self.pr(631)["hold"]), (False, "конфликт"))
        self.assertNotIn("quorum_at", self.pr(631))

    def test_stack_hold_is_the_reason_text(self):
        head = "d3" * 20
        prs = [dict(_pr(632, "32" * 20), branch="fix/a", base="main"),
               dict(_pr(633, head), branch="fix/b", base="fix/a")]
        self.poll(FakeGh(prs, comments={633: lenses(head)}, default_branch="main"))
        self.assertEqual((self.pr(633)["ready"], self.pr(633)["hold"]), (False, "ждёт #632"))

    def test_unknown_hold(self):
        head = "d4" * 20
        self.poll(FakeGh([_pr(634, head)], comments={634: lenses(head)}, mergeable={634: "UNKNOWN"}))
        self.assertEqual((self.pr(634)["ready"], self.pr(634)["hold"]), (False, "mergeable UNKNOWN"))

    def test_conflict_after_a_merge_is_not_ready(self):
        head = "d5" * 20
        self.poll(FakeGh([_pr(635, head), _pr(636, "36" * 20)], comments={635: lenses(head)}))
        self.assertTrue(self.pr(635)["ready"])
        self.poll(FakeGh([_pr(635, head)], comments={635: lenses(head)}, merged=[636]), after=60)
        self.poll(FakeGh([_pr(635, head)], comments={635: lenses(head)}, mergeable={635: "CONFLICTING"}), after=120)
        self.assertEqual((self.pr(635)["ready"], self.pr(635)["hold"]), (False, "конфликт"))

    def test_after_merge_heading_in_the_body(self):
        heads = {637: "d7" * 20, 638: "d8" * 20}
        bodies = {637: "## Что\n\nтекст\n\n## После мёржа\n\n`deploy.py`", 638: "## Что\n\nпосле мёржа — ничего"}
        self.poll(FakeGh([_pr(n, h) for n, h in heads.items()], bodies=bodies))
        self.assertEqual((self.pr(637)["after"], self.pr(638)["after"]), (True, False))

    def test_changes_on_the_head_is_not_ready_and_clears_the_hold(self):
        head = "d9" * 20
        self.poll(FakeGh([_pr(639, head)], comments={639: lenses(head)}, mergeable={639: "CONFLICTING"}))
        self.assertEqual(self.pr(639)["hold"], "конфликт")
        comments = {639: lenses(head, 2) + [f"{LENSES[2]}: changes на {head[:7]}"]}
        self.poll(FakeGh([_pr(639, head, "2026-11-04T11:00:00Z")], comments=comments), after=60)
        self.assertFalse(self.pr(639)["ready"])
        self.assertNotIn("hold", self.pr(639))


if __name__ == "__main__":
    unittest.main()
