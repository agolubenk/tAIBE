#!/usr/bin/env python3
"""team_plan.py (OPS-82, владелец 17.11): доли из ответа владельца (не меньше 2 на продукт, сумма 12; заметка «7-5»
важнее варианта), раскладка вперемешку по рангу роли, потолок 12 → 10 с запасом на возврат и уведомлением только
когда он мешает, повтор неподнявшейся роли с растущей паузой, без запусков при лимите Нерва, молчащем хабе и паузе
владельца, кэш долей проверяется как ответ. Очередь, spawn_session.sh, сессии и память подменены.

Run: python3 -I eval/tools/test_team_plan.py
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import team_plan as TP  # noqa: E402

# Как в instances/: у HR 9 ролей (backend-3, #477), у tAIBE 8.
ROLES = {"hr-helper": list(TP.ORDER), "taibe": [r for r in TP.ORDER if r != "backend-3"]}
TEAM = {**TP.DEFAULTS, "split": {"hr-helper": 6, "taibe": 6}}


class SplitTest(unittest.TestCase):
    def test_parse(self):
        slugs = ["hr-helper", "taibe"]
        self.assertEqual(TP.parse_split("8-4", slugs, 12, 2), {"hr-helper": 8, "taibe": 4})
        self.assertEqual(TP.parse_split([7, 5], slugs, 12, 2), {"hr-helper": 7, "taibe": 5})
        for bad in ("11-1", "6-5", "x-y", "6-6-0", None, [-5, 17], {"a": 1}):
            self.assertIsNone(TP.parse_split(bad, slugs, 12, 2), bad)

    def test_allocate_caps_by_roles_and_gives_rest_away(self):
        roles = {"a": ["coord", "release"], "b": list(TP.ORDER)}
        # b: своя доля 6 и остаток a (4), но не больше своих ролей — их 9 (backend-3, #477)
        self.assertEqual(TP.allocate({"a": 6, "b": 6}, roles), {"a": 2, "b": 9})

    def test_plan_interleaves_by_rank(self):
        steps = TP.plan({"hr-helper": 3, "taibe": 2}, ROLES)
        self.assertEqual(steps, [("hr-helper", "coord"), ("taibe", "coord"), ("hr-helper", "release"),
                                 ("taibe", "release"), ("hr-helper", "backend")])

    def test_ceiling_hysteresis(self):
        self.assertEqual(TP.ceiling(15, 12, 20, TEAM), 10)
        self.assertEqual(TP.ceiling(22, 10, 20, TEAM), 10)   # ещё мало запаса — не поднимаем
        self.assertEqual(TP.ceiling(22, 12, 20, TEAM), 12)   # уже 12 — держим
        self.assertEqual(TP.ceiling(30, 10, 20, TEAM), 12)
        self.assertEqual(TP.ceiling(None, 12, 20, TEAM), 10)  # памяти не знаем — осторожно


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(os.environ, {"TAIBE_TMUX_CONF_DIR": self.tmp.name})
        self.env.start()
        self.spawned, self.notes, self.log, self.published = [], [], [], []
        self.free, self.live, self.panes, self.choice, self.note = 60, set(), {}, None, ""
        self.limit, self.hub, self.failing, self.queue_down = None, True, set(), False
        self.publish_fails, self.spawn_override, self.item_hidden = False, False, False
        self.cloud = 0

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def run_up(self, limit=None):
        def oq(path, root=None, method="GET", data=None):
            if self.queue_down:
                raise TP.subprocess.TimeoutExpired("secret", 20)
            if path.startswith("checks/"):
                return {"data": {"choice": self.choice, "note": self.note}} if self.choice or self.note else None
            if path.startswith("items/") and method == "GET":
                return None if self.item_hidden else {"data": {"kind": "decision"}}
            if path == "/team":
                if self.publish_fails:
                    raise OSError("HTTP 503")
                self.published.append(data)
                return {}
            if path == "/team/cloud" and method == "GET":
                return {"limit": self.cloud} if self.cloud is not None else None
            self.notes.append((path, data))
            return {}

        def spawn(s, r, log):
            self.spawned.append((s, r))
            if (s, r) in self.failing:
                return False
            self.live.add((s, r))
            return True

        sysm = mock.Mock(mem_free=lambda: self.free)
        with mock.patch.object(TP, "config", lambda: (TEAM, 20, 10, 14, ROLES, {"hr-helper": "/h", "taibe": "/t"})), \
                mock.patch.object(TP.Q, "oq_request", oq), \
                mock.patch.object(TP, "spawn", TP.spawn if self.spawn_override else spawn), \
                mock.patch.object(TP, "live_set", lambda roots, log=None: (set(self.live), set())), \
                mock.patch.object(TP.TS, "role_panes", lambda root: self.panes.get(root, {})), \
                mock.patch.object(TP, "nerve_limit", lambda slugs: self.limit), \
                mock.patch.object(TP, "hub_up", lambda: self.hub), \
                mock.patch.object(TP.TS, "Sys", lambda: sysm), \
                mock.patch.object(TP.TS, "live_sessions", lambda sx: len(self.live)), \
                mock.patch.object(TP.time, "sleep", lambda s: None), \
                mock.patch.object(TP.subprocess, "run", lambda *a, **k: mock.Mock(returncode=0)):
            return TP.up(limit, self.log.append)

    def state(self):
        return json.loads((Path(self.tmp.name) / "team-state.json").read_text())


class UpTest(Base):
    def test_full_team_6_6(self):
        self.run_up()
        self.assertEqual(len(self.spawned), 12)
        self.assertEqual(sum(s == "taibe" for s, _ in self.spawned), 6)
        self.assertEqual(self.notes, [])

    def test_keeper_limit_per_run(self):
        self.run_up(limit=4)
        self.assertEqual(len(self.spawned), 4)

    def test_glm_code_caps_team_at_four_and_wakes(self):
        (Path(self.tmp.name) / "harness").write_text("glm-code\n")  # владелец 16.12: GLM Lite — до 4 ролей
        woke = []
        with mock.patch.object(TP, "glm_wake", woke.append):
            self.run_up()
        self.assertEqual(self.spawned, [("hr-helper", "coord"), ("taibe", "coord"), ("hr-helper", "release"),
                                        ("taibe", "release")])
        self.assertTrue(any("GLM Code — до 4" in m for m in self.log))
        self.assertEqual(self.notes, [])  # предел GLM — не «мало памяти»: записки владельцу нет
        self.assertEqual(TP.load_state().get("cap"), 12)  # сохранённый потолок — памяти, не GLM: смена на Claude — сразу 12
        self.assertEqual(len(woke), 1)  # проход побудки GLM — после открытия ролей

    def test_glm_code_focus_gives_all_four_seats_to_one_product(self):
        # владелец 19.12: 4 места GLM — только HR, по рангу ролей (вперемешку исполнителей не было бы)
        (Path(self.tmp.name) / "harness").write_text("glm-code\n")
        (Path(self.tmp.name) / "glm-focus").write_text("hr-helper\n")
        self.live = {("taibe", "coord")}  # живая роль вне фокуса доделывает сессию, но место занимает
        with mock.patch.object(TP, "glm_wake", lambda log: None):
            self.run_up()
        self.assertEqual(self.spawned, [("hr-helper", "coord"), ("hr-helper", "release"), ("hr-helper", "backend")])

    def test_focus_off_for_claude_and_unknown_slug(self):
        (Path(self.tmp.name) / "glm-focus").write_text("hr-helper\n")
        self.run_up()  # claude: потолка нет — фокус не действует
        self.assertEqual(len(self.spawned), 12)
        self.spawned, self.live = [], set()
        (Path(self.tmp.name) / "harness").write_text("glm-code\n")
        (Path(self.tmp.name) / "glm-focus").write_text("nope\n")  # слаг не из команды — как без фокуса
        with mock.patch.object(TP, "glm_wake", lambda log: None):
            self.run_up()
        self.assertEqual(self.spawned, [("hr-helper", "coord"), ("taibe", "coord"), ("hr-helper", "release"),
                                        ("taibe", "release")])

    def test_broken_focus_file_is_no_focus(self):
        (Path(self.tmp.name) / "harness").write_text("glm-code\n")
        (Path(self.tmp.name) / "glm-focus").write_bytes(b"\xff\xfehr-helper")  # не UTF-8: сторож не падает
        with mock.patch.object(TP, "glm_wake", lambda log: None):
            self.run_up()
        self.assertEqual(self.spawned, [("hr-helper", "coord"), ("taibe", "coord"), ("hr-helper", "release"),
                                        ("taibe", "release")])

    def test_focus_command(self):
        f, out = Path(self.tmp.name) / "glm-focus", io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.assertEqual(TP.main(["team_plan.py", "focus", "nope"]), 2)
            self.assertFalse(f.exists())
            self.assertEqual(TP.main(["team_plan.py", "focus", "hr-helper, taibe"]), 0)
            self.assertEqual(f.read_text(), "hr-helper\ntaibe\n")
            self.assertEqual(TP.main(["team_plan.py", "focus", "off"]), 0)
        self.assertFalse(f.exists())

    def test_glm_wake_skipped_for_claude_and_on_pause(self):
        with mock.patch("glm_wake.wake") as gw:
            TP.glm_wake(self.log.append)  # исполнитель claude
            (Path(self.tmp.name) / "harness").write_text("glm-code\n")
            TP.pause_path().write_text("x")
            TP.glm_wake(self.log.append)
        gw.assert_not_called()

    def test_owner_split_from_queue_and_note(self):
        self.choice = "8-4"
        self.run_up()
        self.assertEqual(sum(s == "hr-helper" for s, _ in self.spawned), 8)
        self.live, self.spawned, self.note = set(), [], "давай 7-5 на эту неделю"
        self.run_up()
        self.assertEqual(sum(s == "hr-helper" for s, _ in self.spawned), 7)
        self.live, self.spawned, self.note = set(), [], "сделать не позже 2026-02-10"
        self.run_up()
        self.assertEqual(sum(s == "hr-helper" for s, _ in self.spawned), 8, "дата в заметке — не доли")

    def test_queue_down_uses_validated_cache(self):
        self.choice = "4-8"
        self.run_up()
        self.live, self.spawned, self.queue_down = set(), [], True
        self.run_up()
        self.assertEqual(sum(s == "taibe" for s, _ in self.spawned), 8)
        (Path(self.tmp.name) / "team-split.json").write_text(json.dumps([-5, 17]))  # подделка — не принять
        self.live, self.spawned = set(), []
        self.run_up()
        self.assertEqual(sum(s == "taibe" for s, _ in self.spawned), 6)  # конфиг 6+6

    def test_live_roles_not_reopened(self):
        self.live = {("hr-helper", "coord"), ("taibe", "coord")}
        self.run_up()
        self.assertNotIn(("hr-helper", "coord"), self.spawned)
        self.assertEqual(len(self.live), 12)

    def test_pane_without_claude_does_not_open_a_second_pane(self):  # SE-228
        self.panes = {"/h": {"frontend": ("r.f1", "%7")}}
        self.run_up()
        self.assertNotIn(("hr-helper", "frontend"), self.spawned)
        self.assertEqual(len(self.spawned), 11)

    def test_low_memory_floor_notice_once_then_back(self):
        self.free = 15
        self.run_up()
        self.assertEqual(len(self.spawned), 10)
        self.assertEqual(len(self.notes), 1)
        self.assertIn("10 ролей вместо 12", self.notes[0][1]["data"]["title"])
        self.assertIn("taibe/boards", self.notes[0][1]["data"]["body"])
        self.run_up()  # всё ещё мало памяти — повторного уведомления нет
        self.assertEqual(len(self.notes), 1)
        self.free, self.spawned = 24, []
        self.run_up()  # 24% < 28% — запаса мало, не поднимаем
        self.assertEqual(self.spawned, [])
        self.free = 40
        self.run_up()
        self.assertEqual(len(self.spawned), 2)
        self.assertIn("снова 12", self.notes[-1][1]["data"]["title"])

    def test_low_memory_but_all_open_is_silent(self):
        self.run_up()
        self.free = 15
        self.run_up()
        self.assertEqual(self.notes, [])

    def test_failed_role_backs_off_and_notices_on_third(self):
        self.failing = {("taibe", "boards")}
        self.run_up()
        self.assertEqual(self.state()["roles"]["taibe/boards"]["fails"], 1)
        self.spawned = []
        self.run_up()
        self.assertNotIn(("taibe", "boards"), self.spawned)  # пауза ещё идёт
        for n in (2, 3):
            st = self.state()
            st["roles"]["taibe/boards"]["next"] = 0
            (Path(self.tmp.name) / "team-state.json").write_text(json.dumps(st))
            self.run_up()
            self.assertEqual(self.state()["roles"]["taibe/boards"]["fails"], n)
        self.assertEqual(sum("не поднимается" in d["data"]["title"] for _, d in self.notes), 1)

    def test_blockers_open_nothing(self):
        for setup, word in ((lambda: setattr(self, "limit", {"resume": "2099-01-01T19:00"}), "лимите"),
                            (lambda: setattr(self, "hub", False), "хаб MCP"),
                            (lambda: (Path(self.tmp.name) / "team-pause").write_text("x"), "пауза")):
            self.limit, self.hub = None, True
            (Path(self.tmp.name) / "team-pause").unlink(missing_ok=True)
            setup()
            self.spawned = []
            self.run_up()
            self.assertEqual(self.spawned, [], word)
            self.assertIn(word, self.log[-1])

    def test_critical_memory_opens_nothing(self):
        self.free = 5
        self.run_up()
        self.assertEqual(self.spawned, [])


class QueuePauseTest(Base):
    def test_pause_from_queue_keeps_split_and_resumes_with_a_split(self):
        self.choice = "8-4"
        self.run_up(limit=2)
        self.choice, self.spawned = "pause", []
        self.run_up()
        self.assertEqual(self.spawned, [])
        self.assertIn("пауза владельца в очереди", self.log[-1])
        doc = self.published[-1]
        self.assertEqual(doc["split"], [["hr-helper", 8], ["taibe", 4]])  # доли — последний ответ
        self.assertEqual((doc["live"], doc["want"]), (2, 12))
        self.assertIn("пауза", doc["hold"])
        self.queue_down = True  # очередь молчит — пауза держится по последнему ответу
        self.run_up()
        self.assertEqual(self.spawned, [])
        self.queue_down, self.choice = False, "6-6"
        self.run_up()
        self.assertEqual(len(self.live), 12)
        self.assertEqual(self.published[-1]["hold"], "")

    def test_cloud_limit_read_from_console_and_published(self):
        self.cloud = 5
        self.run_up()
        self.assertEqual(self.published[-1]["cloud"], 5)  # лимит облачных ролей (GET /team/cloud)
        self.cloud = 9  # выше потолка 8 — не принимаем
        self.run_up()
        self.assertIsNone(self.published[-1]["cloud"])
        self.cloud = None  # старый сервер без /team/cloud — проход не падает
        self.run_up()
        self.assertIsNone(self.published[-1]["cloud"])
        self.assertEqual(len(self.live), 12)

    def test_state_published_each_run_without_checks_write(self):
        self.free = 37
        self.run_up()
        doc = self.published[-1]
        self.assertEqual({k: doc[k] for k in ("item", "total", "live", "want", "cap", "mem", "src", "pause", "hold")},
                         {"item": "d-team-split", "total": 12, "live": 12, "want": 12, "cap": 12, "mem": 37,
                          "src": "конфиг", "pause": "", "hold": ""})
        self.assertNotIn("at", doc)  # время отметки ставит консоль
        self.assertEqual(self.notes, [])  # ни пунктов, ни записи в checks

    def test_lower_share_keeps_total_with_surplus_roles(self):
        self.choice = "2-10"  # у tAIBE 8 ролей: на деле 4-8
        self.run_up()
        self.assertEqual(self.published[-1]["alloc"], [["hr-helper", 4], ["taibe", 8]])
        self.assertEqual(self.published[-1]["max"], [["hr-helper", 9], ["taibe", 8]])
        self.choice, self.spawned = "6-6", []
        self.run_up()
        self.assertEqual(self.spawned, [])  # 12 работают: роли сверх доли не закрыты, новых не открыть
        doc = self.published[-1]
        self.assertEqual((doc["live"], doc["want"], doc["extra"]), (10, 12, 2))
        self.live -= {("taibe", "backend-2"), ("taibe", "frontend-2")}  # роли сверх доли закрылись сами
        self.run_up()
        self.assertEqual(sorted(self.spawned), [("hr-helper", "boards"), ("hr-helper", "plan")])
        self.assertEqual(self.published[-1]["extra"], 0)

    def test_owner_texts_without_commands(self):
        self.limit = {"resume": "2099-01-01T15:00:00+03:00"}
        self.run_up()
        self.assertRegex(self.published[-1]["hold"], r"^лимит Claude исчерпан до 01\.01 \d\d:\d\d$")  # не сегодня — с датой
        self.assertIn("Нерв стоит на лимите", self.log[-1])
        self.limit, self.hub = None, False
        self.run_up()
        self.assertNotIn(":3050", self.published[-1]["hold"])
        (Path(self.tmp.name) / "team-pause").write_text("x")
        self.run_up()
        self.assertEqual(self.published[-1]["pause"], "mac")
        self.assertNotIn("team_plan", self.published[-1]["hold"])

    def test_keeper_crash_publishes_failure_not_old_state(self):
        self.run_up()
        with mock.patch.object(TP, "allocate", side_effect=KeyError("x")):
            with self.assertRaises(KeyError):
                self.run_up()
        doc = self.published[-1]
        self.assertIsNone(doc["live"])
        self.assertIn("сбой на Mac", doc["hold"])

    def test_pause_mid_pass_stops_before_the_next_role(self):
        """Проход при входе открывает 12 ролей до получаса: пауза владельца действует со следующей роли."""
        real = TP.spawn

        def spawn(s, r, log):
            if len(self.spawned) == 2:
                self.choice = "pause"  # владелец нажал «Пауза», пока Mac открывает третью роль
            self.spawned.append((s, r))
            self.live.add((s, r))
            return True
        with mock.patch.object(TP, "spawn", spawn):
            self.spawn_override = True
            self.run_up()
        self.assertIs(TP.spawn, real)
        self.assertEqual(len(self.spawned), 3)
        self.assertTrue(any("остальные роли не открываю" in m for m in self.log))
        self.assertEqual(self.published[-1]["pause"], "queue")
        self.assertGreaterEqual(len(self.published), 4)  # до прохода и после каждой роли

    def test_answer_404_keeps_pause(self):
        self.choice = "pause"
        self.run_up()
        self.choice, self.item_hidden = None, True  # пункт перенесли в продукт, которого токен не видит: 404
        self.spawned = []
        self.run_up()
        self.assertEqual(self.spawned, [])
        self.assertIn("токену не виден (404)", " ".join(self.log))

    def test_hidden_item_is_reported_not_a_missing_answer(self):
        self.run_up()
        self.assertTrue(self.published[-1]["seen"])  # ответа ещё нет, пункт виден
        self.item_hidden = True
        self.run_up()
        self.assertFalse(self.published[-1]["seen"])
        self.assertIn("токену не виден", " ".join(self.log))

    def test_any_crash_marks_failure(self):
        (Path(self.tmp.name) / "team-state.json").write_text(json.dumps({"roles": {"taibe/plan": "испорчено"}}))
        self.live = set()
        with self.assertRaises(AttributeError):
            self.run_up()
        self.assertIn("сбой на Mac", self.published[-1]["hold"])

    def test_resume_on_mac_tells_about_queue_pause(self):
        (Path(self.tmp.name) / "team-pause-queue").write_text("x")
        with mock.patch("sys.stdout") as out:
            TP.main(["team_plan.py", "resume"])
        self.assertIn("в очереди стоит пауза", "".join(c.args[0] for c in out.write.call_args_list))

    def test_idle_run_sends_one_mark(self):
        self.run_up()
        self.published = []
        self.run_up()  # всё открыто: отметка до прохода и в конце одинаковые
        self.assertEqual(len(self.published), 1)

    def test_publish_failure_does_not_break_the_run(self):
        self.publish_fails = True
        self.assertEqual(self.run_up(), 0)
        self.assertEqual(len(self.spawned), 12)
        self.assertIn("состояние для /queue не записано (OSError)", self.log[-1])
        self.assertEqual(self.state()["live"], 12)  # своё состояние на Mac записано


class KeepTest(Base):
    """d-team-surplus-1711: роль сверх доли владельца наследника не открывает."""

    def keep(self, slug, role):
        def oq(path, root=None, method="GET", data=None):
            raise AssertionError("keep ходит в сеть")  # передача смены на исходе контекста не ждёт очередь
        if self.choice and self.choice != "pause":
            (Path(self.tmp.name) / "team-split.json").write_text(json.dumps([int(x) for x in self.choice.split("-")]))
        with mock.patch.object(TP, "config", lambda: (TEAM, 20, 10, 14, ROLES, {"hr-helper": "/h", "taibe": "/t"})), \
                mock.patch.object(TP.Q, "oq_request", oq):
            return TP.keep(slug, role)

    def test_surplus_after_share_change(self):
        self.choice = "8-4"  # кэш сторожа: последний принятый ответ
        self.assertEqual(self.keep("taibe", "plan"), (False, "hr-helper 8 · taibe 4"))
        self.assertTrue(self.keep("taibe", "frontend")[0])
        self.assertTrue(self.keep("hr-helper", "boards")[0])

    def test_unknown_role_and_errors_keep_the_successor(self):
        self.assertEqual(self.keep("taibe", "owner"), (True, ""))  # не роль команды
        with mock.patch.object(TP, "config", side_effect=OSError("instances")):
            self.assertEqual(TP.keep("taibe", "plan"), (True, ""))

    def test_glm_code_successor_only_within_cap(self):
        (Path(self.tmp.name) / "harness").write_text("glm-code\n")
        self.assertTrue(self.keep("taibe", "release")[0])     # 4-я в порядке плана
        self.assertFalse(self.keep("taibe", "backend")[0])    # 6-я: сверх потолка GLM — наследника нет

    def test_glm_code_focus_successors(self):
        (Path(self.tmp.name) / "harness").write_text("glm-code\n")
        (Path(self.tmp.name) / "glm-focus").write_text("hr-helper")
        self.assertTrue(self.keep("hr-helper", "frontend")[0])  # 4-я роль HR — в фокусе
        self.assertFalse(self.keep("hr-helper", "plan")[0])     # 5-я — сверх потолка
        self.assertFalse(self.keep("taibe", "coord")[0])        # вне фокуса — наследника нет

    def test_pause_does_not_stop_a_successor(self):
        self.choice = "pause"
        self.assertTrue(self.keep("taibe", "plan")[0])  # пауза — не открывать новые, смена роли — не новая


class LiveSetTest(unittest.TestCase):
    @unittest.skipUnless(os.path.isdir(os.path.join(Path(__file__).resolve().parents[2], "instances")),
                         "нет instances/ — выгрузка только eval")
    def test_a_product_key_unknown_to_instances_is_unread_not_zero_roles(self):  # SE-265
        """Ключ не из instances/ (путь, опечатка) — продукт в bad: «не удалось проверить», а не «живых ролей нет»."""
        self.assertEqual(TP.live_set({"HR_Helper-v2": "/x/HR_Helper-v2"}), (set(), {"HR_Helper-v2"}))


class LimitTest(unittest.TestCase):
    def test_past_limit_ignored(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "products" / "taibe").mkdir(parents=True)
            (Path(d) / "state.json").write_text(json.dumps({"budget": {"limit": {"resume": "2020-01-01T00:00:00+03:00"}}}))
            (Path(d) / "products" / "taibe" / "state.json").write_text(
                json.dumps({"budget": {"limit": {"resume": "2099-01-01T00:00:00+03:00"}}}))
            with mock.patch.dict(os.environ, {"NERVE_STATE_DIR": d}):
                self.assertIsNone(TP.nerve_limit([]))
                self.assertIsNotNone(TP.nerve_limit(["taibe"]))


if __name__ == "__main__":
    unittest.main()
