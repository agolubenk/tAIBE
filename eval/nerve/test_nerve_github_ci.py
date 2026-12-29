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
from datetime import datetime, timedelta, timezone

from test_nerve import CFG, FakeCtx, FakeGh, _pr

import gh_source  # noqa: E402
import quorum  # noqa: E402
import sources  # noqa: E402
from journal import read_from  # noqa: E402


class GithubPollCiTest(unittest.TestCase):
    """Опрос GitHub: перепроверка CI, ожидание кворума и backfill после перезапуска."""

    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d, ignore_errors=True)
        self.ctx = FakeCtx(self.d)
        self._run = sources.run
        self.addCleanup(setattr, sources, "run", self._run)

    def kinds(self):
        return [(e["kind"], e["text"]) for e in read_from(os.path.join(self.d, "j.jsonl"), 0)[0]]

    def _known(self, *ns):
        return {str(n): {"head": "a" * 40, "updated": "2026-11-04T10:00:00Z", "seen": [], "changes_by": [],
                         "author": "backend", "checks": [], "body_verdicts": [], "ready": False}
                for n in ns}   # разобраны после SE-50 и документа релиза (Ф2)

    def lenses(self, n, sha):
        return {n: [f"{x}: approve на {sha[:7]}" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]}

    def test_failed_ci_is_no_quorum_and_tells_the_author_once(self):
        """SE-86: кворум собирался при упавшем CI (quorum проверял только ci != "pending")."""
        head = "e" * 40
        sources.run = FakeGh([_pr(487, head)], comments=self.lenses(487, head), ci={487: ("SUCCESS", "FAILURE")})
        gh_source.poll_github(self.ctx)
        events = read_from(os.path.join(self.d, "j.jsonl"), 0)[0]
        self.assertNotIn("pr.quorum", [e["kind"] for e in events])
        self.assertEqual([(e["to"], e["class"], e["text"]) for e in events if e["kind"] == "pr.ci_failed"],
                         [(quorum.author_roles("backend", CFG["team"]["roles"]), "nervous",
                           "#487: линзы собраны (backend, boards, plan), CI упал на eeeeeeeee — кворума нет")],
                         "автору PR, сразу")
        self.assertTrue(self.ctx.state["github"]["prs"]["487"]["await_ci"], "ждёт повтора упавшего job")
        comments = self.lenses(487, head)
        comments[487].append("комментарий без вердикта")   # PR изменился, голова та же
        sources.run = FakeGh([_pr(487, head, "2026-11-04T10:30:00Z")], comments=comments,
                             ci={487: ("SUCCESS", "FAILURE")})
        gh_source.poll_github(self.ctx)
        self.assertEqual([k for k, _ in self.kinds()].count("pr.ci_failed"), 1, "одно событие на голову")

    def test_ci_failing_while_the_pr_waits_tells_the_author(self):
        """SE-86: линзы собраны, CI идёт — PR ждёт (await_ci); CI упал — pr.ci_failed, кворума нет."""
        head = "f" * 40
        sources.run = FakeGh([_pr(488, head)], comments=self.lenses(488, head), ci={488: "IN_PROGRESS"})
        gh_source.poll_github(self.ctx)
        self.assertTrue(self.ctx.state["github"]["prs"]["488"]["await_ci"])
        sources.run = FakeGh([_pr(488, head)], comments=self.lenses(488, head), ci={488: ("SUCCESS", "CANCELLED")})
        gh_source.poll_github(self.ctx)
        kinds = [k for k, _ in self.kinds()]
        self.assertEqual((kinds.count("pr.quorum"), kinds.count("pr.ci_failed")), (0, 1))
        self.assertTrue(self.ctx.state["github"]["prs"]["488"]["await_ci"], "ждёт повтора упавшего job")

    def test_green_rerun_on_a_quiet_pr_gives_one_quorum(self):
        """SE-86, линза backend #252: повтор упавшего job зеленеет на той же голове, PR не меняется. Проверки — раз в
        FAILED_CI_EVERY, комментарии при провале не читаются; зелёный повтор — один pr.quorum, pr.ci_failed — один."""
        head, t0 = "c" * 40, self.ctx.now
        views, reads = [], []

        def at(seconds, ci):
            self.ctx.now = t0 + timedelta(seconds=seconds)
            fake = FakeGh([_pr(490, head)], comments=self.lenses(490, head), ci={490: ci})
            sources.run = fake
            gh_source.poll_github(self.ctx)
            views.append(len([c for c in fake.calls if c[:3] == ["gh", "pr", "view"]]))
            reads.append(len([c for c in fake.calls if c[:2] == ["gh", "api"]]))

        every = gh_source.FAILED_CI_EVERY
        for s in (0, 15, 30, every):
            at(s, ("SUCCESS", "FAILURE"))
        at(every + 15, ("SUCCESS", "IN_PROGRESS"))      # Контроль запустил повтор упавшего job
        at(every + 30, ("SUCCESS", "SUCCESS"))
        at(every + 45, ("SUCCESS", "SUCCESS"))
        self.assertEqual(views, [1, 1, 0, 0, 1, 1, 0], "провал — раз в FAILED_CI_EVERY, повтор идёт — каждый проход")
        self.assertEqual(reads, [1, 0, 0, 0, 0, 1, 0], "комментарии — на голове и когда CI зелёный")
        kinds = [k for k, _ in self.kinds()]
        self.assertEqual((kinds.count("pr.quorum"), kinds.count("pr.ci_failed")), (1, 1))
        self.assertIn(("pr.quorum", "#490 собран: approve backend, boards, plan на ccccccccc, CI ok"), self.kinds())
        self.assertFalse(self.ctx.state["github"]["prs"]["490"]["await_ci"])

    def test_cached_failure_is_reread_when_the_pr_changes(self):
        """SE-86, линза Контроля #252 (проход 4): кэш failure, затем новый комментарий и зелёный CI на той же голове —
        pr.quorum сразу, без ожидания FAILED_CI_EVERY."""
        head = "d" * 40
        sources.run = FakeGh([_pr(491, head)], comments=self.lenses(491, head), ci={491: ("SUCCESS", "FAILURE")})
        gh_source.poll_github(self.ctx)
        comments = self.lenses(491, head)
        comments[491].append("повтор unit зелёный")   # PR изменился, голова та же
        self.ctx.now += timedelta(seconds=15)
        sources.run = FakeGh([_pr(491, head, upd="2026-11-04T10:05:00Z")], comments=comments,
                             ci={491: ("SUCCESS", "SUCCESS")})
        gh_source.poll_github(self.ctx)
        kinds = [k for k, _ in self.kinds()]
        self.assertEqual((kinds.count("pr.quorum"), kinds.count("pr.ci_failed")), (1, 1))
        self.assertIn(("pr.quorum", "#491 собран: approve backend, boards, plan на ddddddddd, CI ok"), self.kinds())

    def test_new_head_drops_the_failed_ci_interval_of_the_old_head(self):
        """SE-86, линза backend #252: ci_at — от провала старой головы. Новая голова с провалом на тихом PR читает
        проверки следующим проходом, а не через FAILED_CI_EVERY от старой."""
        old, new, t0, views = "a1" * 20, "b2" * 20, self.ctx.now, []
        for s, head, upd in ((0, old, "2026-11-04T10:00:00Z"), (15, old, "2026-11-04T10:00:00Z"),
                             (30, new, "2026-11-04T10:05:00Z"), (45, new, "2026-11-04T10:05:00Z")):
            self.ctx.now = t0 + timedelta(seconds=s)
            fake = FakeGh([_pr(492, head, upd=upd)], comments=self.lenses(492, head), ci={492: ("SUCCESS", "FAILURE")})
            sources.run = fake
            gh_source.poll_github(self.ctx)
            views.append(len([c for c in fake.calls if c[:3] == ["gh", "pr", "view"]]))
        self.assertEqual(views, [1, 1, 1, 1], "провал новой головы перечитывается сразу, ci_at старой снят")
        self.assertEqual([k for k, _ in self.kinds()].count("pr.ci_failed"), 2)   # по одному на голову

    def test_unknown_ci_value_waits_without_events(self):
        """SE-86: незнакомое значение GitHub — не ok и не провал: PR ждёт CI, событий нет."""
        head = "9" * 40
        sources.run = FakeGh([_pr(489, head)], comments=self.lenses(489, head), ci={489: ("SUCCESS", "NEW_VALUE")})
        gh_source.poll_github(self.ctx)
        self.assertFalse({"pr.quorum", "pr.ci_failed"} & {k for k, _ in self.kinds()})
        self.assertTrue(self.ctx.state["github"]["prs"]["489"]["await_ci"])

    def test_ci_is_reread_while_comments_keep_changing_the_pr(self):
        """SE-123: PR ждёт только CI, а updatedAt меняется каждый проход (комментарии) — его разбирает основной путь,
        а не _recheck_ci. Раньше проверки при той же голове не перечитывались: «pending» держался до тихого прохода."""
        head = "f" * 40
        three = [f"{x}: approve на fffffff" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        sources.run = FakeGh([_pr(486, head)], comments={486: three}, ci={486: "IN_PROGRESS"})
        gh_source.poll_github(self.ctx)
        self.assertTrue(self.ctx.state["github"]["prs"]["486"]["await_ci"])
        fake = FakeGh([_pr(486, head, upd="2026-11-04T10:05:00Z")], comments={486: three + ["вопрос по ходу"]})
        sources.run = fake
        gh_source.poll_github(self.ctx)
        self.assertIn(("pr.quorum", "#486 собран: approve backend, boards, plan на fffffffff, CI ok"), self.kinds())
        self.assertFalse(self.ctx.state["github"]["prs"]["486"]["await_ci"])
        self.assertEqual([c[c.index("--json") + 1] for c in fake.calls if c[:3] == ["gh", "pr", "view"]],
                         ["statusCheckRollup,mergeable,mergeStateStatus,changedFiles,body,headRefOid"], "проверки, mergeable, тело (SE-50) и голова — одним view")

    def test_checks_of_a_newer_head_are_not_taken_for_the_listed_one(self):
        """SE-131 N1: push между `gh pr list` и `gh pr view` — view отдаёт проверки новой головы. Раньше они
        записывались к голове из списка, и кворум старой головы мог собраться по чужому CI."""
        old, new = "c3c3c3c3c" + "0" * 31, "c4c4c4c4c" + "0" * 31
        three = [f"{x}: approve на c3c3c3c3c" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        sources.run = FakeGh([_pr(494, old)], comments={494: three}, ci={494: "IN_PROGRESS"})
        gh_source.poll_github(self.ctx)
        p = self.ctx.state["github"]["prs"]["494"]
        self.assertTrue(p["await_ci"])
        sources.run = FakeGh([_pr(494, old)], comments={494: three}, heads={494: new})   # перепроверка CI
        gh_source.poll_github(self.ctx)
        self.assertEqual((p["head"], p["checks"]), (old, ["IN_PROGRESS"]))
        sources.run = FakeGh([_pr(494, old), _pr(495, old)], comments={495: three}, heads={494: new, 495: new})
        gh_source.poll_github(self.ctx)                                                # разбор нового PR
        q = self.ctx.state["github"]["prs"]["495"]
        self.assertEqual((q["head"], q["updated"]), ("", ""), "не разобран: следующий проход — по новой голове")
        self.assertNotIn("pr.quorum", [k for k, _ in self.kinds()])

    def test_stale_head_in_a_pass_does_not_end_the_backfill(self):
        """Линза Claude #397, п. 2: давний PR дважды подряд с другой головой в gh pr view — второй проход (fresh 0)
        кончал догон, и третий давал ложное «#N открыт»."""
        old, new = "c6" * 20, "c7" * 20
        for _ in range(2):
            sources.run = FakeGh([_pr(500, old)], heads={500: new})
            gh_source.poll_github(self.ctx)
        sources.run = FakeGh([_pr(500, new)])
        gh_source.poll_github(self.ctx)
        self.assertNotIn("pr.new", [k for k, _ in self.kinds()], "давний PR: «открыт» не приходит")

    def test_stale_head_for_5_passes_in_a_row_gives_one_coord_event_per_head(self):
        """SE-134: gh pr view отдаёт не ту голову, что список, — PR пропускается молча (SE-131). Пять проходов подряд —
        одно событие координатору на голову списка; удачное чтение обнуляет счёт."""
        old, new, newer = "d4" * 20, "d5" * 20, "d6" * 20
        three = [f"{x}: approve на d4d4d4d" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]

        def passes(count, listed=old, heads=None, upd="2026-11-04T10:00:00Z"):
            for _ in range(count):
                sources.run = FakeGh([_pr(498, listed, upd=upd)], comments={498: three}, ci={498: "IN_PROGRESS"},
                                     heads={498: heads} if heads else None)
                gh_source.poll_github(self.ctx)
            return [t for k, t in self.kinds() if k == "pr.stale"]

        passes(1)
        self.assertTrue(self.ctx.state["github"]["prs"]["498"]["await_ci"])
        passes(4, heads=new)
        self.assertEqual(passes(1), [], "четыре подряд, потом удачное чтение — счёт с нуля")
        self.assertEqual(passes(4, heads=new), [])
        self.assertEqual(passes(1, heads=new),
                         ["#498: 5 проходов подряд gh pr view отдаёт голову d5d5d5d5d, а список — d4d4d4d4d; "
                          "PR не разбирается"])
        self.assertEqual(len(passes(3, heads=new)), 1, "одно событие на голову списка")
        self.assertEqual(len(passes(5, listed=new, heads=newer, upd="2026-11-04T10:05:00Z")), 2, "новая голова списка")

    def test_stale_count_resets_after_a_pass_that_parses_the_pr(self):
        """SE-134: PR меняется каждый проход (основной путь, не перепроверка CI). Удачный разбор тоже обнуляет счёт."""
        old, new, minute = "d7" * 20, "d8" * 20, iter(range(60))

        def passes(count, heads=None):
            for _ in range(count):
                sources.run = FakeGh([_pr(499, old, upd=f"2026-11-04T10:{next(minute):02d}:00Z")],
                                     heads={499: heads} if heads else None)
                gh_source.poll_github(self.ctx)
            return [t for k, t in self.kinds() if k == "pr.stale"]

        passes(4, heads=new)
        self.assertEqual(passes(1), [], "разобран: счёт с нуля")
        self.assertEqual(passes(4, heads=new), [])
        self.assertEqual(len(passes(1, heads=new)), 1)

    def test_head_without_checks_waits_for_ci(self):
        """SE-126: сразу после push у головы нет ни одной проверки. Три approve — ожидание CI, а не pr.quorum с «CI ok»."""
        head = "e" * 40
        three = [f"{x}: approve на eeeeeee" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        sources.run = FakeGh([_pr(482, head)], comments={482: three}, ci={482: ""})
        gh_source.poll_github(self.ctx)
        p = self.ctx.state["github"]["prs"]["482"]
        self.assertEqual((p["checks"], p["await_ci"]), ([], True))
        self.assertNotIn("pr.quorum", [k for k, _ in self.kinds()])
        sources.run = FakeGh([_pr(482, head)], comments={482: three})
        gh_source.poll_github(self.ctx)
        self.assertIn(("pr.quorum", "#482 собран: approve backend, boards, plan на eeeeeeeee, CI ok"), self.kinds())
        self.assertFalse(p["await_ci"])

    def test_no_checks_for_30_min_gives_quorum_with_ci_none_then_normal_rule(self):
        """SE-126, решение координатора 05:50: у PR вне фильтров paths проверок не будет. Через 30 мин после головы —
        pr.quorum с «CI: none» и одно событие координатору; дальше gh pr view раз в 15 мин; проверки появились —
        обычное правило CI; новая голова сбрасывает отсчёт."""
        head, t0 = "f" * 40, self.ctx.now
        three = [f"{x}: approve на {{}}" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        views, reads = [], []

        def at(minutes, sha=head, ci=""):
            self.ctx.now = t0 + timedelta(minutes=minutes)
            fake = FakeGh([_pr(483, sha)], comments={483: [c.format(sha[:7]) for c in three]}, ci={483: ci})
            sources.run = fake
            gh_source.poll_github(self.ctx)
            views.append(len([c for c in fake.calls if c[:3] == ["gh", "pr", "view"]]))
            reads.append(len([c for c in fake.calls if c[:2] == ["gh", "api"]]))

        def events(kind):
            return [t for k, t in self.kinds() if k == kind]

        for m in (0, 29):
            at(m)
        self.assertEqual(events("pr.quorum"), [], "до 30 мин пустой список — CI ещё не стартовал")
        for m in (31, 35, 45, 47):
            at(m)
        self.assertEqual(views, [1, 1, 1, 0, 0, 1], "до 30 мин — каждый проход, дальше раз в 15 мин")
        self.assertEqual(reads, [1, 0, 1, 0, 0, 0], "комментарии — на голове и один раз на «CI: none», не раз в 15 мин")
        self.assertEqual(events("pr.quorum"),
                         ["#483 собран: approve backend, boards, plan на fffffffff, CI: none (проверок нет 30 мин)"])
        self.assertEqual(len(events("pr.nochecks")), 1)
        self.assertTrue(self.ctx.state["github"]["prs"]["483"]["await_ci"], "CI: none — ожидание не снято")
        at(50, ci="SUCCESS")
        self.assertEqual(views[-1], 0, "проверки заметны на следующем чтении раз в 15 мин")
        at(62, ci="SUCCESS")
        self.assertEqual(events("pr.quorum")[-1], "#483 собран: approve backend, boards, plan на fffffffff, CI ok")
        self.assertFalse(self.ctx.state["github"]["prs"]["483"]["await_ci"])
        new = "1" * 40
        at(63, new)
        at(64, new)
        self.assertEqual(views[-2:], [1, 1], "новая голова: снова каждый проход")
        self.assertEqual(len(events("pr.quorum")), 2)
        at(94, new)
        self.assertEqual(len(events("pr.quorum")), 3)
        self.assertEqual(len(events("pr.nochecks")), 2)

    def test_ci_registered_after_the_first_view_gives_normal_quorum_not_none(self):
        """Линза Claude #371, B1: первое чтение после push видит [] (CI ещё не зарегистрирован), две линзы — без
        ожидания CI; третья через 40 мин. Старый [] не даёт «CI: none»: пустой список перечитывается."""
        head, t0 = "a1" * 20, self.ctx.now
        lens = [f"{x}: approve на a1a1a1a" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        sources.run = FakeGh([_pr(484, head)], comments={484: lens[:2]}, ci={484: ""})
        gh_source.poll_github(self.ctx)
        p = self.ctx.state["github"]["prs"]["484"]
        self.assertEqual((p["checks"], p["await_ci"]), ([], False))
        self.ctx.now = t0 + timedelta(minutes=40)
        sources.run = FakeGh([_pr(484, head, upd="2026-11-04T10:40:00Z")], comments={484: lens}, ci={484: "FAILURE"})
        gh_source.poll_github(self.ctx)
        self.assertEqual([(k, t) for k, t in self.kinds() if k in ("pr.quorum", "pr.nochecks", "pr.ci_failed")],
                         [("pr.ci_failed", "#484: линзы собраны (backend, boards, plan), CI упал на a1a1a1a1a — кворума нет")],
                         "обычное правило, не «CI: none»: упавший CI — pr.ci_failed автору, кворума нет (SE-86)")
        self.assertEqual(p["head_at"], t0.strftime("%Y-%m-%dT%H:%M:%SZ"), "head_at — только от новой головы")

    def test_failed_reads_on_ci_none_do_not_lose_the_quorum(self):
        """Линза Claude #371: B2 — упавшее чтение комментариев не ставит none_head, «CI: none» приходит на следующей
        перепроверке; ci_at — после удачного gh pr view: сбой view повторяется следующим проходом, а не через 15 мин."""
        head, t0 = "b2" * 20, self.ctx.now
        lens = [f"{x}: approve на b2b2b2b" for x in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]

        def at(minutes, **kw):
            self.ctx.now = t0 + timedelta(minutes=minutes)
            fake = FakeGh([_pr(485, head)], comments={485: lens}, ci={485: ""}, **kw)
            sources.run = fake
            try:
                gh_source.poll_github(self.ctx)
            except RuntimeError:
                pass
            return [c[:3] for c in fake.calls if c[:3] != ["gh", "pr", "list"]]

        def none():
            return [t for k, t in self.kinds() if k == "pr.quorum"]

        at(0)
        self.assertEqual(at(31, broken=(485,)), [["gh", "pr", "view"]])
        self.assertEqual(at(32, mute=(485,)),
                         [["gh", "pr", "view"], ["gh", "api", f"repos/{FakeGh.REPO}/issues/485/comments?per_page=100"]])
        self.assertEqual(none(), [])
        self.assertEqual(at(40), [], "после удачного чтения — раз в 15 мин")
        at(47)
        self.assertEqual(none(), ["#485 собран: approve backend, boards, plan на b2b2b2b2b, CI: none (проверок нет 30 мин)"])
        self.assertEqual(at(63), [["gh", "pr", "view"]], "«CI: none» разобран: комментарии больше не читаются")

    def test_upgrade_backfill_is_capped_and_says_open_only_for_new_prs(self):
        old = [_pr(n, "b" * 40, created="2026-11-01T10:00:00Z") for n in range(1, 26)]
        self.ctx.state["github"] = {"etag": 'W/"e1"', "rev": 2, "prs": {}}
        sources.run = FakeGh(old)
        gh_source.poll_github(self.ctx)
        st = self.ctx.state["github"]
        self.assertEqual(len(st["prs"]), gh_source.GH_NEW_PER_PASS)
        self.assertEqual(st["rev"], gh_source.GH_STATE_REV)
        self.assertIn("backfill", st)
        new = _pr(26, "c" * 40, created="2999-01-01T00:00:00Z")
        sources.run = FakeGh(old + [new])
        gh_source.poll_github(self.ctx)
        self.assertEqual(len(st["prs"]), 26)
        self.assertIn("backfill", st, "проход с новыми для Нерва PR догон не кончает (SE-131)")
        gh_source.poll_github(self.ctx)
        self.assertNotIn("backfill", st)
        self.assertEqual([t for k, t in self.kinds() if k == "pr.new"], ["#26 открыт: PR 26"])

    def test_pr_opened_during_a_restart_gap_says_open(self):
        """SE-120: граница догона — самое позднее updated известных PR, а не старт нового процесса. PR, открытый
        в паузе перезапуска, получает «открыт»; давний PR, впервые увиденный новым кодом, — нет."""
        known = self._known(1)
        known["1"]["updated"] = "2026-11-05T00:00:00Z"
        self.ctx.state["github"] = {"rev": 2, "prs": known}
        sources.run = FakeGh([_pr(1, "a" * 40, "2026-11-05T00:00:00Z"),
                              _pr(2, "b" * 40, created="2026-11-05T00:05:00Z"),
                              _pr(3, "c" * 40, created="2026-11-04T10:00:00Z")])
        gh_source.poll_github(self.ctx)
        self.assertEqual([t for k, t in self.kinds() if k == "pr.new"], ["#2 открыт: PR 2"])
        self.assertEqual(sorted(self.ctx.state["github"]["prs"]), ["1", "2", "3"])

    def test_empty_list_does_not_end_the_backfill(self):
        """SE-123: `gh pr list` с кодом 0 отдал [] или часть списка — проход без ошибок, но известный PR вне списка
        ещё открыт. Раньше догон на этом кончался, и давние PR потом шли «открыт» (линза #340: 112 ложных pr.new)."""
        self.ctx.state["github"] = {"rev": gh_source.GH_STATE_REV, "backfill": "2026-11-05T00:00:00Z",
                                    "prs": self._known(1)}
        sources.run = FakeGh([])
        gh_source.poll_github(self.ctx)
        st = self.ctx.state["github"]
        self.assertEqual((st.get("backfill"), sorted(st["prs"])), ("2026-11-05T00:00:00Z", ["1"]))
        sources.run = FakeGh([_pr(1, "a" * 40), _pr(2, "b" * 40, created="2026-11-04T10:00:00Z")])
        gh_source.poll_github(self.ctx)
        self.assertEqual([t for k, t in self.kinds() if k == "pr.new"], [], "давний PR из догона — без «открыт»")
        self.assertIn("backfill", st, "#2 впервые в списке: догон ждёт прохода без новых PR (SE-131)")
        gh_source.poll_github(self.ctx)
        self.assertNotIn("backfill", st, "список полон и без новых PR — догон окончен")

    def test_empty_list_on_fresh_state_keeps_the_backfill(self):
        """Контроль #393: при пустом known пустой ответ gh тоже не кончает догон (`set() >= set()` — истина)."""
        self.ctx.state["github"] = {"rev": 2, "prs": {}}
        sources.run = FakeGh([])
        gh_source.poll_github(self.ctx)
        self.assertIn("backfill", self.ctx.state["github"])

    def test_partial_list_on_fresh_state_does_not_end_the_backfill(self):
        """SE-131 N3: свежее состояние, gh отдал часть списка с кодом 0. Все известные PR в списке, и раньше догон на
        этом кончался — давний PR из недочитанной части шёл потом «открыт». Теперь догон кончается на проходе, где
        не было ни одного нового для Нерва PR: список подтверждён вторым чтением."""
        self.ctx.state["github"] = {"rev": 2, "prs": {}}
        old = [_pr(n, "a" * 40, created="2026-11-01T10:00:00Z") for n in (1, 2)]
        sources.run = FakeGh(old[:1])
        gh_source.poll_github(self.ctx)
        st = self.ctx.state["github"]
        self.assertIn("backfill", st)
        sources.run = FakeGh(old)
        gh_source.poll_github(self.ctx)
        self.assertEqual([t for k, t in self.kinds() if k == "pr.new"], [], "давний PR из недочитанной части")
        self.assertIn("backfill", st)
        gh_source.poll_github(self.ctx)
        self.assertNotIn("backfill", st, "проход без новых PR — догон окончен")

    def test_backfill_boundary_ignores_bad_dates_and_the_future(self):
        p = lambda u: {"updated": u}  # noqa: E731
        since = gh_source._backfill_since
        self.assertEqual(since({"1": p("2026-11-04T10:00:00Z"), "2": p("2026-11-05T00:00:00Z"), "3": p("x"),
                                "4": p("")}), "2026-11-05T00:00:00Z")
        now = since({})
        self.assertRegex(now, gh_source.ISO_RE)
        self.assertLess(since({"1": p("2999-01-01T00:00:00Z")}), "2999", "не позже текущего момента")
        self.assertEqual(since({"1": p("x")})[:4], now[:4], "нет дат — сейчас, как до SE-120")


if __name__ == "__main__":
    unittest.main()
