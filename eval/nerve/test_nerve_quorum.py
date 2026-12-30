# -*- coding: utf-8 -*-
"""Тесты кворума, бюджета и журнала Нерва на синтетике: python3 -I -m unittest discover -s eval/nerve -p 'test_*.py'"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается

import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

from test_nerve import CFG, LR, MSK, TEAM, pv, wj

import budget  # noqa: E402
import products  # noqa: E402
import quorum  # noqa: E402
import sources  # noqa: E402
from journal import NERVOUS, Journal, read_from  # noqa: E402


class QuorumTest(unittest.TestCase):
    def test_parses_t3_verdict_styles(self):
        self.assertEqual(pv("**Бэкенд: approve на 46b9f87e1.** План реализуем"),
                         {"lens": "backend", "verdict": "approve", "sha": "46b9f87e1"})
        v = pv("\n\nQA: changes на 901feb3e5 — тест падает")
        self.assertEqual((v["lens"], v["verdict"]), ("coord", "changes"))
        self.assertIsNone(pv("Спасибо, посмотрю позже"))

    def test_lens_name_signs_a_verdict(self):
        """SE-74: линзы tAIBE подписываются названием линзы, без слова «линза» (на 30 PR потеряно 28 из 134 вердиктов).
        Ключ — по-прежнему «роль N», затем lens_roles, затем само название."""
        cases = {
            "корректность: approve на b78da37c7": ("корректность", "approve", "b78da37c7"),
            "ресурсы: approve на 18640d845": ("ресурсы", "approve", "18640d845"),
            "Ресурсы (план, роль 2): changes на 8916b7a6e": ("plan", "changes", "8916b7a6e"),
            "ресурсы (роль 4): approve на 18640d845": ("backend", "approve", "18640d845"),
            "ресурсы сервер→браузер (роль 4): approve на b78da37c7": ("backend", "approve", "b78da37c7"),
            "корректность (роль 4): approve на 2e946a8a5": ("backend", "approve", "2e946a8a5"),
            "Инструмент: approve на 2e946a8a5": ("инструмент", "approve", "2e946a8a5"),
            "Инструмент (.claude/skills): changes на 2e946a8a5": ("инструмент", "changes", "2e946a8a5"),
            "Документы/корректность: approve на 2e946a8a5": ("документы/корректность", "approve", "2e946a8a5"),
            "Resources: approve on 2e946a8a5": ("resources", "approve", "2e946a8a5"),
        }
        for body, want in cases.items():
            v = pv(body)
            self.assertEqual((v["lens"], v["verdict"], v["sha"]) if v else None, want, body)
        for body in ("Ответ линзе ресурсов (changes на 8916b7a6e) — голова fda5df42c. `daily_git.run_net`: …",
                     "Ответ Контролю (changes на fda5df42c) — голова 66f6273c3.",
                     "Ресурсы: changes на 8916b7a6e учтены", "Автор, корректность: approve на 2e946a8a5"):
            self.assertIsNone(pv(body), body)
        # «<линза> (роль N)» — подпись Т3 с 13.11: «boards (роль 6)» не узнавалась ни словом, ни lens_roles.
        roles = ["coord", "plan", "frontend", "backend", "release", "boards"]
        for body, want in {"boards (роль 6): approve на 6da688033": ("boards", "approve", "6da688033"),
                           "boards (роль 6): approve переношу на 707414982": ("boards", "approve", "707414982"),
                           "frontend (роль 3): changes на 77bdb4ae9": ("frontend", "changes", "77bdb4ae9")}.items():
            v = quorum.parse_verdict(body, [], roles)
            self.assertEqual((v["lens"], v["verdict"], v["sha"]) if v else None, want, body)
        for body in ("boards (роль 9): approve на 6da688033", "Ответ (роль 6): approve на 6da688033",
                     "frontend, автор (роль 3): approve на 77bdb4ae9", "boards: approve на 6da688033"):
            self.assertIsNone(quorum.parse_verdict(body, [], roles), body)
        head = "b78da37c7" + "0" * 31
        vs = [pv(x) for x in ("Продукт (план, роль 2): approve на b78da37c7",
                              "ресурсы сервер→браузер (роль 4): approve на b78da37c7",
                              "корректность: approve на b78da37c7")]
        # Пустой список проверок — pending (SE-126): кворум считается на зелёном CI.
        self.assertEqual(quorum.quorum(vs, head, ["SUCCESS"])[:2], (True, ["backend", "plan", "корректность"]))

    def test_role_number_signs_a_verdict(self):
        """SE-139: «Роль 2: approve на <sha>» и «Инструменты (роль 6): …» нерв не засчитывал — у #406 одна линза
        из трёх. «роль N» из team.roles — линза этой роли; подпись со словом «автор» — не линза (SE-121)."""
        sha = "2448b3ee10a04288828c83fc6be0bade9870484d"
        for body, want in {f"Роль 2: approve на {sha}": "plan",
                           f"Инструменты (роль 6): approve на {sha}": "boards",
                           f"Инструменты (роль 6, линия r.37tl): approve на {sha} · дельта = слияние": "boards",
                           f"Линза «инструменты» (роль 6, линия r.37tl.37uf): approve на {sha} — перенос": "boards",
                           f"**Роль 5:** changes на {sha}": "release"}.items():
            v = pv(body)
            self.assertEqual((v["lens"], v["sha"]) if v else None, (want, sha), body)
        for body in (f"роль 3 — автор: approve на {sha}", f"Роль 3, автор: approve на {sha}",
                     f"Роль {len(TEAM) + 1}: approve на {sha}"):
            self.assertIsNone(pv(body), body)
        head = sha
        vs = [pv(x) for x in (f"Роль 2: approve на {sha}", f"Инструменты (роль 6): approve на {sha}",
                              f"Контроль (роль 5): approve на {sha}")]
        self.assertEqual(quorum.quorum(vs, head, ["SUCCESS"])[:2], (True, ["boards", "plan", "release"]))

    def test_old_approve_sha_still_counts(self):
        """Прежний формат: «approve <sha>», «approve на <sha>», «approve @<sha>», «changes at <sha>»."""
        self.assertEqual(pv("**Бэкенд: approve 46b9f87e1**"),
                         {"lens": "backend", "verdict": "approve", "sha": "46b9f87e1"})
        self.assertEqual(pv("Контроль: approve @46B9F87E1")["sha"], "46b9f87e1")
        self.assertEqual(pv("Линза QA: changes at 901feb3e5")["verdict"], "changes")
        self.assertEqual(pv("Линза QA: APPROVED на 901feb3e5")["verdict"], "approve")

    def test_accept_on_sha_counts_as_approve(self):
        """TB-84 ч. 2: вердикты линз Т3 — «ACCEPT на <sha>» (HR #481, #478, #477)."""
        self.assertEqual(pv("**Линза «корректность и отказы» (роль 4) — ACCEPT на 1d66762204**"),
                         {"lens": "backend", "verdict": "approve", "sha": "1d66762204"})
        self.assertEqual(pv("## Линза «корректность и отказы»: **ACCEPT** на `2bc2b66ff`"),
                         {"lens": "корректность и отказы", "verdict": "approve", "sha": "2bc2b66ff"})
        cases = {
            "**Линза «продукт и простота» — ACCEPT на голове `479bcdaf9`.**": "479bcdaf9",
            "Линза «продукт и простота» (роль 2): **ACCEPT перенесён на `c6d61b7dd`**. Дельта сверена": "c6d61b7dd",
            "**«Correctness and failures» lens (role 4): ACCEPT holds on a481926a2** (05.11)": "a481926a2",
            "**HR #477 (#660), линза «продукт и простота» (роль 2, план): ACCEPT на 9e9b77ce9**": "9e9b77ce9",
            "**Контроль (роль 5: безопасность · отказы · поставка) — ACCEPT на голове `479bcdaf9`**": "479bcdaf9",
            "**Линза «дизайн» — ACCEPT с условиями на 1d66762204**: два нита": "1d66762204",
            "**Линза «дизайн» — **ACCEPT** с оговорками на 1d66762204": "1d66762204",
            "Линза корректности: approve with changes на 1d66762204": "1d66762204",
            "Линза корректности, ACCEPT на 1d66762204": "1d66762204",
            "Линза корректности — вердикт ACCEPT на 1d66762204": "1d66762204",
        }
        for body, sha in cases.items():
            v = pv(body)
            self.assertEqual((v["verdict"], v["sha"]), ("approve", sha), body)

    def test_reject_counts_as_changes(self):
        for body in ("**Линза «корректность и отказы» (роль 6) — REJECT на 54c85848b**",
                     "Линза QA: reject на 54c85848b", "**Линза роли 1 (QA): CHANGES на 54c85848b**",
                     "Линза QA — REJECTED на 54c85848b", "Линза QA — CHANGES REQUESTED на 54c85848b",
                     "Линза QA — CHANGES_REQUESTED @54c85848b", "Линза QA — REQUEST CHANGES на 54c85848b",
                     "Линза QA — REJECT (на 54c85848b)", "Линза QA — REJECT, голова 54c85848b",
                     "Линза QA — REJECT на [54c85848b](https://github.com/x/y/commit/54c85848b)",
                     "Линза QA — REJECT по голове 54c85848b", "Линза QA — REJECT на коммит 54c85848b"):
            v = pv(body)
            self.assertEqual((v["verdict"], v["sha"]), ("changes", "54c85848b"), body)

    def test_non_lens_author_does_not_count(self):
        """TB-84 ч. 1, повтор HR #478: строка автора PR со словом CHANGES и SHA головы — не вердикт."""
        self.assertIsNone(pv("Голова **2bc2b66ff** — правка по линзе ресурсов Контроля 8c (CHANGES на 3b34254e2): "
                             "таймауты шлюза 504 и 524 больше не повторяются"))
        for body in ("Голова 2bc2b66ff — линза Контроля: CHANGES на 3b34254e2",
                     "**Автор (роль 3, t3-frontend): ACCEPT на 2bc2b66ff**",
                     "Авторская правка по линзе корректности: changes на 2bc2b66ff",
                     "Ответ линзе «корректность и отказы»: changes на 2bc2b66ff учтены",
                     "Ответ линзе «корректность и отказы»: changes на 2bc2b66ff",
                     "Сводка линз: ACCEPT на 2bc2b66ff (3/3)", "Итог по линзам: ACCEPT на 2bc2b66ff",
                     "Итог Контроля: ACCEPT на 2bc2b66ff", "Проверено автором: approve на 2bc2b66ff",
                     "Спасибо: ACCEPT на 2bc2b66ff", "ACCEPT на 2bc2b66ff"):
            self.assertIsNone(pv(body), body)

    def test_hex_elsewhere_on_the_line_is_not_the_sha(self):
        """SHA — только токен за словом вердикта; SHA до слова или дальше по строке не берётся."""
        for body in ("**Линза «продукт и простота» (роль 1), голова 19fda2dc7: **ACCEPT**.",
                     "**Линза DevOps (память, деплой, health), голова b55b246ec — approve.**",
                     "Линза QA — ACCEPT, дельта 9e9b77ce9..1fd7daab0 сверена",
                     "Линза 4 (ревью 1fd7daab0) — ACCEPT"):
            self.assertIsNone(pv(body), body)
        self.assertIsNone(pv("Линза QA: ACCEPT на 9e9b77ce9abcxyz"), "SHA — целый токен")

    def test_retraction_and_negative_verdict_win(self):
        """Отзыв и changes в одной строке с ACCEPT не дают approve (HR #471: «мой ACCEPT выше отменяю»)."""
        v = pv("**Поправка к линзе корректности (роль 4) — CHANGES на 76183ab0d, мой ACCEPT выше отменяю**")
        self.assertEqual((v["lens"], v["verdict"], v["sha"]), ("backend", "changes", "76183ab0d"))
        v = pv("Линза «корректность и отказы» (роль 4): ACCEPT на 76183ab0d отменяю — CHANGES на 76183ab0d")
        self.assertEqual((v["verdict"], v["sha"]), ("changes", "76183ab0d"))
        v = pv("Поправка к линзе корректности (роль 4) — мой ACCEPT на 76183ab0d отменяю")
        self.assertEqual((v["verdict"], v["sha"]), ("withdrawn", "76183ab0d"))
        v = pv("Линза корректности (роль 4): CHANGES на 1111111 закрыты — ACCEPT на 76183ab0d")
        self.assertEqual((v["verdict"], v["sha"]), ("approve", "76183ab0d"))
        head = "76183ab0d" + "0" * 31
        vs = [pv(f"Линза «{l}» (роль {n}) — ACCEPT на 76183ab0d") for l, n in (("qa", 1), ("продукт", 2), ("к", 4))]
        self.assertTrue(quorum.quorum(vs, head, ["SUCCESS"])[0])
        vs.append(pv("Поправка к линзе корректности (роль 4) — мой ACCEPT на 76183ab0d отменяю"))
        self.assertFalse(quorum.quorum(vs, head, ["SUCCESS"])[0], "отозванный ACCEPT не считается")
        for sep in (" — ", ": ", "; ", " ("):
            v = pv(f"Линза корректности (роль 4): ACCEPT на 76183ab0d{sep}отменяю")
            self.assertEqual((v["verdict"], v["sha"]), ("withdrawn", "76183ab0d"), sep)

    def test_quoted_line_is_skipped(self):
        """Ответ с цитатой: вердикт — первая строка вне «>»."""
        body = "> **Линза «продукт и простота» — ACCEPT на 76183ab0d**\n\n**Линза «корректность» — CHANGES на 76183ab0d**"
        self.assertEqual(pv(body)["verdict"], "changes")
        self.assertIsNone(pv("> Линза QA: ACCEPT на 76183ab0d\n\nСогласен"))

    def test_one_lens_under_two_labels_is_one_key(self):
        """Подпись линзы меняется (HR #477, #471): номер роли и lens_roles дают один ключ."""
        head = "76183ab0d" + "0" * 31
        vs = [pv(x) for x in ("Линза корректности (роль 4): ACCEPT на 76183ab0d",
                              "**Линза «корректность и отказы» (роль 4) — ACCEPT на 76183ab0d**",
                              "## Продуктовая линза (роль 2) — ACCEPT на 76183ab0d",
                              "**Линза «продукт и простота» — ACCEPT на 76183ab0d**")]
        ok, approved, _, _ = quorum.quorum(vs, head, ["SUCCESS"])
        self.assertEqual((ok, approved), (False, ["backend", "plan"]))

    def test_glm_lenses_keep_changes_separate_but_count_as_one_approval(self):
        """SE-227: поздний accept одной GLM-линзы не скрывает changes другой."""
        head = "76183ab0d" + "0" * 31
        comments = [
            "Линза GLM корректность и отказы (цепочка review_chain, run `tAIBE:pr-1`): accept на 76183ab0d",
            "Линза GLM ресурсы (цепочка review_chain, run `tAIBE:pr-1`): changes на 76183ab0d",
            "Линза GLM продукт и простота (цепочка review_chain, run `tAIBE:pr-1`): accept на 76183ab0d",
            "Линза GLM безопасность и контракт (цепочка review_chain, run `tAIBE:pr-1`): accept на 76183ab0d",
        ]
        verdicts = [pv(comment) for comment in comments]

        self.assertEqual(
            [verdict["lens"] for verdict in verdicts],
            ["glm:корректность и отказы", "glm:ресурсы", "glm:продукт и простота",
             "glm:безопасность и контракт"],
        )
        self.assertEqual(
            quorum.quorum(verdicts, head, ["SUCCESS"])[1:3],
            (["release"], ["glm:ресурсы"]),
        )

        accepts_only = [pv(comment.replace("changes", "accept")) for comment in comments]
        self.assertEqual(
            quorum.quorum(accepts_only, head, ["SUCCESS"])[:2],
            (False, ["release"]),
        )
        self.assertEqual(
            quorum.quorum(accepts_only, head, ["SUCCESS"], author="release")[:2],
            (False, []),
        )
        self.assertTrue(quorum.author_approved({"glm:ресурсы": "approve"}, "release"))

        first_run = pv("Линза GLM ресурсы (цепочка review_chain, run `tAIBE:pr-1`): changes на 76183ab0d")
        second_run = pv("Линза GLM ресурсы (цепочка review_chain, run `tAIBE:pr-2`): accept на 76183ab0d")
        self.assertEqual(first_run["lens"], second_run["lens"])
        self.assertEqual(
            quorum.quorum([first_run, second_run], head, ["SUCCESS"])[1:3],
            (["release"], []),
        )
        self.assertEqual(
            pv("Линза GLM resources (fast path): accept на 76183ab0d")["lens"],
            "glm:resources (fast path)",
        )

        glm5 = pv("Линза GLM-5 корректность и отказы: accept на 76183ab0d")
        self.assertEqual(glm5["lens"], "glm:корректность и отказы")

    def test_odd_unicode_does_not_raise(self):
        self.assertEqual(pv("Линза QA: changeſ на 76183ab0d")["verdict"], "changes")
        self.assertIsNone(pv("Линза QA: approve на " + " *_`" * 20000 + "76183ab0d"), "строка режется до 500 знаков")

    def test_quorum_needs_three_lenses_on_head_and_no_changes(self):
        head = "46b9f87e1aaaabbbbcccc"
        vs = [pv(f"{l}: approve на 46b9f87e1") for l in ("QA", "Бэкенд", "Контроль")]
        self.assertTrue(quorum.quorum(vs, head, ["SUCCESS"])[0])
        self.assertFalse(quorum.quorum(vs[:2], head, ["SUCCESS"])[0])
        old = [pv(f"{l}: approve на 1111111") for l in ("QA", "Бэкенд", "Контроль")]
        self.assertFalse(quorum.quorum(old, head, ["SUCCESS"])[0], "вердикт на старую голову не считается")
        ch = vs + [pv("Линза «корректность и отказы»: changes на 46b9f87e1 — секрет в логе")]
        ok, _, changes, _ = quorum.quorum(ch, head, ["SUCCESS"])
        self.assertFalse(ok)
        self.assertEqual(changes, ["корректность и отказы"])
        self.assertFalse(quorum.quorum(vs, head, ["IN_PROGRESS"])[0], "CI ещё идёт")
        self.assertEqual(quorum.quorum(vs, head, [])[::3], (False, "pending"), "проверок ещё нет — не ok (SE-126)")
        self.assertEqual(quorum.ci_state([]), "pending")
        self.assertEqual(quorum.ci_state(["SUCCESS", "STARTUP_FAILURE"]), "failure", "workflow не стартовал — провал")
        self.assertEqual(quorum.ci_state(["SUCCESS", "REQUESTED"]), "pending", "прогон запрошен — CI ещё идёт")
        self.assertEqual(quorum.quorum(vs, head, ["NONE"])[::3], (True, "none"), "CI у PR нет — маркер gh_source")
        self.assertEqual(quorum.quorum(vs, head, ["SUCCESS", "FAILURE"])[::3], (False, "failure"), "SE-86")
        self.assertEqual(quorum.quorum(vs, head, ["SUCCESS", "CANCELLED"])[::3], (False, "failure"))
        self.assertTrue(quorum.quorum(vs, head, ["SUCCESS", "SKIPPED", "NEUTRAL"])[0], "пропущенные проверки — ok")

    def test_ci_state_allow_list(self):
        """SE-86, линза Контроля: ok — только из списка разрешённых; перечисления GitHub на 14.11. Пустой список —
        pending, маркер NONE — none (SE-126)."""
        cs = quorum.ci_state
        self.assertEqual((cs([]), cs(["NONE"]), cs(["SUCCESS"])), ("pending", "none", "ok"))
        for bad in ("STARTUP_FAILURE", "STALE", "FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"):
            self.assertEqual(cs(["SUCCESS", bad]), "failure", bad)
        for wait in ("REQUESTED", "COMPLETED", None, "", "QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "EXPECTED",
                     "NEW_GITHUB_VALUE"):
            self.assertEqual(cs(["SUCCESS", wait]), "pending", repr(wait))
        self.assertEqual(cs(["IN_PROGRESS", "FAILURE"]), "failure", "провал окончателен, даже если другие идут")

    def test_author_roles_add_second_sessions(self):
        roles = CFG["team"]["roles"]
        self.assertEqual(quorum.author_roles("backend", roles), ["backend", "backend-2", "backend-3"])
        self.assertEqual(quorum.author_roles("frontend", roles), ["frontend", "frontend-2"])
        self.assertEqual(quorum.author_roles("coord", roles), ["coord"])
        self.assertEqual(quorum.author_roles("backend", ["backend"]), ["backend"])

    def test_second_session_is_the_same_lens(self):
        """Линза backend #324: approve от backend и backend-2 — одна линза. Кворум трёх линз — от трёх ролей."""
        head = "abd008c5c" + "0" * 31
        vs = [pv(f"{l}: approve на abd008c5c") for l in ("Бэкенд (роль 4)", "Бэкенд (роль 7)", "Линза плана (роль 2)")]
        self.assertEqual([v["lens"] for v in vs], ["backend", "backend-2", "plan"])
        ok, approved, _, _ = quorum.quorum(vs, head, ["SUCCESS"])
        self.assertEqual((ok, approved), (False, ["backend", "plan"]))
        ok, approved, _, ci = quorum.quorum(vs, head, ["IN_PROGRESS"])
        self.assertLess(len(approved), 3, "await_ci (sources.py) считает те же approved")
        ok, approved, _, _ = quorum.quorum(vs + [pv("Данные (роль 6): approve на abd008c5c")], head, ["SUCCESS"])
        self.assertEqual((ok, approved), (True, ["backend", "boards", "plan"]))
        ch = vs + [pv("Данные (роль 6): approve на abd008c5c"), pv("Бэкенд (роль 7): changes на abd008c5c")]
        ok, approved, changes, _ = quorum.quorum(ch, head, ["SUCCESS"])
        self.assertEqual((ok, approved, changes), (False, ["backend", "boards", "plan"], ["backend-2"]),
                         "changes второй сессии блокирует и адресован ей")

    def test_later_verdict_of_a_lens_overrides(self):
        head = "abcdef1234"
        vs = [pv(x) for x in (
            "QA: changes на abcdef1", "QA: approve на abcdef1", "Бэкенд: approve на abcdef1",
            "Контроль: approve на abcdef1")]
        self.assertTrue(quorum.quorum(vs, head, ["SUCCESS"])[0])

    def test_author_role_by_files(self):
        pr = CFG["github"]["path_roles"]
        self.assertEqual(quorum.author_role(["apps/frontend/src/a.tsx", "apps/frontend/b.ts", "docs/x.md"], pr),
                         "frontend")
        self.assertEqual(quorum.author_role(["README.md"], pr), "coord")
        self.assertEqual(quorum.role_of_lens("линза devops", CFG["github"]["lens_roles"]), "release")
        self.assertEqual(quorum.role_of_lens("backend", LR, TEAM), "backend", "ключ-роль — сама роль")

    def test_body_author_line(self):
        """SE-121: «роль N — автор» в теле PR — роль автора; другие слова и цитата — нет."""
        roles = CFG["team"]["roles"]
        for body, want in (("Линзы: роль 6 — автор. Нужны 3 линзы ролей не автора.", "boards"),
                           ("Lenses: role 4 - author", "backend"), ("**Роль 7 – автор**", "backend-2"),
                           ("роль 4 — автора не считаем", None), ("> роль 4 — автор\nтекст", None),
                           ("роль 9 — автор", "backend-3"), ("роль 10 — автор", None), ("роль 0 — автор", None),
                           ("Нужны 3 линзы ролей не автора", None), ("", None),
                           (None, None), ("строка\nроль 2 — автор\nроль 5 — автор", "plan"),
                           ("Формат:\n```\nроль 4 — автор\n```\n", None),
                           ("~~~\nроль 4 — автор\n~~~", None)):
            self.assertEqual(quorum.body_author(body, roles), want, body)
        paths = CFG["github"]["path_roles"]
        backend_files = ["apps/backend/src/a.ts", "apps/backend/src/b.ts"]
        self.assertEqual(quorum.pr_author("роль 2 — автор", backend_files, paths, roles), "plan", "строка важнее путей")
        self.assertEqual(quorum.pr_author("", backend_files, paths, roles), "backend")

    def test_author_approve_is_not_counted(self):
        """SE-121: approve базовой роли автора не идёт в кворум — и от второй сессии; changes автора блокирует."""
        head = "c0ffee123" + "0" * 31
        vs = [pv(f"{l}: approve на c0ffee123") for l in ("Бэкенд (роль 4)", "Линза плана (роль 2)", "Данные (роль 6)")]
        self.assertTrue(quorum.quorum(vs, head, ["SUCCESS"])[0], "без автора — как раньше")
        ok, approved, _, _ = quorum.quorum(vs, head, ["SUCCESS"], author="backend")
        self.assertEqual((ok, approved), (False, ["boards", "plan"]))
        self.assertEqual(quorum.quorum(vs, head, ["SUCCESS"], author="backend-2")[:2], (False, ["boards", "plan"]),
                         "автор — вторая сессия: approve основной сессии той же роли тоже выпадает")
        last = quorum.last_on_head(vs + [pv("Бэкенд (роль 7): approve на c0ffee123")], head)
        self.assertEqual(quorum.tally(last, "backend"), (["boards", "plan"], []))
        self.assertTrue(quorum.author_approved(last, "backend"))
        self.assertFalse(quorum.author_approved(last, "frontend"))
        self.assertFalse(quorum.author_approved(last, None))
        withdrawn = quorum.last_on_head(vs + [pv("Бэкенд (роль 4): approve на c0ffee123 отзываю")], head)
        self.assertFalse(quorum.author_approved(withdrawn, "backend"), "отозванный approve автора не называется")
        ch = vs + [pv("Линза «продукт» (роль 1): approve на c0ffee123"), pv("Бэкенд (роль 4): changes на c0ffee123")]
        ok, approved, changes, _ = quorum.quorum(ch, head, ["SUCCESS"], author="backend")
        self.assertEqual((ok, approved, changes), (False, ["boards", "coord", "plan"], ["backend"]))


class BudgetTest(unittest.TestCase):
    def test_parse_reset(self):
        seen = datetime(2026, 10, 24, 9, 16, tzinfo=MSK)
        self.assertEqual(budget.parse_reset("Oct 29 at 7pm (Europe/Minsk)", seen),
                         datetime(2026, 10, 29, 19, 0, tzinfo=MSK))
        seen = datetime(2026, 10, 28, 10, 52, tzinfo=MSK)
        self.assertEqual(budget.parse_reset("2:40pm (Europe/Minsk)", seen), datetime(2026, 10, 28, 14, 40, tzinfo=MSK))
        late = datetime(2026, 10, 27, 23, 50, tzinfo=MSK)
        self.assertEqual(budget.parse_reset("12am (Europe/Minsk)", late), datetime(2026, 10, 28, 0, 0, tzinfo=MSK))

    def test_week_start_and_circadian(self):
        now = datetime(2026, 10, 28, 16, 0, tzinfo=MSK)  # среда
        self.assertEqual(budget.week_start(now, 3, 19, 0), datetime(2026, 10, 22, 19, 0, tzinfo=MSK))
        thu = datetime(2026, 10, 29, 19, 30, tzinfo=MSK)
        self.assertEqual(budget.week_start(thu, 3, 19, 0), datetime(2026, 10, 29, 19, 0, tzinfo=MSK))
        reset = datetime(2026, 12, 8, 4, 0, tzinfo=MSK)
        thu = datetime(2026, 12, 3, 19, 22, tzinfo=MSK)
        self.assertEqual(budget.week_start(thu, 3, 19, 0, reset), datetime(2026, 12, 1, 4, 0, tzinfo=MSK),
                         "SE-224: неделя по наблюдённому сбросу, а не по календарю Thu 19:00")
        self.assertEqual(budget.week_start(datetime(2026, 12, 8, 5, 0, tzinfo=MSK), 3, 19, 0, reset),
                         datetime(2026, 12, 8, 4, 0, tzinfo=MSK))
        c = CFG["circadian"]
        f = lambda h, m: budget.circadian(now.replace(hour=h, minute=m), c["day_from"], c["evening_from"],  # noqa: E731
                                          c["night_from"])
        self.assertEqual((f(8, 29), f(8, 30), f(20, 0), f(22, 0), f(3, 0)),
                         ("night", "day", "evening", "night", "night"))

    def test_resume_waits_for_day_when_reset_is_at_night(self):
        self.assertEqual(budget.resume_at(datetime(2026, 10, 28, 5, 0, tzinfo=MSK), CFG),
                         datetime(2026, 10, 28, 8, 30, tzinfo=MSK))
        self.assertEqual(budget.resume_at(datetime(2026, 10, 28, 14, 40, tzinfo=MSK), CFG),
                         datetime(2026, 10, 28, 14, 40, tzinfo=MSK))

    def test_mode(self):
        now = datetime(2026, 10, 28, 15, 0, tzinfo=MSK)
        m = budget.decide_mode(now, 0.7, now + timedelta(hours=1), CFG)
        self.assertEqual((m["phase"], m["pause"], m["batch"]), ("day", True, True))
        m = budget.decide_mode(now, 0.2, now - timedelta(minutes=1), CFG)
        self.assertEqual((m["pause"], m["batch"]), (False, False))

    def test_median(self):
        self.assertEqual(budget.median([3, 1, 2]), 2)
        self.assertEqual(budget.median([1, 2, 3, 4]), 2.5)

    def test_meter_counts_one_response_once(self):
        with tempfile.TemporaryDirectory() as d:
            proj = os.path.join(d, "p")
            os.makedirs(proj)
            ts = datetime.now(timezone.utc).isoformat()
            u = {"input_tokens": 1_000_000, "output_tokens": 0}
            line = {"type": "assistant", "timestamp": ts, "requestId": "r1",
                    "message": {"model": "claude-opus-5-5", "usage": u, "content": []}}
            with open(os.path.join(proj, "s.jsonl"), "w") as f:
                f.write(json.dumps(line) + "\n" + json.dumps(line) + "\n")
            st = {}
            m = budget.Meter(st)
            m.update(d, datetime.now(timezone.utc))
            self.assertAlmostEqual(m.total(datetime.now(timezone.utc) - timedelta(hours=1)), 4.0)
            m.update(d, datetime.now(timezone.utc))
            self.assertAlmostEqual(m.total(datetime.now(timezone.utc) - timedelta(hours=1)), 4.0, msg="без дублей")
            err = {"type": "assistant", "timestamp": ts, "isApiErrorMessage": True, "message": {
                "model": "<synthetic>", "usage": {"input_tokens": 0, "output_tokens": 0},
                "content": [{"type": "text", "text": "You've hit your session limit · resets 7:50pm (Europe/Minsk)"}]}}
            with open(os.path.join(proj, "s.jsonl"), "a") as f:
                f.write(json.dumps(err) + "\n")
            lims = m.update(d, datetime.now(timezone.utc))
            self.assertEqual(len(lims), 1, "отказ найден счётчиком, без хвостового окна")
            self.assertIn("7:50pm", lims[0][1])
            self.assertEqual(m.update(d, datetime.now(timezone.utc)), [], "повторно не отдаётся")


INSTANCES = os.path.join(HERE, "..", "..", "instances", "_shared.json")


class JournalTest(unittest.TestCase):
    def test_idempotent_and_partial_line(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "j.jsonl")
            j = Journal(p)
            self.assertTrue(j.emit("k1", "x", NERVOUS, ["coord"], "a"))
            self.assertFalse(j.emit("k1", "x", NERVOUS, ["coord"], "a"))
            self.assertFalse(Journal(p).emit("k1", "x", NERVOUS, ["coord"], "a"), "ключ переживает рестарт")
            with open(p, "a") as f:
                f.write('{"seq": 9, "key": "half')
            recs, off = read_from(p, 0)
            self.assertEqual([r["key"] for r in recs], ["k1"])
            self.assertLess(off, os.path.getsize(p))

    def test_route_source(self):
        rules = CFG["queue"]["source_roles"]
        self.assertEqual(sources.route_source("hr-helper-v2-e1 («Контроль»), проба", rules), "release")
        self.assertEqual(sources.route_source("supertick-eval (Claude, сессия)", rules), "boards")
        self.assertEqual(sources.route_source("t-boards: TB-119", rules), "boards")
        self.assertEqual(sources.route_source("hr-helper-v2-85 (QA)", rules), "coord")
        self.assertEqual(sources.route_source("plan-13-10", rules), "plan")

    @unittest.skipUnless(os.path.exists(INSTANCES), "нет instances/ — выгрузка только eval")
    def test_route_source_second_sessions(self):
        """#324 B1: пункт второй сессии — её ключ, не базовой роли; правила стоят до базовых в обоих продуктах."""
        shared, prods = products.load()
        for slug in ("taibe", "hr-helper"):
            rules = products.config_for(slug, shared, prods)["queue"]["source_roles"]
            for src, role in (("backend-2 r.ab12", "backend-2"), ("Бэкенд-2 (роль 7) r.ab12", "backend-2"),
                              ("Фронтенд-2 r.cd34", "frontend-2"), ("frontend (роль 8)", "frontend-2"),
                              ("Бэкенд r.f93t", "backend"), ("Фронтенд (роль 3)", "frontend")):
                self.assertEqual(sources.route_source(src, rules), role, (slug, src))

    @unittest.skipUnless(os.path.exists(INSTANCES), "нет instances/ — выгрузка только eval")
    def test_route_source_qa_and_second_session_spellings(self):
        """SE-122: «QA» — отдельным словом, буквы qa в метке линии (r.qa3f, .9qa1) не уводят ответ координатору.
        Вторая сессия — и без дефиса (backend2, «Бэкенд–2»), а backend-20 и «роль 70» — не она."""
        shared, prods = products.load()
        for slug in ("taibe", "hr-helper"):
            rules = products.config_for(slug, shared, prods)["queue"]["source_roles"]
            for src, role in (("backend r.qa3f", "backend"), ("backend-2 r.qa3f", "backend-2"),
                              ("backend-2 r.ab12.9qa1", "backend-2"), ("frontend r.aqa1", "frontend"),
                              ("QA", "coord"), ("hr-helper-v2-85 (QA)", "coord"), ("qa-сессия", "coord"),
                              ("backend2 r.ab12", "backend-2"), ("backend 2", "backend-2"), ("Бэкенд–2", "backend-2"),
                              ("Фронтенд 2 r.cd34", "frontend-2"), ("backend-20", "backend"),
                              ("Бэкенд (роль 70)", "backend")):
                self.assertEqual(sources.route_source(src, rules), role, (slug, src))


    def test_route_source_by_line_id(self):
        """SE-144: source = id линии Контроля (r.<id>) — роль по реестру линий, а не только по имени в тексте."""
        rules = CFG["queue"]["source_roles"]
        lines = {"r.6brn": "release", "r.6brn.6x": "release", "r.ddgg": "release"}
        roles = CFG["team"]["roles"]
        self.assertEqual(sources.route_source("r.6brn", rules, lines=lines, roles=roles), "release")
        self.assertEqual(sources.route_source("r.6brn.6x", rules, lines=lines, roles=roles), "release")
        self.assertEqual(sources.route_source("r.ddgg", rules, lines=lines, roles=roles), "release")
        self.assertEqual(sources.route_source("r.6brn.zz9", rules, lines=lines, roles=roles), "release")
        self.assertEqual(sources.route_source("r.unknown", rules, lines=lines, roles=roles), "coord")
        self.assertEqual(sources.route_source("r.6brn", rules, lines={"r.6brn": "ghost"}, roles=roles), "coord")


if __name__ == "__main__":
    unittest.main()
