"""SE-219: limit_unstick wakes a role whose input line holds text (coord tAIBE stood 02.12 16:31–00:37 after
«esc; input not empty»). Our own text of an earlier wake gets only Enter; other text goes to the Claude Code stash
(Ctrl+S), TEXT and Enter follow, and Claude Code puts the draft back after the submit.

The tmux fake, the fixtures and the base class are in test_limit_unstick.py.

Run: python3 -I eval/tools/test_limit_unstick_stash.py
"""
import json
import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import limit_unstick as U  # noqa: E402
from test_limit_unstick import DRAFT, EMPTY, MENU, MIXED, PREFILLED, TYPED, Base  # noqa: E402


def marked(screen):
    """«draft stashed» under the input frame — from the 2.1.334 source (the footer, hasStash); its place there is
    assumed until a live capture."""
    return screen.replace("new task? /clear to save 170.5k tokens", "draft stashed")


STASHED, STASHED_TYPED, DRAFT_STASHED = marked(EMPTY), marked(TYPED), marked(DRAFT)
NEW = "2.1.334"


class StashBase(Base):
    """Base with its own keybindings.json path (absent until a test writes it): the user's file never counts."""

    def setUp(self):
        super().setUp()
        self.bindings = Path(self.tmp.name) / "keybindings.json"
        os.environ["CLAUDE_KEYBINDINGS"] = str(self.bindings)  # restored by the env patch of Base


class MenuStashTest(StashBase):
    """The menu path: Esc first, then the input line decides."""

    def test_other_text_goes_to_the_stash_and_comes_back(self):
        self.session(self.PID, "waiting", "dialog open", version=NEW)
        self.spec({self.PANE: [MENU, DRAFT, STASHED, STASHED_TYPED, DRAFT]})
        done = self.run_unstick()
        self.assertEqual([(d["action"], d["woke"]) for d in done],
                         [("esc; input not empty, stash, text, enter; draft restored", True)])
        self.assertEqual(self.keys(), [["Escape"], [U.STASH_KEY], ["-l", U.TEXT], ["Enter"]])
        self.assertEqual(self.slept, [U.SETTLE, U.SETTLE / 3, U.SETTLE / 3, U.SETTLE])

    def test_the_stash_path_stops_without_its_conditions(self):  # each condition before the next key
        cases = (("2.1.333", [MENU, DRAFT], "no keys: no stash in claude 2.1.333", [], False),
                 (None, [MENU, DRAFT], "no keys: no stash in claude ?", [], False),
                 (NEW, [MENU, DRAFT_STASHED], "no keys: stash taken", [], False),
                 (NEW, [MENU, DRAFT, DRAFT], "stash; not confirmed, no text", [[U.STASH_KEY]], False),
                 (NEW, [MENU, DRAFT, EMPTY], "stash; not confirmed, no text", [[U.STASH_KEY]], False),
                 (NEW, [MENU, DRAFT, None], "stash; not confirmed, no text", [[U.STASH_KEY]], False),
                 (NEW, [MENU, DRAFT, STASHED, marked(MIXED)], "stash, text; typed, no enter; draft in stash",
                  [[U.STASH_KEY], ["-l", U.TEXT]], False),
                 (NEW, [MENU, DRAFT, STASHED, STASHED_TYPED, EMPTY], "stash, text, enter; draft not seen",
                  [[U.STASH_KEY], ["-l", U.TEXT], ["Enter"]], True),
                 ("2.10.1", [MENU, DRAFT, STASHED, STASHED_TYPED, DRAFT], "stash, text, enter; draft restored",
                  [[U.STASH_KEY], ["-l", U.TEXT], ["Enter"]], True))
        for version, screens, tail, sent, woke in cases:
            with self.subTest(tail, version=version):
                self.log.unlink(missing_ok=True)
                self.session(self.PID, "waiting", "dialog open", **({"version": version} if version else {}))
                self.spec({self.PANE: screens})
                done = self.run_unstick()
                self.assertEqual([(d["action"], d["woke"]) for d in done], [("esc; input not empty, " + tail, woke)])
                self.assertEqual(self.keys(), [["Escape"]] + sent)

    def test_a_rebound_ctrl_s_gets_no_keys(self):  # backend N1 on #575: Ctrl+S may do another action there
        rebound = {"bindings": [{"context": "Chat", "bindings": {"ctrl+s": "chat:submit"}}]}
        for content, tail, sent in ((json.dumps(rebound), "no keys: ctrl+s rebound", []),
                                    ('{"x": "Control + S"}', "no keys: ctrl+s rebound", []),
                                    ('{"x": "ctrl-s"}', "no keys: ctrl+s rebound", []),
                                    (None, "no keys: keybindings unreadable", []),
                                    ('{"Chat": {"ctrl+shift+s": "x", "alt+s": "y", "ctrl+sk": "z"}}',
                                     "stash, text, enter; draft restored", [[U.STASH_KEY], ["-l", U.TEXT], ["Enter"]])):
            with self.subTest(tail, content=content):
                self.log.unlink(missing_ok=True)
                if self.bindings.is_dir():
                    self.bindings.rmdir()
                self.bindings.unlink(missing_ok=True)
                if content is None:
                    self.bindings.mkdir()  # a directory: read fails with an OSError other than FileNotFoundError
                else:
                    self.bindings.write_text(content, encoding="utf-8")
                self.session(self.PID, "waiting", "dialog open", version=NEW)
                self.spec({self.PANE: [MENU, DRAFT, STASHED, STASHED_TYPED, DRAFT]})
                done = self.run_unstick()
                self.assertEqual(done[0]["action"], "esc; input not empty, " + tail)
                self.assertEqual(self.keys(), [["Escape"]] + sent)

    def test_a_pane_in_mode_gets_no_ctrl_s(self):  # press checks the mode before Ctrl+S too
        self.session(self.PID, "waiting", "dialog open", version=NEW)
        self.spec({self.PANE: [MENU, DRAFT]}, in_mode={self.PANE: ["0", "1"]})
        self.assertEqual(self.run_unstick()[0]["action"], "esc; input not empty; in-mode, no stash")
        self.assertEqual(self.keys(), [["Escape"]])

    def test_own_text_of_an_earlier_wake_gets_only_enter(self):  # TEXT left without Enter is ours
        twice = TYPED.replace(U.TEXT, U.TEXT + " " + U.TEXT)
        for screens, action, sent in (([MENU, TYPED, TYPED], "esc, enter", [["Escape"], ["Enter"]]),
                                      ([MENU, twice, twice], "esc, enter", [["Escape"], ["Enter"]]),
                                      ([MENU, TYPED, DRAFT], "esc; typed, no enter", [["Escape"]])):
            with self.subTest(action, screens=len(screens)):
                self.log.unlink(missing_ok=True)
                self.session(self.PID, "waiting", "dialog open")
                self.spec({self.PANE: screens}, by_capture=True)
                self.assertEqual(self.run_unstick()[0]["action"], action)
                self.assertEqual(self.keys(), sent)


