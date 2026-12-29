# -*- coding: utf-8 -*-
"""Подключение читателя сторожей (TB-45 S45-4b): блок github.guard, ключ через secret_cmd, клиент досок, сон без
ключа и регистрация источника в проходе Нерва."""
import json
import os
import sys
import tempfile
import unittest
from datetime import timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается

import guard_source  # noqa: E402
import guard_wire  # noqa: E402
import nerve  # noqa: E402
import sources  # noqa: E402
from journal import NERVOUS  # noqa: E402
from test_guard_source import BRANCH, REPO, T0, Ctx, FakeGh, _run  # noqa: E402

KEY = "tb_guard_0123456789abcdef"
URL = "https://boards.example"
WS = "ws_1"


def _cfg(root, guard=None, **github):
    cfg = {"repo_root": root, "queue": {"secret_cmd": "infra/secret.sh"}, "boards": {"url": URL},
           "github": {"repo": REPO, **github}}
    if guard is not None:
        cfg["github"]["guard"] = guard
    return cfg


def _guard(**over):
    return {"workspace": WS, "branch": BRANCH, "key": "T_BOARDS_GUARD_KEY_TEST", **over}


class WireCtx(Ctx):
    def __init__(self, cfg, state_dir):
        super().__init__()
        self.cfg, self.state_dir = cfg, state_dir


class Fake:
    """Подмена sources.run: bash — секрет, curl — доски, gh — FakeGh; каждый вызов с stdin — в calls."""

    def __init__(self, key=KEY + "\n", key_rc=0, boards=(0, '{"matched":1}\n200'), gh=None):
        self.key, self.key_rc, self.boards, self.gh = key, key_rc, boards, gh
        self.calls, self.bodies = [], []

    def __call__(self, cmd, stdin=None, timeout=30):
        self.calls.append((list(cmd), stdin))
        if cmd[0] == "bash":
            return self.key_rc, self.key if self.key_rc == 0 else "", ""
        if cmd[0] == "curl":
            path = cmd[cmd.index("--data-binary") + 1][1:]
            with open(path, encoding="utf-8") as f:
                self.bodies.append((json.load(f), oct(os.stat(path).st_mode & 0o777)))
            if isinstance(self.boards, Exception):
                raise self.boards
            return self.boards[0], self.boards[1], ""
        if cmd[0] == "gh" and self.gh:
            return self.gh(cmd, stdin, timeout)
        raise AssertionError(f"неожиданный вызов: {cmd}")

    def of(self, tool):
        return [c for c in self.calls if c[0][0] == tool]


class Base(unittest.TestCase):
    def setUp(self):
        self._run = sources.run
        self.addCleanup(setattr, sources, "run", self._run)
        guard_wire._KEYS.clear()
        self.addCleanup(guard_wire._KEYS.clear)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.ctx = WireCtx(_cfg("/repo", _guard()), self.dir)

    def use(self, fake):
        sources.run = fake
        return fake


class SettingsTest(unittest.TestCase):
    def test_no_block_is_dormant(self):
        self.assertIsNone(guard_wire.settings(_cfg("/repo")))
        self.assertIsNone(guard_wire.settings({}))
        null = _cfg("/repo")
        null["github"]["guard"] = None                  # "guard": null — тоже «блока нет»
        self.assertIsNone(guard_wire.settings(null))

    def test_full_block(self):
        self.assertEqual(guard_wire.settings(_cfg("/repo", _guard())),
                         {"url": URL, "repo": REPO, "workspace": WS, "branch": BRANCH, "key": "T_BOARDS_GUARD_KEY_TEST"})

    def test_trailing_slash_of_boards_url_is_dropped(self):
        cfg = _cfg("/repo", _guard())
        cfg["boards"]["url"] = URL + "/"
        self.assertEqual(guard_wire.settings(cfg)["url"], URL)

    def test_incomplete_block_is_an_error_not_a_sleep(self):
        bad = [_guard(workspace=""), _guard(branch="a b"), _guard(key=""), _guard(key="tb_guard_value_not_a_name"),
               _guard(workspace="../x"), "T_BOARDS_GUARD_KEY_TEST", {}, ["x"], False, 0, ""]
        for block in bad:
            with self.subTest(block=block), self.assertRaises(ValueError):
                guard_wire.settings(_cfg("/repo", block))
        http = _cfg("/repo", _guard())
        http["boards"]["url"] = "http://boards.example"
        with self.assertRaises(ValueError):
            guard_wire.settings(http)
        no_repo = _cfg("/repo", _guard(), repo="")
        with self.assertRaises(ValueError):
            guard_wire.settings(no_repo)


