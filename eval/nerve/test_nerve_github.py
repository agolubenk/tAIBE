# -*- coding: utf-8 -*-
"""Тесты опроса GitHub Нерва: разбор PR, кворум, закрытие и уборка worktree."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается

import json
import os
import shutil
import tempfile
import unittest

from test_nerve import CFG, FakeCtx, FakeGh, _pr

import gh_source  # noqa: E402
import quorum  # noqa: E402
import sources  # noqa: E402
from journal import DIGEST, NERVOUS, read_from  # noqa: E402


class GithubPollTest(unittest.TestCase):
    """SE-40: gh pr view без --repo искал номер HR PR в tAIBE (рабочая папка демона)."""

    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d, ignore_errors=True)
        self.ctx = FakeCtx(self.d)
        self._run = sources.run
        self.addCleanup(setattr, sources, "run", self._run)

    def kinds(self):
        return [(e["kind"], e["text"]) for e in read_from(os.path.join(self.d, "j.jsonl"), 0)[0]]

    def test_every_gh_call_names_the_repo(self):
        fake = FakeGh([_pr(458, "a" * 40)])
        sources.run = fake
        files, checks, state, _, _ = gh_source._gh_view(FakeGh.REPO, 458)
        self.assertEqual((files, checks, state), (FakeGh.FILES, ["SUCCESS"], "OPEN"))
        gh_source.poll_github(self.ctx)
        self.assertTrue(fake.calls)
        for c in fake.calls:
            if c[:3] in (["gh", "pr", "view"], ["gh", "pr", "list"]):
                self.assertEqual(c[c.index("--repo") + 1], FakeGh.REPO, c)
            else:
                self.assertTrue(c[-1].startswith(f"repos/{FakeGh.REPO}/"), c)
        p = self.ctx.state["github"]["prs"]["458"]
        self.assertEqual((p["checks"], p["head"]), (["SUCCESS"], "a" * 40))
        self.assertIn("author", p)

    def test_comments_past_the_first_page_reach_quorum(self):
        """Длинный PR: вердикты линз на второй странице комментариев видны Нерву."""
        head = "a" * 40
        comments = ["комментарий %d" % i for i in range(150)] + [
            "Линза «qa» — ACCEPT на " + head[:9], "Линза «продукт» — ACCEPT на " + head[:9],
            "Линза «корректность и отказы» — ACCEPT на " + head[:9]]
        fake = FakeGh([_pr(700, head)], comments={700: comments})
        sources.run = fake
        got = gh_source._gh_comments(FakeGh.REPO, 700)
        self.assertEqual(len(got), len(comments))
        self.assertTrue(any("page=2" in c[-1] for c in fake.calls))
        gh_source.poll_github(self.ctx)
        self.assertTrue(self.ctx.state["github"]["prs"]["700"]["ready"])

    def test_latest_check_run_replaces_old_failure(self):
        rollup = [
            {"workflowName": "checks CI", "name": "dependency advisories (ratchet)",
             "startedAt": "2026-12-04T13:28:30Z", "completedAt": "2026-12-04T13:28:47Z",
             "conclusion": "FAILURE"},
            {"workflowName": "checks CI", "name": "dependency advisories (ratchet)",
             "startedAt": "2026-12-07T22:22:42Z", "completedAt": "2026-12-07T22:23:03Z",
             "conclusion": "SUCCESS"},
        ]
        sources.run = lambda _cmd, stdin=None, timeout=30: (0, json.dumps({"statusCheckRollup": rollup}), "")
        _, _, checks = gh_source._gh_pr(FakeGh.REPO, 600, "statusCheckRollup")
        self.assertEqual(checks, ["SUCCESS"])
        self.assertEqual(quorum.ci_state(checks), "ok")

    def test_check_run_key_includes_workflow_name(self):
        rollup = [
            {"workflowName": "boards CI", "name": "lint", "startedAt": "2026-12-07T22:22:41Z",
             "completedAt": "2026-12-07T22:23:18Z", "conclusion": "SUCCESS"},
            {"workflowName": "checks CI", "name": "lint", "startedAt": "2026-12-07T22:22:42Z",
             "completedAt": "2026-12-07T22:23:01Z", "conclusion": "FAILURE"},
        ]
        sources.run = lambda _cmd, stdin=None, timeout=30: (0, json.dumps({"statusCheckRollup": rollup}), "")
        _, _, checks = gh_source._gh_pr(FakeGh.REPO, 600, "statusCheckRollup")
        self.assertCountEqual(checks, ["SUCCESS", "FAILURE"])

    def test_lens_accepts_reach_quorum_and_author_line_is_not_changes(self):
        """TB-84, повтор HR #478: строка автора «Голова <sha> — … (CHANGES на <старая>)» раньше давала changes на голову."""
        head = "2bc2b66ff" + "0" * 31
        fake = FakeGh([_pr(478, head)], comments={478: [
            "Голова **2bc2b66ff** — правка по линзе ресурсов Контроля 8c (CHANGES на 3b34254e2): таймауты",
            "## Линза «продукт и простота»: **ACCEPT** на `2bc2b66ff`",
            "**Линза «корректность и отказы» (роль 4) — ACCEPT на 2bc2b66ff**",
            "**Контроль (роль 5: безопасность · отказы · поставка) — ACCEPT на голове `2bc2b66ff`**"]})
        sources.run = fake
        gh_source.poll_github(self.ctx)
        kinds = [k for k, _ in self.kinds()]
        self.assertNotIn("pr.changes", kinds)
        self.assertIn("pr.quorum", kinds)
        self.assertEqual(self.ctx.state["github"]["prs"]["478"]["changes_by"], [])

    def test_second_session_approve_does_not_make_quorum(self):
        """Линза backend #324: backend + backend-2 + plan — две линзы: ни pr.quorum, ни await_ci."""
        head = "abd008c5c" + "0" * 31
        three = ["Бэкенд (роль 4): approve на abd008c5c", "Бэкенд (роль 7): approve на abd008c5c",
                 "Линза плана (роль 2): approve на abd008c5c"]
        sources.run = FakeGh([_pr(324, head)], comments={324: three})
        gh_source.poll_github(self.ctx)
        p = self.ctx.state["github"]["prs"]["324"]
        self.assertNotIn("pr.quorum", [k for k, _ in self.kinds()])
        self.assertFalse(p["await_ci"])
        sources.run = FakeGh([_pr(324, head, "2026-11-04T11:00:00Z")],
                             comments={324: three + ["Данные (роль 6): approve на abd008c5c"]})
        gh_source.poll_github(self.ctx)
        self.assertIn(("pr.quorum", "#324 собран: approve backend, boards, plan на abd008c5c, CI ok"), self.kinds())

    def test_changes_reach_the_author_role_and_its_second_session(self):
        """#324 B2: автор по путям — базовая роль; changes доходит и до второй сессии (PR могла открыть она)."""
        sources.run = FakeGh([_pr(480, "c" * 40)], comments={480: ["**Линза плана (роль 2) — CHANGES на ccccccc**"]})
        gh_source.poll_github(self.ctx)
        rec = [e for e in read_from(os.path.join(self.d, "j.jsonl"), 0)[0] if e["kind"] == "pr.changes"]
        self.assertEqual([e["to"] for e in rec], [["backend", "backend-2", "backend-3"]])

    def test_author_approve_is_named_once_and_does_not_make_quorum(self):
        """SE-121: тело называет автора backend; его approve не засчитан: одно pr.own Контролю на голову, потом
        кворум трёх других линз, и строка кворума называет не засчитанный approve."""
        head = "d0d0d0d0d" + "0" * 31
        lens = [f"{x}: approve на d0d0d0d0d" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        body = {486: "Линзы: роль 4 — автор."}
        sources.run = FakeGh([_pr(486, head)], comments={486: lens}, bodies=body)
        gh_source.poll_github(self.ctx)
        own = [e for e in read_from(os.path.join(self.d, "j.jsonl"), 0)[0] if e["kind"] == "pr.own"]
        self.assertEqual([(e["text"], e["to"]) for e in own],
                         [("#486: approve автора backend на d0d0d0d0d не засчитан — линз 2/3", ["release"])])
        self.assertNotIn("pr.quorum", [k for k, _ in self.kinds()])
        lens.append("Линза фронтенда (роль 3): changes на 0000000")   # вердикт на старую голову: кворум тот же
        sources.run = FakeGh([_pr(486, head, "2026-11-04T10:30:00Z")], comments={486: lens}, bodies=body)
        gh_source.poll_github(self.ctx)
        sources.run = FakeGh([_pr(486, head, "2026-11-04T11:00:00Z")], bodies=body,
                             comments={486: lens + ["Контроль (роль 5): approve на d0d0d0d0d"]})
        gh_source.poll_github(self.ctx)
        self.assertIn(("pr.quorum", "#486 собран: approve boards, plan, release на d0d0d0d0d, CI ok; "
                                    "approve автора backend не засчитан"), self.kinds())
        self.assertEqual([k for k, _ in self.kinds()].count("pr.own"), 1, "pr.own — один раз на голову")

    def test_quorum_with_the_author_approve_at_once_has_no_own_event(self):
        """SE-121: кворум собран и без автора — pr.own не нужен, причину называет строка кворума."""
        head = "a2a2a2a2a" + "0" * 31
        labels = ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)", "Контроль (роль 5)")
        sources.run = FakeGh([_pr(489, head)], comments={489: [f"{x}: approve на a2a2a2a2a" for x in labels]},
                             bodies={489: "роль 4 — автор"})
        gh_source.poll_github(self.ctx)
        self.assertEqual([k for k, _ in self.kinds()], ["pr.quorum"])

    def test_only_the_body_line_drops_an_approve_paths_do_not(self):
        """SE-121 (координатор 06:40, вариант A): пути backend без строки — approve backend считается; строка
        «роль 2 — автор» при тех же путях — выпадает approve plan, и pr.changes адресован plan."""
        head = "e0e0e0e0e" + "0" * 31
        lens = [f"{x}: approve на e0e0e0e0e" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        sources.run = FakeGh([_pr(487, head), _pr(490, head)], comments={487: lens, 490: lens},
                             bodies={490: "Правка.\n\nЛинзы: роль 2 — автор."})
        gh_source.poll_github(self.ctx)
        prs = self.ctx.state["github"]["prs"]
        self.assertEqual((prs["487"]["author"], prs["487"]["author_line"]), ("backend", None))
        self.assertEqual((prs["490"]["author"], prs["490"]["author_line"]), ("plan", "plan"))
        self.assertIn(("pr.quorum", "#487 собран: approve backend, boards, plan на e0e0e0e0e, CI ok"), self.kinds())
        self.assertIn(("pr.own", "#490: approve автора plan на e0e0e0e0e не засчитан — линз 2/3"), self.kinds())
        self.assertNotIn("#490 собран", " ".join(t for _, t in self.kinds()))

    def test_pr_parsed_before_se121_reads_the_body_once_on_change(self):
        """Состояние до SE-121: author есть, author_line нет — при изменении PR одно чтение тела, строка действует."""
        head = "e1e1e1e1e" + "0" * 31
        lens = [f"{x}: approve на e1e1e1e1e" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        self.ctx.state["github"] = {"rev": gh_source.GH_STATE_REV, "prs": {"491": {
            "head": head, "updated": "x", "seen": [], "changes_by": [], "author": "backend", "checks": ["SUCCESS"]}}}
        fake = FakeGh([_pr(491, head)], comments={491: lens}, bodies={491: "роль 4 — автор"})
        sources.run = fake
        gh_source.poll_github(self.ctx)
        self.assertEqual(self.ctx.state["github"]["prs"]["491"]["author_line"], "backend")
        self.assertEqual(sum(c[:3] == ["gh", "pr", "view"] for c in fake.calls), 1)
        self.assertNotIn("pr.quorum", [k for k, _ in self.kinds()])

    def test_ci_recheck_does_not_read_the_body(self):
        """SE-121: тело PR — только при разборе автора; SE-123: перепроверка CI читает только проверки."""
        head = "f1f1f1f1f" + "0" * 31
        lens = [f"{x}: approve на f1f1f1f1f" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        fake = FakeGh([_pr(488, head)], comments={488: lens}, ci={488: "IN_PROGRESS"})
        sources.run = fake
        gh_source.poll_github(self.ctx)
        gh_source.poll_github(self.ctx)
        views = [c[c.index("--json") + 1] for c in fake.calls if c[:3] == ["gh", "pr", "view"]]
        self.assertEqual(views, ["files,statusCheckRollup,body,mergeable,mergeStateStatus,changedFiles,headRefOid",
                                 "statusCheckRollup,mergeable,mergeStateStatus,changedFiles,headRefOid"])   # S60-1: mergeable — тем же запросом

    def test_new_head_after_changes_goes_to_the_lens_role(self):
        sources.run = FakeGh([_pr(479, "a" * 40)], comments={479: ["**Линза корректности (роль 4) — CHANGES на aaaaaaa**"]})
        gh_source.poll_github(self.ctx)
        self.assertEqual(self.ctx.state["github"]["prs"]["479"]["changes_by"], ["backend"])
        sources.run = FakeGh([_pr(479, "b" * 40, "2026-11-04T11:00:00Z")])
        gh_source.poll_github(self.ctx)
        rec = [e for e in read_from(os.path.join(self.d, "j.jsonl"), 0)[0] if e["kind"] == "pr.newhead"]
        self.assertEqual([e["to"] for e in rec], [["backend"]])

    def test_stuck_merged_pr_is_reported_once_after_upgrade(self):
        # Состояние rev 1: #457 влит, но остался в prs; etag живой — без сброса 304 спрятал бы его навсегда.
        self.ctx.state["github"] = {"etag": 'W/"e1"', "prs": {"457": {"head": "b" * 40, "updated": "x",
                                                                       "seen": [], "changes_by": []}}}
        sources.run = FakeGh([], merged={457})
        gh_source.poll_github(self.ctx)
        st = self.ctx.state["github"]
        self.assertNotIn("457", st["prs"])
        self.assertIn(("pr.closed", "#457 влит"), self.kinds())
        self.assertEqual(st["rev"], gh_source.GH_STATE_REV)
        self.assertNotIn("etag", st, "etag REST-страницы снят (SE-119)")
        gh_source.poll_github(self.ctx)  # второй проход — тот же список, повторного «влит» нет
        self.assertEqual(self.kinds().count(("pr.closed", "#457 влит")), 1)

    def test_stuck_open_pr_without_author_is_resolved_after_upgrade(self):
        # rev 1 записывал head и updated до падения _gh_view: PR выглядел увиденным, но author и checks пусты.
        sha, upd = "9" * 40, "2026-11-04T10:00:00Z"
        self.ctx.state["github"] = {"etag": 'W/"e1"', "prs": {"458": {"head": sha, "updated": upd,
                                                                       "seen": [], "changes_by": []}}}
        sources.run = FakeGh([_pr(458, sha, upd)])
        gh_source.poll_github(self.ctx)
        p = self.ctx.state["github"]["prs"]["458"]
        self.assertEqual(p.get("checks"), ["SUCCESS"])
        self.assertIn("author", p)

    def test_one_failing_pr_does_not_stop_the_pass_and_is_retried(self):
        sources.run = FakeGh([_pr(1, "c" * 40), _pr(2, "d" * 40)], merged={9}, broken={1})
        self.ctx.state["github"] = {"etag": "", "rev": gh_source.GH_STATE_REV,
                                    "prs": {"9": {"head": "e" * 40, "updated": "x", "seen": [], "changes_by": []}}}
        with self.assertRaisesRegex(RuntimeError, r"PR с ошибкой: 1; #1: gh pr view"):
            gh_source.poll_github(self.ctx)
        st = self.ctx.state["github"]
        self.assertIn("author", st["prs"]["2"], "#2 разобран, хотя #1 упал раньше")
        self.assertNotIn("9", st["prs"], "цикл закрытых прошёл")
        self.assertEqual((st["prs"]["1"]["head"], st["prs"]["1"]["updated"]), ("", ""), "#1 не считается увиденным")
        sources.run = FakeGh([_pr(1, "c" * 40), _pr(2, "d" * 40)])
        gh_source.poll_github(self.ctx)
        self.assertIn("author", st["prs"]["1"])
        self.assertEqual(self.kinds().count(("pr.new", "#1 открыт: PR 1")), 1, "повтор не дублирует событие")

    def test_merged_pr_removes_its_worktree_and_reports_kept_ones(self):
        """OPS-52: ветка и база PR запоминаются из списка открытых; после «влит» — wt_gc.py branch по repo_root."""
        pr = dict(_pr(460, "c" * 40), branch="fix/done", base="main", fork=False)
        sources.run = FakeGh([pr])
        gh_source.poll_github(self.ctx)
        self.assertEqual(self.ctx.state["github"]["prs"]["460"]["branch"], "fix/done")
        gc_calls = []
        fake = FakeGh([], merged={460})

        def run(cmd, stdin=None, timeout=30):
            if cmd[2:4] == [gh_source.WT_GC, "branch"]:
                gc_calls.append(cmd)
                return 0, json.dumps([{"path": "/r/worktrees/fix/done", "branch": "fix/done", "removed": True},
                                      {"path": "/r/x", "branch": "fix/done", "removed": False, "reason": "незакоммиченные изменения: 2"}]), ""
            return fake(cmd, stdin, timeout)
        sources.run = run
        gh_source.poll_github(self.ctx)
        self.assertEqual([c[4:] for c in gc_calls], [[self.ctx.cfg["repo_root"], "fix/done", "--json", "--head", "c" * 40, "--base", "main"]])
        self.assertIn(("pr.closed", "#460 влит"), self.kinds())
        recs = [e for e in read_from(os.path.join(self.d, "j.jsonl"), 0)[0] if e["kind"] == "wt.gc"]
        self.assertEqual([(e["to"], e["text"]) for e in recs], [
            ([], "#460: worktree /r/worktrees/fix/done удалён"),
            (["coord"], "#460 влит, worktree /r/x оставлен — незакоммиченные изменения: 2")])

    def test_fork_pr_with_same_branch_name_is_not_ours(self):
        """Ревью #178: PR из форка с именем локальной ветки не должен убрать чужой worktree."""
        pr = dict(_pr(463, "f" * 40), branch="fix/done", base="main", fork=True)
        sources.run = FakeGh([pr])
        gh_source.poll_github(self.ctx)
        self.assertNotIn("branch", self.ctx.state["github"]["prs"]["463"])

    def test_closed_unmerged_pr_and_gc_failure_do_not_break_the_pass(self):
        pr = dict(_pr(461, "d" * 40), branch="fix/dropped", base="main", fork=False)
        sources.run = FakeGh([pr])
        gh_source.poll_github(self.ctx)
        fake = FakeGh([], closed={461})  # закрыт без мёржа — уборки нет
        sources.run = fake
        gh_source.poll_github(self.ctx)
        self.assertFalse([c for c in fake.calls if gh_source.WT_GC in c])
        self.assertNotIn("461", self.ctx.state["github"]["prs"])
        pr = dict(_pr(462, "e" * 40), branch="fix/boom", base="main", fork=False)
        sources.run = FakeGh([pr])
        gh_source.poll_github(self.ctx)
        fake = FakeGh([], merged={462})
        sources.run = lambda cmd, stdin=None, timeout=30: (1, "", "timeout") if gh_source.WT_GC in cmd else fake(cmd, stdin, timeout)
        gh_source.poll_github(self.ctx)
        self.assertNotIn("462", self.ctx.state["github"]["prs"])
        self.assertIn(("pr.closed", "#462 влит"), self.kinds())
        rec = [e for e in read_from(os.path.join(self.d, "j.jsonl"), 0)[0] if e["key"] == "wt:gc:462"]
        self.assertEqual([(e["to"], e["text"]) for e in rec], [(["coord"], "#462: уборка worktree fix/boom не удалась: timeout — wt_gc.py sweep")])

    def test_closed_pr_that_fails_stays_for_retry(self):
        sources.run = FakeGh([], broken={7})
        self.ctx.state["github"] = {"etag": "", "rev": gh_source.GH_STATE_REV,
                                    "prs": {"7": {"head": "f" * 40, "updated": "x", "seen": [], "changes_by": []}}}
        with self.assertRaises(RuntimeError):
            gh_source.poll_github(self.ctx)
        self.assertIn("7", self.ctx.state["github"]["prs"])
        self.assertNotIn("pr.closed", [k for k, _ in self.kinds()])

    def _known(self, *ns):
        return {str(n): {"head": "a" * 40, "updated": "2026-11-04T10:00:00Z", "seen": [], "changes_by": [],
                         "author": "backend", "checks": [], "body_verdicts": [], "ready": False}
                for n in ns}   # разобраны после SE-50 и документа релиза (Ф2)

    def test_one_list_call_covers_all_open_prs(self):
        """Дайджест 14.11 18:32: «#267 закрыт» при открытом PR — читалась одна страница из 50 при 161 открытом.
        SE-119: весь список — один gh pr list с нужными полями, без REST-страниц на 3,45 МБ."""
        self.ctx.state["github"] = {"etag": 'W/"e1"', "rev": gh_source.GH_STATE_REV,
                                    "prs": self._known(1, 2, 3, 4, 5)}
        fake = FakeGh([_pr(n, "a" * 40) for n in (1, 2, 3, 4, 5)])
        sources.run = fake
        gh_source.poll_github(self.ctx)
        lists = [c for c in fake.calls if c[:3] == ["gh", "pr", "list"]]
        self.assertEqual(lists, [["gh", "pr", "list", "--repo", FakeGh.REPO, "--state", "open", "--limit", "1000",
                                  "--json", gh_source.GH_FIELDS]])
        # Поля списка: прежние + ветка, база и форк для уборки worktree после мёржа (OPS-52); метки и голова —
        # источник review из этого же списка, без своего gh pr list (TB-172).
        self.assertEqual(gh_source.GH_FIELDS, "number,headRefOid,updatedAt,createdAt,title,headRefName,"
                         "baseRefName,isCrossRepository,labels,headRepository,headRepositoryOwner")
        self.assertFalse([c for c in fake.calls if c[:2] == ["gh", "api"]], "PR не менялись: ни списка REST, "
                         "ни комментариев")
        self.assertNotIn("etag", self.ctx.state["github"])
        self.assertEqual(sorted(self.ctx.state["github"]["prs"]), ["1", "2", "3", "4", "5"])
        self.assertNotIn("pr.closed", [k for k, _ in self.kinds()])
        self.assertFalse([c for c in fake.calls if c[:3] == ["gh", "pr", "view"]], "все в списке: разбирать нечего")

    def test_open_pr_missing_from_the_list_stays(self):
        # Потолок страниц или сдвиг списка между страницами: PR нет в списке, но gh pr view говорит OPEN.
        self.ctx.state["github"] = {"etag": "", "rev": gh_source.GH_STATE_REV, "prs": self._known(267, 300)}
        sources.run = FakeGh([_pr(300, "a" * 40)], closed={268})
        gh_source.poll_github(self.ctx)
        self.assertIn("267", self.ctx.state["github"]["prs"])
        self.assertNotIn("pr.closed", [k for k, _ in self.kinds()])

    def test_real_close_after_a_false_one_is_reported(self):
        # rev 2 записал ложный ключ gh:closed:268; настоящее закрытие — другой ключ, событие доходит.
        self.ctx.emit("gh:closed:268", "pr.closed", DIGEST, ["coord"], "#268 закрыт", "github")
        self.ctx.state["github"] = {"etag": "", "rev": gh_source.GH_STATE_REV, "prs": self._known(268)}
        sources.run = FakeGh([], closed={268})
        gh_source.poll_github(self.ctx)
        self.assertEqual(self.kinds().count(("pr.closed", "#268 закрыт")), 2)
        self.assertNotIn("268", self.ctx.state["github"]["prs"])

    def test_quorum_waiting_for_ci_is_rechecked_while_the_pr_is_unchanged(self):
        """SE-119: CI доезжает, не меняя PR. Раньше такой PR перепроверялся только на 304, а его почти не было."""
        head = "d" * 40
        three = [f"{x}: approve на ddddddd" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        sources.run = FakeGh([_pr(481, head)], comments={481: three}, ci={481: "IN_PROGRESS"})
        gh_source.poll_github(self.ctx)
        self.assertTrue(self.ctx.state["github"]["prs"]["481"]["await_ci"])
        self.assertNotIn("pr.quorum", [k for k, _ in self.kinds()])
        idle = FakeGh([_pr(481, head)], comments={481: three}, ci={481: "IN_PROGRESS"})
        sources.run = idle
        gh_source.poll_github(self.ctx)
        self.assertEqual([c[:3] for c in idle.calls if c[:2] != ["gh", "pr"] or c[2] != "list"],
                         [["gh", "pr", "view"]], "CI идёт: только статус проверок, комментарии не читаются (#292: 54 КБ)")
        self.assertTrue(self.ctx.state["github"]["prs"]["481"]["await_ci"])
        fake = FakeGh([_pr(481, head)], comments={481: three})
        sources.run = fake
        gh_source.poll_github(self.ctx)
        self.assertIn(("pr.quorum", "#481 собран: approve backend, boards, plan на ddddddddd, CI ok"), self.kinds())
        self.assertFalse(self.ctx.state["github"]["prs"]["481"]["await_ci"])
        gh_source.poll_github(self.ctx)
        self.assertEqual(len([c for c in fake.calls if c[:3] == ["gh", "pr", "view"]]), 1, "CI доехал: дальше без view")

    def lenses(self, n, sha):
        return {n: [f"{x}: approve на {sha[:7]}" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]}


if __name__ == "__main__":
    unittest.main()
