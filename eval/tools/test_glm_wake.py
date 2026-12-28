#!/usr/bin/env python3
"""glm_wake.py: ошибка API — последний блок экрана; лимит Z.AI [1308]/[1310] — после времени сброса (UTC+8);
сбой без времени — после WAKE_GAP; [1210] — без клавиш; одна побудка на снимок ошибки; только GLM-сессии.
tmux, экран и клавиши подменены.
Run: python3 -I eval/tools/test_glm_wake.py
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import glm_wake as GW  # noqa: E402

RULE = "─" * 40
LIMIT = ("⎿  API Error: 429 · [1308][Usage limit reached for 5 hour. Your limit will reset at 2026-12-14 00:48:00]"
         "[2026121322434084d67120c24e4251]")


def screen(*body):
    return "\n".join(["⏺ Работаю над TB-171", *body, RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on"])


class Parse(unittest.TestCase):
    def test_error_is_last_block(self):
        self.assertIn("[1308]", GW.error_block(screen(LIMIT)))
        self.assertIsNone(GW.error_block(screen("⏺ Готово: PR #640")))
        old = screen(LIMIT, *[f"⏺ шаг {i}" for i in range(20)])  # ошибка давно, роль работала дальше
        self.assertIsNone(GW.error_block(old))
        quoted = screen("⏺ В логе было «API Error: 529» — уже разобрался, PR #641 готов")  # цитата, не вывод claude
        self.assertIsNone(GW.error_block(quoted))

    def test_error_wrapped_over_lines_is_still_the_last_block(self):
        self.assertIn("reset at", GW.error_block(screen(LIMIT[:60], "     " + LIMIT[60:], "✻ Worked for 3s")))

    def test_wrapped_reset_time(self):
        wrapped = "API Error: 429 [1308] Your limit will reset at 2026-12-14 00:4 8:00]"  # перенос узкой панели
        self.assertEqual(GW.reset_at(wrapped), datetime(2026, 12, 13, 16, 48, tzinfo=timezone.utc))

    def test_other_api_error_needs_owner(self):
        self.assertEqual(GW.due("API Error: 401 invalid token", 0, 10 ** 10)[0], False)

    def test_reset_time_is_beijing(self):
        when = GW.reset_at(LIMIT)
        self.assertEqual(when, datetime(2026, 12, 13, 16, 48, tzinfo=timezone.utc))
        self.assertIsNone(GW.reset_at("API Error: 500"))

    def test_due(self):
        reset = datetime(2026, 12, 13, 16, 48, tzinfo=timezone.utc).timestamp()
        self.assertEqual(GW.due(LIMIT, 0, reset)[0], False)
        self.assertEqual(GW.due(LIMIT, 0, reset + GW.RESET_PAD)[0], True)
        self.assertEqual(GW.due("API Error: 529 overloaded", 100, 100 + GW.WAKE_GAP - 1)[0], False)
        self.assertEqual(GW.due("API Error: 529 overloaded", 100, 100 + GW.WAKE_GAP)[0], True)
        self.assertEqual(GW.due("API Error: 400 [1210][Invalid API parameter]", 0, 10 ** 10),
                         (False, "400 [1210]: history poisoned, owner"))


class Wake(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        (d / "glm" / "sessions").mkdir(parents=True)
        (d / "glm" / "sessions" / "77.json").write_text("{}")
        self.env = mock.patch.dict(os.environ, {"TAIBE_TMUX_CONF_DIR": str(d / "conf"), "GLM_CODE_HOME": str(d / "glm")})
        self.env.start()
        self.shown, self.woken = screen(LIMIT), []
        self.sess = {"pid": 77, "status": "idle", "entrypoint": "cli"}
        self.patches = [
            mock.patch.object(GW.LU, "role_panes", lambda: [("L1", "coord", "%1", "/dev/ttys1", "/r")]),
            mock.patch.object(GW.LU, "sessions_on", lambda sx, tty, procs=None: [self.sess]),
            mock.patch.object(GW.LU, "screen", lambda pane: self.shown),
            mock.patch.object(GW.LU, "wake_idle", self.fake_wake),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.env.stop()
        self.tmp.cleanup()

    def fake_wake(self, pane, sleep, sess):
        self.woken.append(pane)
        return {"action": "idle after limit: , enter", "woke": True}

    def run_at(self, now):
        sx = mock.Mock(procs=lambda: {})
        return GW.wake(sx=sx, sleep=lambda s: None, now=now, log=lambda m: None)

    def test_waits_for_reset_then_wakes_once(self):
        reset = datetime(2026, 12, 13, 16, 48, tzinfo=timezone.utc).timestamp()
        self.assertEqual(self.run_at(reset - 60)[0]["woke"], False)
        self.assertEqual(self.woken, [])
        self.assertEqual(self.run_at(reset + GW.RESET_PAD)[0]["woke"], True)
        self.assertEqual(self.run_at(reset + 900), [])  # тот же снимок — второй побудки нет
        self.assertEqual(self.woken, ["%1"])
        st = json.loads(GW.state_path().read_text())
        self.assertNotIn("Usage", json.dumps(st))  # текст экрана не пишется

    def test_one_wake_per_pass(self):
        panes = [("L1", "coord", "%1", "/dev/ttys1", "/r"), ("L2", "plan", "%2", "/dev/ttys2", "/r")]
        with mock.patch.object(GW.LU, "role_panes", lambda: panes):
            got = self.run_at(10 ** 10)
            self.assertEqual([g["woke"] for g in got], [True, False])
            self.assertEqual(self.run_at(10 ** 10 + 600)[0]["woke"], True)  # следующий проход — следующая роль
        self.assertEqual(self.woken, ["%1", "%2"])

    def test_weekly_limit_notes_owner_once_per_reset(self):
        self.shown = screen(LIMIT.replace("[1308][Usage limit reached for 5 hour.", "[1310][Weekly limit reached."))
        notes, sx = [], mock.Mock(procs=lambda: {})
        reset = datetime(2026, 12, 13, 16, 48, tzinfo=timezone.utc).timestamp()
        for t in (reset - 3 * 24 * 3600, reset - 600):  # дольше KEEP — всё равно один пункт
            GW.wake(sx=sx, sleep=lambda s: None, now=t, log=lambda m: None, note=lambda *a: notes.append(a))
        self.assertEqual(len(notes), 1)
        self.assertIn("13.12 19:48 МСК", notes[0][0])
        GW.wake(sx=sx, sleep=lambda s: None, now=reset + 3 * 24 * 3600, log=lambda m: None,
                note=lambda *a: notes.append(a))  # запись снята, сброс прошёл, экран ещё старый — без пункта
        self.assertEqual(len(notes), 1)
        self.shown = screen(LIMIT)  # 5-часовой лимит — без пункта
        GW.wake(sx=sx, sleep=lambda s: None, now=reset, log=lambda m: None, note=lambda *a: notes.append(a))
        self.assertEqual(len(notes), 1)

    def test_claude_session_untouched(self):
        self.sess = {"pid": 78, "status": "idle", "entrypoint": "cli"}
        self.assertEqual(self.run_at(10 ** 10), [])

    def test_session_with_background_shell_is_woken(self):
        # 19.12: статус «shell» — ждёт ввода, в фоне shell (наблюдатель мёржей Контроля). Раньше роль не будилась.
        self.sess = {"pid": 77, "status": "shell", "entrypoint": "cli"}
        self.assertEqual(self.run_at(10 ** 10)[0]["woke"], True)
        self.assertEqual(self.woken, ["%1"])

    def test_short_answer_after_the_error_no_second_wake(self):
        # 22.12 (линза на #654): ошибка ещё в нижних строках, но роль уже ожила — ни побудки, ни записи о снимке
        self.sess = {"pid": 77, "status": "shell", "entrypoint": "cli"}
        self.assertEqual(self.run_at(10 ** 10)[0]["woke"], True)
        for i, tail in enumerate((["❯ лимит снят: продолжай с work_state", "⏺ Задач нет, жду Нерв."],
                                  ["⏺ Задач нет, жду Нерв."], ["❯ привет"])):
            self.shown = screen(LIMIT, *tail)
            self.assertEqual(self.run_at(10 ** 10 + 600 * (i + 1)), [])
        self.shown = screen(LIMIT, "❯ продолжай", "⏺ Беру.", LIMIT)  # новый отказ после ответа — снова ждёт побудки
        self.assertEqual(self.run_at(10 ** 10 + 3000)[0]["woke"], True)
        self.assertEqual(self.woken, ["%1", "%1"])

    def test_busy_session_untouched(self):
        self.sess = {"pid": 77, "status": "busy"}
        self.assertEqual(self.run_at(10 ** 10), [])


if __name__ == "__main__":
    unittest.main()