class ReadKeyTest(Base):
    def test_reads_the_named_secret_with_secret_cmd(self):
        fake = self.use(Fake())
        self.assertEqual(guard_wire.read_key(self.ctx, "T_BOARDS_GUARD_KEY_TEST"), KEY)
        self.assertEqual(fake.calls, [(["bash", "/repo/infra/secret.sh", "T_BOARDS_GUARD_KEY_TEST"], None)])

    def test_cached_for_guard_every(self):
        fake = self.use(Fake())
        guard_wire.read_key(self.ctx, "T_BOARDS_GUARD_KEY_TEST")
        self.ctx.now = T0 + timedelta(seconds=guard_source.GUARD_EVERY - 1)
        guard_wire.read_key(self.ctx, "T_BOARDS_GUARD_KEY_TEST")
        self.assertEqual(len(fake.calls), 1)
        self.ctx.now = T0 + timedelta(seconds=guard_source.GUARD_EVERY)
        guard_wire.read_key(self.ctx, "T_BOARDS_GUARD_KEY_TEST")
        self.assertEqual(len(fake.calls), 2)

    def test_missing_failed_or_multiline_secret_is_no_key(self):
        for fake in (Fake(key_rc=1), Fake(key="short\n"), Fake(key="two words here\n"), Fake(key=KEY + "\n" + KEY)):
            with self.subTest(key=fake.key, rc=fake.key_rc):
                guard_wire._KEYS.clear()
                self.use(fake)
                self.assertEqual(guard_wire.read_key(self.ctx, "T_BOARDS_GUARD_KEY_TEST"), "")

    def test_secret_command_crash_is_no_key(self):
        def boom(cmd, stdin=None, timeout=30):
            raise OSError("bash missing")
        self.use(boom)
        self.assertEqual(guard_wire.read_key(self.ctx, "T_BOARDS_GUARD_KEY_TEST"), "")

    def test_no_key_is_also_cached(self):
        fake = self.use(Fake(key_rc=1))
        guard_wire.read_key(self.ctx, "T_BOARDS_GUARD_KEY_TEST")
        guard_wire.read_key(self.ctx, "T_BOARDS_GUARD_KEY_TEST")
        self.assertEqual(len(fake.calls), 1)


class PostTest(Base):
    def post(self, fake, body=None):
        self.use(fake)
        s = guard_wire.settings(self.ctx.cfg)
        return guard_wire.make_post(self.ctx, s, KEY)(body or {"repo": REPO, "summary": "ок"})

    def test_key_goes_on_stdin_not_in_argv(self):
        fake = Fake()
        self.assertEqual(self.post(fake), (200, {"matched": 1}))
        (cmd, stdin), = fake.of("curl")
        self.assertEqual(stdin, f"x-api-key: {KEY}\n")
        self.assertFalse(any(KEY in a for a in cmd))
        self.assertEqual(cmd[-1], f"{URL}/api/forest/{WS}/guard-runs")
        self.assertEqual(cmd[cmd.index("-X") + 1], "POST")
        self.assertIn("@-", cmd)
        # Зависшие доски не держат проход: curl ограничен по времени, и run ждёт его не дольше.
        self.assertEqual(cmd[cmd.index("-m") + 1], str(guard_wire.POST_TIMEOUT))
        self.assertLessEqual(guard_wire.POST_TIMEOUT, 30)

    def test_body_goes_as_a_private_file_and_is_removed(self):
        fake = Fake()
        self.post(fake, {"repo": REPO, "summary": "красный: eval"})
        self.assertEqual(fake.bodies, [({"repo": REPO, "summary": "красный: eval"}, "0o600")])
        self.assertEqual(os.listdir(self.dir), [])

    def test_file_is_removed_when_curl_cannot_start(self):
        with self.assertRaises(OSError):
            self.post(Fake(boards=OSError("no curl")))
        self.assertEqual(os.listdir(self.dir), [])

    def test_answers(self):
        cases = [((0, '{"matched":0}\n200'), (200, {"matched": 0})),
                 ((0, '{"message":"x","code":"repo_not_allowed"}\n403'), (403, {"message": "x", "code": "repo_not_allowed"})),
                 ((0, "\n502"), (502, None)),
                 ((0, "<html>bad gateway</html>\n502"), (502, None)),
                 ((0, "{}\n"), (0, {})),
                 ((28, ""), (0, None)),
                 ((6, '{"matched":1}\n200'), (0, None))]
        for answer, want in cases:
            with self.subTest(answer=answer):
                self.assertEqual(self.post(Fake(boards=answer)), want)


