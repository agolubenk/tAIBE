# -*- coding: utf-8 -*-
"""IDEA-38: смена колонок доски — событие Нерва всем ролям.

Run: python3 -I -m unittest discover -s eval/nerve -p 'test_board_columns.py'
"""
import json
import os
import sys
import unittest
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import board_columns  # noqa: E402
import guard_wire  # noqa: E402
import sources  # noqa: E402
from journal import ALL, NERVOUS  # noqa: E402

URL = "https://d4dev.admin.hrhelper.space"
KEY = "tb_key_0123456789"


def _payload(columns, slug="IDEA", project_id="p1"):
    return {"projects": [{"id": project_id, "slug": slug, "name": slug, "columns": columns}]}


class Ctx:
    def __init__(self, boards=None):
        self.cfg = {"repo_root": "/repo", "queue": {"secret_cmd": "infra/secret.sh"},
                    "boards": boards if boards is not None else {"url": URL, "workspace": "ws1"}}
        self.state = {}
        self.events = []
        self.now = datetime(2026, 12, 28, 12, 0, tzinfo=timezone.utc)

    def emit(self, key, kind, cls, to, text, src="", **extra):
        self.events.append({"key": key, "kind": kind, "class": cls, "to": to, "text": text, "src": src})
        return True


class Fake:
    def __init__(self, payload, key=KEY):
        self.payload, self.key, self.calls = payload, key, []

    def __call__(self, cmd, stdin=None, timeout=30):
        self.calls.append((list(cmd), stdin))
        if cmd[0] == "bash":
            return (0, self.key + "\n", "") if self.key else (1, "", "")
        if cmd[0] == "curl":
            if isinstance(self.payload, Exception):
                raise self.payload
            return 0, json.dumps(self.payload) + "\n200", ""
        raise AssertionError(f"неожиданный вызов: {cmd}")


class BoardColumnsTest(unittest.TestCase):
    def setUp(self):
        self._run = sources.run
        self.addCleanup(setattr, sources, "run", self._run)
        self._env = {k: os.environ.get(k) for k in ("T_BOARDS_URL", "T_BOARDS_ALLOWED_HOSTS")}
        for k in self._env:
            os.environ.pop(k, None)
        self.addCleanup(self._restore_env)
        guard_wire._KEYS.clear()
        self.addCleanup(guard_wire._KEYS.clear)

    def _restore_env(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def _poll(self, ctx, payload, key=KEY):
        fake = Fake(payload, key)
        sources.run = fake
        board_columns.poll_board_columns(ctx)
        return fake

    def test_first_read_seeds_and_later_change_wakes_all_roles(self):
        ctx = Ctx()
        columns = [{"slug": "to-do", "name": "To Do", "isFinal": False},
                   {"slug": "closed", "name": "Закрыто", "isFinal": True}]
        self._poll(ctx, _payload(columns))
        self.assertEqual(ctx.events, [])
        self.assertIn("p1", ctx.state["boards_columns"])

        # The column stopped closing cards: every role must hear it.
        columns[1]["isFinal"] = False
        fake = self._poll(ctx, _payload(columns))
        self.assertEqual(len(ctx.events), 1)
        ev = ctx.events[0]
        self.assertEqual((ev["kind"], ev["class"], ev["to"], ev["src"]),
                         ("board.columns", NERVOUS, [ALL], "boards"))
        self.assertIn("IDEA", ev["text"])
        self.assertIn("«Закрыто» (closed) больше не финальная", ev["text"])
        self.assertTrue(any(c[0][0] == "curl" and c[1] and f"x-api-key: {KEY}" in c[1] for c in fake.calls))

        # The same snapshot on the next pass does not repeat the event.
        self._poll(ctx, _payload(columns))
        self.assertEqual(len(ctx.events), 1)

        # Back to closing: a new event, even though the snapshot repeats the seed.
        columns[1]["isFinal"] = True
        self._poll(ctx, _payload(columns))
        self.assertEqual(len(ctx.events), 2)
        self.assertIn("стала финальной", ctx.events[1]["text"])

    def test_added_renamed_and_removed_columns_are_named(self):
        ctx = Ctx()
        self._poll(ctx, _payload([{"slug": "to-do", "name": "To Do", "isFinal": False}]))
        self._poll(ctx, _payload([
            {"slug": "to-do", "name": "Бэклог", "isFinal": False},
            {"slug": "done", "name": "Готово", "isFinal": True},
        ]))
        self.assertEqual(len(ctx.events), 1)
        text = ctx.events[0]["text"]
        self.assertIn("«Бэклог» (to-do) переименована (было «To Do»)", text)
        self.assertIn("новая колонка «Готово» (done) — финальная", text)

        self._poll(ctx, _payload([{"slug": "to-do", "name": "Бэклог", "isFinal": False}]))
        self.assertEqual(len(ctx.events), 2)
        self.assertIn("колонка «Готово» (done) удалена", ctx.events[1]["text"])

    def test_no_boards_block_does_nothing(self):
        ctx = Ctx(boards={})
        fake = self._poll(ctx, _payload([]))
        self.assertEqual(fake.calls, [])
        self.assertEqual(ctx.events, [])

    def test_missing_key_is_a_source_error(self):
        ctx = Ctx()
        with self.assertRaisesRegex(RuntimeError, "нет ключа"):
            self._poll(ctx, _payload([]), key="")

    def test_untrusted_host_is_refused_before_the_key(self):
        ctx = Ctx(boards={"url": "https://evil.example", "workspace": "ws1"})
        with self.assertRaisesRegex(ValueError, "не доверенный"):
            board_columns.settings(ctx.cfg)


if __name__ == "__main__":
    unittest.main()
