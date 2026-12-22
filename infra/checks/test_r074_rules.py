"""TB-169 (S23-3): rules of R-074 — tests of the contract (spec of leaves v0.6: Claude writes the tests, the model
writes the code). Run: python3 -I infra/checks/test_r074_rules.py"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import r074_rules as m  # noqa: E402

API = "boards/apps/api/src/label/controllers/create-label.ts"


class ScopeTest(unittest.TestCase):
    def test_is_test(self):
        for path in ("a/b.test.ts", "a/b.spec.ts", "a/__tests__/b.ts", "infra/owner-queue-bot/test/x.test.mjs",
                     "infra/owner-queue-bot/test/helpers.mjs", "x/tests/y.ts"):
            self.assertTrue(m.is_test(path), path)
        for path in (API, "infra/owner-queue-bot/bot.mjs", "a/latest.ts", "a/contest/b.ts", "test.ts"):
            self.assertFalse(m.is_test(path), path)

    def test_in_scope(self):
        cases = [
            ("drizzle-limit", API, True), ("drizzle-limit", "boards/apps/api/src/x.test.ts", False),
            ("drizzle-limit", "boards/apps/api/src/x.js", False), ("drizzle-limit", "boards/apps/web/src/x.ts", False),
            ("env-config", API, True), ("env-config", "boards/apps/api/src/config/index.ts", False),
            ("env-config", "boards/apps/api/src/configs/x.ts", True),
            ("telegram-parse-mode", "infra/owner-queue-bot/bot.mjs", True),
            ("telegram-parse-mode", "infra/owner-queue-bot/telegram.js", True),
            ("telegram-parse-mode", "infra/owner-queue-bot/x.ts", True),
            ("telegram-parse-mode", "infra/owner-queue-bot/README.md", False),
            ("telegram-parse-mode", "infra/owner-queue-bot/test/bot.test.mjs", False),
            ("telegram-parse-mode", API, False),
        ]
        for rule, path, want in cases:
            self.assertIs(m.in_scope(rule, path), want, (rule, path))

    def test_unknown_rule(self):
        with self.assertRaises(ValueError) as ctx:
            m.in_scope("nope", API)
        self.assertEqual(str(ctx.exception), "unknown rule: nope")
        with self.assertRaises(ValueError) as ctx:
            m.hits("nope", "")
        self.assertEqual(str(ctx.exception), "unknown rule: nope")

    def test_rules_tuple(self):
        self.assertEqual(m.RULES, ("drizzle-limit", "env-config", "telegram-parse-mode"))


class HelpersTest(unittest.TestCase):
    def test_line_of(self):
        text = "a\nbb\nccc"
        self.assertEqual([m.line_of(text, i) for i in (0, 1, 2, 4, 5, 8)], [1, 1, 2, 2, 3, 3])

    def test_call_args(self):
        self.assertEqual(m.call_args("f(a, g(b)) + 1", 2), "a, g(b)")
        self.assertEqual(m.call_args("f()", 2), "")
        self.assertEqual(m.call_args("f(a, (b", 2), "a, (b")


class EnvTest(unittest.TestCase):
    def test_hit_per_line(self):
        text = ("import x from 'y';\n"
                "const a = process.env.A ?? process.env.B;\n"
                "  // process.env.C in a comment\n"
                "  /* process.env.D */\n"
                "   * process.env.E in a block comment\n"
                "const f = env.F;\n"
                "export const g = { h: process.env.H };\n")
        self.assertEqual(m.env_hits(text), [(2, "process.env outside the config module"),
                                            (7, "process.env outside the config module")])

    def test_fixed_code_is_silent(self):
        self.assertEqual(m.env_hits("import { config } from '../config';\nconst a = config.a;\n"), [])

    def test_hits_dispatch(self):
        self.assertEqual(m.hits("env-config", "x = process.env.X\n"), [(1, "process.env outside the config module")])


class TelegramTest(unittest.TestCase):
    def test_send_without_parse_mode(self):
        text = ("async function a() {\n"
                "  return tg.call('sendMessage', { chat_id: c, text: toPlain(t).slice(0, 4096), ...markup(k) });\n"
                "}\n"
                "await tg.call(\"editMessageText\", {\n"
                "  chat_id: c,\n"
                "  text,\n"
                "});\n")
        self.assertEqual(m.telegram_hits(text), [(2, "Telegram sendMessage without parse_mode"),
                                                 (4, "Telegram editMessageText without parse_mode")])

    def test_with_parse_mode_is_silent(self):
        text = ("return this.call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });\n"
                "await tg.call('editMessageText', {\n  chat_id: c,\n  text: f(x),\n  parse_mode: 'HTML',\n});\n")
        self.assertEqual(m.telegram_hits(text), [])

    def test_other_methods_and_spaces(self):
        text = ("tg.call( 'sendPhoto' , { photo });\n"
                "tg.call('getUpdates', { offset });\n"
                "tg.call('sendDocument', { document, caption, parse_mode: 'HTML' });\n"
                "tg.call('editMessageCaption', { caption });\n")
        self.assertEqual(m.telegram_hits(text), [(1, "Telegram sendPhoto without parse_mode"),
                                                 (4, "Telegram editMessageCaption without parse_mode")])

    def test_parse_mode_of_a_later_call_does_not_count(self):
        text = "tg.call('sendMessage', { text });\nother({ parse_mode: 'HTML' });\n"
        self.assertEqual(m.telegram_hits(text), [(1, "Telegram sendMessage without parse_mode")])

    def test_hits_dispatch(self):
        self.assertEqual(m.hits("telegram-parse-mode", "tg.call('sendMessage', {});"),
                         [(1, "Telegram sendMessage without parse_mode")])


class DrizzleTest(unittest.TestCase):
    def test_select_without_limit(self):
        text = ("const [task] = await db\n"
                "  .select({ id: taskTable.id })\n"
                "  .from(taskTable)\n"
                "  .where(eq(taskTable.id, id));\n")
        self.assertEqual(m.drizzle_hits(text), [(2, "Drizzle select without .limit()")])

    def test_select_with_limit_is_silent(self):
        text = ("const rows = await db\n  .select({ id: labelTable.id })\n  .from(labelTable)\n"
                "  .where(p)\n  .orderBy(asc(labelTable.createdAt))\n  .limit(BATCH + 1);\n")
        self.assertEqual(m.drizzle_hits(text), [])

    def test_count_and_no_from_are_silent(self):
        text = ("const [{ n }] = await db.select({ n: count() }).from(taskTable).where(w);\n"
                "const q = sql`select 1`;\n"
                "const s = db.select({ id: t.id });\n")
        self.assertEqual(m.drizzle_hits(text), [])

    def test_statement_ends_at_semicolon(self):
        text = "const a = await db.select().from(t);\nconst b = await db.select().from(u).limit(5);\n"
        self.assertEqual(m.drizzle_hits(text), [(1, "Drizzle select without .limit()")])

    def test_no_semicolon_reads_to_the_end(self):
        self.assertEqual(m.drizzle_hits("x = db.selectDistinct({ a: t.a }).from(t)\n"),
                         [(1, "Drizzle select without .limit()")])

    def test_find_many(self):
        text = ("const a = await db.query.activityTable.findMany({\n"
                "  where: eq(activityTable.taskId, id),\n"
                "  orderBy: desc(activityTable.createdAt),\n"
                "});\n"
                "const b = await db.query.columnTable.findMany({ where: w, limit: 100 });\n"
                "const c = await tx.query.labelTable.findMany();\n")
        self.assertEqual(m.drizzle_hits(text), [(1, "Drizzle findMany without limit"),
                                                (6, "Drizzle findMany without limit")])

    def test_sorted_by_line_both_kinds(self):
        text = ("const c = await tx.query.l.findMany();\n"
                "const a = await db.select().from(t);\n")
        self.assertEqual(m.drizzle_hits(text), [(1, "Drizzle findMany without limit"),
                                                (2, "Drizzle select without .limit()")])

    def test_hits_dispatch(self):
        self.assertEqual(m.hits("drizzle-limit", "db.select().from(t);"), [(1, "Drizzle select without .limit()")])


if __name__ == "__main__":
    unittest.main()