class PollGuardTest(Base):
    def test_no_block_touches_nothing(self):
        fake = self.use(Fake())
        self.ctx.cfg = _cfg("/repo")
        self.assertEqual(guard_wire.poll_guard(self.ctx), 0)
        self.assertEqual((fake.calls, self.ctx.events, self.ctx.state), ([], [], {}))

    def test_no_key_sleeps_and_tells_coord_once_a_day(self):
        fake = self.use(Fake(key_rc=1))
        self.assertEqual(guard_wire.poll_guard(self.ctx), 0)
        self.ctx.now = T0 + timedelta(hours=1)
        guard_wire.poll_guard(self.ctx)
        self.assertEqual(len(self.ctx.events), 1)
        key, kind, cls, to, text = self.ctx.events[0]
        self.assertEqual((key, kind, cls, to), ("guard:nokey:2026-11-15", "guard.idle", NERVOUS, ["coord"]))
        self.assertIn("T_BOARDS_GUARD_KEY_TEST", text)
        self.ctx.now = T0 + timedelta(days=1)
        guard_wire.poll_guard(self.ctx)
        self.assertEqual([e[0] for e in self.ctx.events], ["guard:nokey:2026-11-15", "guard:nokey:2026-11-16"])
        self.assertEqual((fake.of("gh"), fake.of("curl"), self.ctx.state), ([], [], {}))

    def test_with_key_reads_runs_and_sends_them_to_boards(self):
        gh = FakeGh([_run(11, "2026-11-15T00:28:00Z")])
        fake = self.use(Fake(gh=gh))
        self.assertEqual(guard_wire.poll_guard(self.ctx), 1)
        self.assertEqual(len(gh.calls), 1)
        (body, _), = fake.bodies
        self.assertEqual((body["repo"], body["runId"], body["status"]), (REPO, 11, "green"))
        dump = json.dumps([self.ctx.state, self.ctx.events], ensure_ascii=False)
        self.assertNotIn(KEY, dump)
        self.assertEqual(os.listdir(self.dir), [])
        self.assertEqual(self.ctx.state["guard"]["outbox"], [])
        # Следующий проход видит тот же прогон у gh и не шлёт его второй раз.
        self.ctx.now = T0 + timedelta(seconds=guard_source.GUARD_EVERY)
        self.assertEqual(guard_wire.poll_guard(self.ctx), 0)
        self.assertEqual(len(gh.calls), 2)
        self.assertEqual(len(fake.bodies), 1)

    def test_denied_key_keeps_runs_in_the_outbox(self):
        gh = FakeGh([_run(11, "2026-11-15T00:28:00Z")])
        self.use(Fake(gh=gh, boards=(0, '{"message":"no","code":"API_KEY_GUARD_RUNS_ONLY"}\n403')))
        self.assertEqual(guard_wire.poll_guard(self.ctx), 0)
        self.assertEqual([e[1] for e in self.ctx.events], ["guard.denied"])
        self.assertEqual(len(self.ctx.state["guard"]["outbox"]), 1)


class RegistrationTest(unittest.TestCase):
    def test_guard_is_a_source_of_every_product_pass(self):
        self.assertIn(("guard", guard_wire.poll_guard), nerve.PRODUCT_POLLS)
        self.assertIn(("guard", guard_wire.poll_guard), nerve.POLLS)

    def test_old_sources_keep_their_order(self):
        self.assertEqual([n for n, _ in nerve.POLLS],
                         ["github", "release", "queue", "system", "budget", "role_watch", "asleep", "mem",
                          "guard", "review", "boards"])
        self.assertEqual([n for n, _ in nerve.PRODUCT_POLLS],
                         ["github", "release", "queue", "guard", "review", "boards"])


if __name__ == "__main__":
    unittest.main()
