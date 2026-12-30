"""Strict verdicts of the merge train (SE-253): backend's bypass cases from the review of #1316."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import lenses  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(HERE))
RULES = lenses.merge_rules({"repo": "agolubenk/tAIBE"}, ROOT)
HEAD, OLD = "a1" * 20, "b2" * 20
FIVE = "Отказы (роль 5): approve на " + HEAD
SIX = "Линза инструмент (роль 6): approve на " + HEAD


def gap(*bodies, body="", **extra):
    said = [dict({"author": {"login": "agolubenk"}, "body": b}, **extra) for b in bodies]
    return lenses.quorum_gap({"body": body, "comments": said}, HEAD, RULES)


class ApproveTest(unittest.TestCase):
    def test_exact_lines_approve(self):
        for line in (FIVE, "**%s**" % FIVE, "**Отказы (роль 5):** approve на `%s`." % HEAD, "### " + FIVE,
                     "Отказы (роль 5) — approve на " + HEAD, "Роль 5: approve на " + HEAD.upper(),
                     "«Отказы» (роль 5): approve на " + HEAD, "Выпуск, безопасность (роль 5): approve на " + HEAD,
                     "Линза «корректность и отказы» (роль 5): approve на " + HEAD,FIVE + "\n\nchanges в тексте ниже не мешает"):
            with self.subTest(line):
                self.assertIsNone(gap(line, SIX))

    def test_anything_after_the_sha_is_not_an_approve(self):
        for tail in (" не ставлю, жду CI", " только после зелёного CI", "?", " — после CI", ", роль 6: approve на " + HEAD,
                     " отзываю", " (кроме п. 2)"):
            with self.subTest(tail):
                self.assertIn("release", gap(FIVE + tail, SIX))

    def test_unclear_heads_are_not_an_approve(self):
        for line in ("Отказы (роль 5): approve на " + HEAD[:12], "Отказы (роль 5): approve",
                     "Отказы (роль 5): не approve на " + HEAD, "Отказы (роль 5), без CI: approve на " + HEAD,
                     "Роль 5, роль 4: approve на " + HEAD, "Роль 9: approve на " + HEAD,
                     "> " + FIVE, "```\n%s\n```" % FIVE, "`%s`" % FIVE, "<!-- %s -->" % FIVE,
                     "<blockquote>%s</blockquote>" % FIVE, "Сводка, роль 5: approve на " + HEAD,
                     "Автор (роль 5): approve на " + HEAD, "Координатор: роль 5: approve на " + HEAD,
                     "Если CI зелёный, роль 5: approve на " + HEAD, "Роль 5 и 6: approve на " + HEAD,
                     "Если CI зелёный (роль 5): approve на " + HEAD, "После CI (роль 5): approve на " + HEAD,
                     "Роль 4 и отказы (роль 5): approve на " + HEAD, "Отказы (роль 5) ждут: approve на " + HEAD):
            with self.subTest(line):
                self.assertIsNotNone(gap(line, SIX))

    def test_one_participant_is_one_lens(self):
        named = ["Линза «альфа»: approve на " + HEAD, "Линза «бета»: approve на " + HEAD]
        self.assertIn("0 из 2", gap(*named))
        self.assertIn("1 из 2", gap(FIVE, FIVE.replace("Отказы", "Безопасность")))
        self.assertIn("1 из 2", gap("Данные (роль 4): approve на " + HEAD, "Бэкенд (роль 7): approve на " + HEAD))

    def test_old_hidden_and_author_approves_do_not_count(self):
        self.assertIn("1 из 2", gap(FIVE.replace(HEAD, OLD), SIX))
        self.assertIn("0 из 2", gap(FIVE, SIX, isMinimized=True))
        self.assertIn("1 из 2", gap(FIVE, SIX, body="роль 6 — автор"))
        self.assertIn("0 из 2", gap(FIVE, SIX, body="роль 6 — автор, роль 5 — соавтор"))


class StopTest(unittest.TestCase):
    def test_changes_stop_with_and_without_a_sha(self):
        for line in ("Бэкенд (роль 4): changes на " + HEAD, "Бэкенд (роль 4): changes, см. ниже",
                     "Бэкенд (роль 4): changes\n\nна " + HEAD, "**Бэкенд (роль 4)**\n\n**changes** на " + HEAD,
                     "Бэкенд (роль 4): CHANGES_REQUESTED на " + HEAD, "Бэкенд (роль 4): request_changes",
                     "## Бэкенд (роль 4)\n\nВердикт: changes на " + HEAD, "Бэкенд (роль 4)\n\n- changes: п. 1",
                     "Бэкенд: changes на " + HEAD,"Бэкенд (роль 4): changes на " + OLD,
                     "> цитата\n\nБэкенд (роль 4): changes", "<b>Бэкенд (роль 4): changes</b>",
                     "Бэкенд (роль 4): approve на %s отзываю" % HEAD, "Бэкенд (роль 4): отзываю approve"):
            with self.subTest(line):
                self.assertIn("backend", gap(FIVE, SIX, line))

    def test_only_the_same_role_lifts_a_stop(self):
        stop = "Бэкенд (роль 4): changes, см. ниже"
        self.assertIn("backend", gap(stop, FIVE, SIX))
        self.assertIn("backend", gap(stop, "Бэкенд (роль 4): approve на " + OLD, FIVE, SIX))
        self.assertIsNone(gap(stop, "Бэкенд (роль 4): approve на " + HEAD, FIVE, SIX))
        self.assertIn("release", gap(FIVE, SIX, "Отказы (роль 5): approve на %s отзываю" % HEAD))

    def test_talk_about_changes_is_not_a_stop(self):
        for line in ("Ответ автора (роль 6): changes роли 4 закрыты", "Сводка: роль 4 — changes",
                     "Бэкенд (роль 4): смотрю, вердикт позже", "Влито в board-agents", ""):
            with self.subTest(line):
                self.assertIsNone(gap(FIVE, SIX, line))


if __name__ == "__main__":
    unittest.main()