class IdleStashTest(StashBase):
    """The idle path (SE-187 D): no Esc, the input line decides."""

    def setUp(self):
        super().setUp()
        self.stuck = lambda sess: ""  # stands because of this limit

    def test_other_text_in_an_idle_input_goes_to_the_stash(self):  # the coord case of 02.12
        self.session(self.PID, "idle", sessionId="s1", version=NEW)
        self.spec({self.PANE: [DRAFT, STASHED, STASHED_TYPED, DRAFT]})
        got = self.run_unstick(stuck=self.stuck)
        self.assertEqual([(d["kind"], d["action"], d["woke"]) for d in got],
                         [("idle", U.IDLE + "input not empty, stash, text, enter; draft restored", True)])
        self.assertEqual(self.keys(), [[U.STASH_KEY], ["-l", U.TEXT], ["Enter"]])

    def test_own_text_in_an_idle_input_gets_only_enter(self):
        self.session(self.PID, "idle", sessionId="s1")
        self.spec({self.PANE: [TYPED, TYPED]}, by_capture=True)
        got = self.run_unstick(stuck=self.stuck)
        self.assertEqual([(d["action"], d["woke"]) for d in got], [(U.IDLE + "own text, enter", True)])
        self.assertEqual(self.keys(), [["Enter"]])


class OwnStashTest(unittest.TestCase):
    """What counts as our own text, the stash mark and the version of the session."""

    def test_own_text(self):
        for text, want in (("continue", True), (U.TEXT, True), (U.TEXT + " " + U.TEXT, True),
                           ("continue" + U.TEXT, True), (" " + U.TEXT + "  continue", True), ("", False),
                           (None, False), ("ab" + U.TEXT, False), (U.TEXT + "!", False), ("continue please", False),
                           ("исправь тест", False), (U.TEXT[:-1], False)):
            with self.subTest(text):
                self.assertIs(U.own(text), want)

    def test_the_stash_mark_is_under_the_input_frame_only(self):
        self.assertTrue(U.stashed(STASHED))
        self.assertTrue(U.stashed(DRAFT_STASHED))
        self.assertFalse(U.stashed(EMPTY))
        self.assertFalse(U.stashed(DRAFT))
        self.assertFalse(U.stashed("draft stashed\n" + EMPTY), "a transcript line above the frame is not the mark")
        self.assertFalse(U.stashed(PREFILLED.replace("continue", "draft stashed")), "the input text is not the mark")
        self.assertFalse(U.stashed(""))

    def test_version(self):
        for raw, want in (("2.1.334", (2, 1, 334)), ("2.10.0", (2, 10, 0)), (None, ()), ("", ()), ("2.1", ()),
                          ("2.1.334-beta", ()), ("v2.1.334", ())):
            with self.subTest(raw):
                self.assertEqual(U.version({"version": raw} if raw is not None else {}), want)
        self.assertLess(U.version({"version": "2.1.333"}), U.STASH_FROM)
        self.assertLess(U.version({}), U.STASH_FROM)


if __name__ == "__main__":
    unittest.main()
