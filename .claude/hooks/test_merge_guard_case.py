#!/usr/bin/env python3
"""OPS-146: `case` в shell-парсере merge-guard — шаблоны не команды, тело — команды.

Пять требований из фаннела OPS-143: глубина подоболочек против case; битый ввод не даёт fail-open; возврат в режим
шаблонов только по `;;`/`;&`/`;;&`; extglob `@(a|tmux)` не начинает тело досрочно; `esac` закрывает case в позиции
команды, а не словом-аргументом.
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import C4, run  # noqa: E402


def deny(cmd):
    return run("Bash", {"command": cmd}, who=C4) is not None


class CaseGrammar(unittest.TestCase):
    def test_case_body_is_command(self):
        self.assertTrue(deny("case x in a) gh pr merge 1;; esac"))
        self.assertTrue(deny("case x in a) echo;; b) gh pr merge 1;; esac"))

    def test_pattern_is_not_command(self):
        # шаблон — не команда: @(a|tmux)) и `tmux)` — не вызов tmux (новое окно мимо spawn_session — отказ)
        self.assertFalse(deny("case x in @(a|tmux)) echo hi;; esac"))
        self.assertFalse(deny("case x in tmux) echo hi;; esac"))
        self.assertTrue(deny("case x in @(a|b)) gh pr merge 1;; esac"))

    def test_body_continues_after_single_semicolon_and_ampersand(self):
        # режим шаблонов возвращают только точные `;;`, `;&`, `;;&`; `;`, `&`, `&&`, `||`, `|` держат тело
        self.assertTrue(deny("case x in a) echo hi; gh pr merge 1;; esac"))
        self.assertTrue(deny("case x in a) echo hi & gh pr merge 1;; esac"))
        self.assertTrue(deny("case x in a) true && gh pr merge 1;; esac"))
        self.assertTrue(deny("case x in a) true || gh pr merge 1;; esac"))

    def test_subshell_depth_and_nested_case(self):
        self.assertTrue(deny("(( gh pr merge 1 ))"))
        self.assertTrue(deny("( case x in a) gh pr merge 1;; esac )"))
        self.assertTrue(deny("case x in a) case y in b) gh pr merge 1;; esac;; esac"))

    def test_broken_input_does_not_fail_open(self):
        # обрывочный ввод не роняет хук (= проход) и не прячет защищённую команду
        for cmd in ("case x in; gh pr merge 1", ") ; gh pr merge 1", "case x in"):
            run("Bash", {"command": cmd}, who=C4)
        self.assertTrue(deny("case x in; gh pr merge 1"))
        self.assertTrue(deny(") ; gh pr merge 1"))
        self.assertFalse(deny("case x in"))

    def test_esac_only_at_command_position(self):
        # слово esac в теле — аргумент, case не закрывает; команда после `esac` проверяется
        self.assertFalse(deny("case x in a) echo esac;; esac"))
        self.assertTrue(deny("echo esac; gh pr merge 1"))


if __name__ == "__main__":
    unittest.main()
