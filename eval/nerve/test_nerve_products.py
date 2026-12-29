# -*- coding: utf-8 -*-
"""Тесты продуктов Нерва, нумерации ролей и токенов очереди."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import io
import json
import os
import re
import shutil
import tempfile
import unittest
from argparse import Namespace
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timezone
from unittest import mock

from test_nerve import CFG, MSK, TEAM, wj

import actions  # noqa: E402
import budget  # noqa: E402
import nerve  # noqa: E402
import products  # noqa: E402
import sources  # noqa: E402
from journal import NERVOUS, read_from  # noqa: E402


class ProductsTest(unittest.TestCase):
    """OPS-25 Ф2a: один процесс, журнал и курсоры у каждого продукта, режим и пульс — общие."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = self.tmp.name
        self.taibe = dict(CFG, active=True, github=dict(CFG["github"], repo="o/taibe"))
        self.cfgs = {"hr-helper": CFG, "taibe": self.taibe}
        self.keys = []
        self.patches = [mock.patch.object(nerve, "STATE_DIR", self.d),
                        mock.patch.object(nerve, "load_products", return_value=("hr-helper", self.cfgs)),
                        mock.patch.object(nerve, "PRODUCT_POLLS", [("github", self.fake_github)])]
        for p in self.patches:
            p.start()
        wj(os.path.join(self.d, "mode.json"), {"phase": "day"})
        with open(os.path.join(self.d, "heartbeat"), "w") as f:
            f.write(datetime.now(timezone.utc).isoformat(timespec="seconds"))

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def fake_github(self, ctx):
        for k in self.keys:
            ctx.emit(k, "pr.new", NERVOUS, ["boards"], f"{ctx.cfg['github']['repo']} {k}", "github")

    def tdir(self):
        return os.path.join(self.d, "products", "taibe")

    def tap(self, product, env_product=None, role="boards"):
        out, err = io.StringIO(), io.StringIO()
        env = {"TAIBE_PRODUCT": env_product} if env_product is not None else {"TAIBE_PRODUCT": ""}
        with mock.patch.dict(os.environ, env), redirect_stdout(out), redirect_stderr(err):
            nerve.cmd_tap(CFG, Namespace(role=role, once=True, product=product))
        return out.getvalue(), err.getvalue()

    def test_seed_then_delivery_only_to_own_product(self):
        open(os.path.join(self.d, "journal.jsonl"), "w").close()
        self.tap("taibe")                       # курсоры с конца журнала
        self.tap("hr-helper")
        self.keys = ["k1"]
        nerve.other_product_passes(True)       # первый проход нового продукта — seed: журнал есть, никого не будит
        self.assertTrue(os.path.exists(os.path.join(self.tdir(), "journal.jsonl")))
        self.assertEqual(self.tap("taibe")[0], "")
        self.keys = ["k1", "k2"]
        nerve.other_product_passes(True)       # следующий проход доставляет
        out, _ = self.tap("taibe")
        self.assertIn("o/taibe k2", out)
        self.assertNotIn("k1", out)
        self.assertEqual(self.tap("hr-helper")[0], "", "событие tAIBE не приходит в tap HR")

    def test_seed_survives_emit_before_first_pass_and_failed_github(self):
        """Ни ранний emit, ни сбой gh в первом проходе не отменяют seed: открытые PR не уходят будилками."""
        with redirect_stdout(io.StringIO()):
            nerve.cmd_emit(CFG, Namespace(role="coord", text="рано", kind="assign", product="taibe"))
        self.tap("taibe")
        calls = []

        def flaky(ctx):
            calls.append(1)
            if len(calls) == 1:
                raise RuntimeError("gh недоступен")
            self.fake_github(ctx)

        self.keys = ["pr1", "pr2"]
        with mock.patch.object(nerve, "PRODUCT_POLLS", [("github", flaky)]):
            nerve.other_product_passes(True)   # сбой gh — seed остаётся
            nerve.other_product_passes(True)   # первый удачный проход — seed
        self.assertEqual(self.tap("taibe")[0], "")
        self.keys = ["pr1", "pr2", "pr3"]
        nerve.other_product_passes(True)
        out, _ = self.tap("taibe")
        self.assertIn("pr3", out)
        self.assertNotIn("pr1", out)

    def test_taibe_tap_sees_shared_pause(self):
        """tap другого продукта видит паузу общего mode.json: нервное событие придержано."""
        wj(os.path.join(self.d, "mode.json"), {"phase": "day", "pause": True})
        self.tap("taibe")
        nerve.other_product_passes(True)
        self.keys = ["k9"]
        nerve.other_product_passes(True)
        self.assertEqual(self.tap("taibe")[0], "", "в паузе нервное событие придержано")
        wj(os.path.join(self.d, "mode.json"), {"phase": "day"})
        self.assertIn("k9 (придержано на время лимита)", self.tap("taibe")[0])

    # ---------- Ф2b: события аккаунта, ответы владельца, транскрипты worktree ----------

    def peered(self, seeded=True):
        os.makedirs(self.tdir(), exist_ok=True)
        if seeded:
            wj(os.path.join(self.tdir(), "state.json"), {"seeded": "2026-11-07T10:00:00+00:00"})
        ctx = nerve.Ctx(CFG, self.d)
        nerve.attach_peers(ctx, True)
        return ctx

    def records(self, product=None):
        path = os.path.join(self.tdir() if product == "taibe" else self.d, "journal.jsonl")
        return read_from(path, 0)[0] if os.path.exists(path) else []

    def test_account_events_reach_every_product(self):
        """R-5: одно событие — в оба журнала с тем же ключом; у tAIBE budget.warn и limit.hit — только coord,
        limit.resume — живые роли tAIBE; роли HR — как раньше."""
        ctx = self.peered()
        import wake  # OPS-119: у другого продукта на limit.resume — только роли с открытым назначением
        with mock.patch.object(sources, "active_roles", return_value=["boards", "coord"]), \
                mock.patch.object(wake, "open_roles", return_value=({"boards"}, 0)):
            ctx.emit_account("budget:warn:x", "budget.warn", NERVOUS, ["coord", "backend"], "окно 80 %", "budget")
            ctx.emit_account("limit:hit:y", "limit.hit", NERVOUS, ["coord"], "лимит", "budget")
            ctx.emit_account("limit:resume:y", "limit.resume", NERVOUS, ["coord", "frontend"], "лимит снят", "budget")
        hr = {r["kind"]: r["to"] for r in self.records()}
        tb = {r["kind"]: (r["to"], r["key"]) for r in self.records("taibe")}
        self.assertEqual(hr["budget.warn"], ["backend", "coord"])
        self.assertEqual(hr["limit.resume"], ["coord", "frontend"])
        self.assertEqual(tb["budget.warn"], (["coord"], "budget:warn:x"))
        self.assertEqual(tb["limit.hit"][0], ["coord"])
        self.assertEqual(tb["limit.resume"][0], ["boards", "coord"])

    def test_resume_roles_only_with_open_task(self):
        """OPS-119: limit.resume будит роли с открытым назначением и coord; остальные спят до assign."""
        import wake
        ctx = self.peered()
        with mock.patch.object(sources, "active_roles", return_value=["boards", "backend", "coord"]), \
                mock.patch.object(wake, "open_roles", return_value=(set(), 0)):
            self.assertEqual(wake.resume_roles(ctx, "2026-12-08T12:00:00+00:00"), ["coord"])
        with mock.patch.object(sources, "active_roles", return_value=["boards", "backend", "coord"]), \
                mock.patch.object(wake, "open_roles", return_value=({"backend", "frontend"}, 0)):
            self.assertEqual(wake.resume_roles(ctx, "2026-12-08T12:00:00+00:00"), ["backend", "coord"])

    def test_account_event_to_unseeded_product_wakes_nobody(self):
        ctx = self.peered(seeded=False)
        ctx.emit_account("budget:warn:z", "budget.warn", NERVOUS, ["coord"], "окно 80 %", "budget")
        self.assertEqual([r["to"] for r in self.records("taibe")], [[]], "до seed продукт никого не будит")

    def test_poll_budget_fans_out_through_emit_account(self):
        """Бюджет считает аккаунт один раз (проход по умолчанию) и раздаёт событие продуктам."""
        ctx = self.peered()
        st = {"waves": [], "limit": None}
        ts = datetime(2026, 10, 28, 10, 52, tzinfo=MSK)
        ctx.tz = MSK
        actions._on_limit(ctx, st, budget.Meter({}), ts, "You've hit your session limit · resets 2:40pm (Europe/Minsk)")
        self.assertEqual([r["kind"] for r in self.records("taibe")], ["limit.hit"])
        self.assertEqual([r["kind"] for r in self.records()], ["limit.hit"])

    def test_owner_answer_routed_by_item_id(self):
        """R-6: ответ на пункт с `-taibe-` — в журнал tAIBE по его правилам ролей; без метки — продукту по умолчанию;
        стоп владельца — во все журналы."""
        self.taibe["queue"] = dict(CFG["queue"], match="-taibe-", source_roles=[["boards-x", "boards"]])
        ctx = self.peered()
        self.assertIs(ctx.for_item("m-taibe-79"), ctx.peers["taibe"])
        self.assertIs(ctx.for_item("m-465"), ctx)
        items = [{"id": "m-taibe-79", "data": {"kind": "merge", "source": "boards-x"}},
                 {"id": "m-465", "data": {"kind": "merge", "source": "Координатор"}},
                 {"id": "i-1", "data": {"kind": "inbox", "inbox": {"text": "СТОП, откатить", "urgency": "now"}}}]
        checks = [{"id": "m-taibe-79", "data": {"done": True, "at": "2026-11-07T10:00:00Z"}},
                  {"id": "m-465", "data": {"done": True, "at": "2026-11-07T10:01:00Z"}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else checks, {})), \
                mock.patch.object(sources, "active_roles", return_value=[]), \
                mock.patch.object(sources, "surplus_roles", return_value=set()):
            sources.poll_queue(ctx)
        tb = [(r["kind"], r["to"]) for r in self.records("taibe")]
        hr = [(r["kind"], r["to"]) for r in self.records()]
        self.assertIn(("owner.answer", ["boards"]), tb)
        self.assertNotIn("m-465", " ".join(r["text"] for r in self.records("taibe")))
        self.assertIn(("owner.answer", ["coord"]), hr)
        self.assertNotIn("m-taibe-79", " ".join(r["text"] for r in self.records()))
        self.assertIn("owner.stop", [k for k, _ in tb])
        self.assertIn("owner.stop", [k for k, _ in hr])
        self.assertNotIn("owner.inbox", [k for k, _ in tb], "R-7: входящее — одному coord продукта по умолчанию")

    def test_owner_answer_for_orphan_role_also_wakes_coord(self):
        """Роль-автор без живой сессии, а другие роли продукта живы — ответ и роли, и coord (он возьмёт пункт)."""
        self.taibe["queue"] = dict(CFG["queue"], match="-taibe-", source_roles=[["boards-x", "boards"]])
        ctx = self.peered()
        items = [{"id": "m-taibe-79", "data": {"kind": "merge", "source": "boards-x"}}]
        checks = [{"id": "m-taibe-79", "data": {"done": True, "at": "2026-11-07T10:00:00Z"}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else checks, {})), \
                mock.patch.object(sources, "active_roles", return_value=["coord"]), \
                mock.patch.object(sources, "surplus_roles", return_value=set()):
            sources.poll_queue(ctx)
        ans = [r for r in self.records("taibe") if r["kind"] == "owner.answer"]
        self.assertEqual([r["to"] for r in ans], [["boards", "coord"]])
        self.assertIn("роль boards без сессии — возьми, coord", ans[0]["text"])

    def test_owner_answer_on_taibe_item_with_console_default_product(self):
        """SE-88: консоль даёт `d-taibe-…` поле `product: hr-helper` (id не начинается с `taibe-`) — ответ всё равно
        в журнал tAIBE, координатору HR — ничего."""
        self.taibe["queue"] = dict(CFG["queue"], match="-taibe-", source_roles=[["taibe-59", "coord"]])
        ctx = self.peered()
        items = [{"id": "d-taibe-se44-1311", "product": "hr-helper", "data": {"kind": "decision", "source": "taibe-59"}}]
        checks = [{"id": "d-taibe-se44-1311", "data": {"choice": "A", "at": "2026-11-13T20:08:00Z"}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else checks, {})):
            sources.poll_queue(ctx)
        self.assertEqual([(r["kind"], r["to"]) for r in self.records("taibe")], [("owner.answer", ["coord"])])
        self.assertEqual([r for r in self.records() if r["kind"] == "owner.answer"], [])

    def test_backup_failure_item_signals_release_once(self):
        """SE-35: новый пункт c-backup-…-failed-… — один сигнал NERVOUS роли release; второй опрос — ноль."""
        ctx = self.peered()
        items = [{"id": "c-backup-daily-failed-2026-11-01",
                  "data": {"kind": "check", "source": "сервер (backup-cron)"}},
                 {"id": "c-backup-pull-2026-11-02", "data": {"kind": "check", "source": "сервер (backup-cron)"}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else [], {})):
            sources.poll_queue(ctx)
            sources.poll_queue(ctx)
        recs = [r for r in self.records() if r["kind"] == "backup.failed"]
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["to"], ["release"])
        self.assertIn("c-backup-daily-failed-2026-11-01", recs[0]["text"])
        self.assertFalse([r for r in recs if "c-backup-pull" in r["text"]], "забор копии — не сбой")

    def test_answered_backup_failure_is_not_signalled_again(self):
        """SE-35: уже отвеченный владельцем сбой копии (checks done/choice) — сигнала нет (исторические пункты)."""
        ctx = self.peered()
        items = [{"id": "c-backup-failed-2026-11-08", "data": {"kind": "check", "source": "сервер (backup-cron)"}}]
        checks = [{"id": "c-backup-failed-2026-11-08", "data": {"done": True, "at": "2026-11-08T13:42:28Z"}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else checks, {})):
            sources.poll_queue(ctx)
        self.assertEqual([r for r in self.records() if r["kind"] == "backup.failed"], [])

    def test_backup_item_answer_goes_to_release(self):
        """SE-35: ответ владельца на пункт c-backup-* — роли release по префиксу id, а не coord по умолчанию."""
        ctx = self.peered()
        items = [{"id": "c-backup-pull-2026-11-02", "data": {"kind": "check", "source": "сервер (backup-cron)"}}]
        checks = [{"id": "c-backup-pull-2026-11-02", "data": {"done": True, "at": "2026-11-08T10:00:00Z"}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else checks, {})), \
                mock.patch.object(sources, "active_roles", return_value=[]), \
                mock.patch.object(sources, "surplus_roles", return_value=set()):
            sources.poll_queue(ctx)
        ans = [r for r in self.records() if r["kind"] == "owner.answer"]
        self.assertEqual([(r["to"]) for r in ans], [["release"]])

    def test_failing_peer_does_not_break_default_events(self):
        """Линза 1: сбой журнала продукта — в его errors; событие и состояние продукта по умолчанию — как без продуктов."""
        ctx = self.peered()
        broken = ctx.peers["taibe"]
        broken.emit = mock.Mock(side_effect=OSError("диск"))
        self.assertTrue(ctx.emit_account("limit:hit:q", "limit.hit", NERVOUS, ["coord"], "лимит", "budget"))
        self.assertEqual([r["kind"] for r in self.records()], ["limit.hit"])
        self.assertIn("route", broken.state["errors"])
        items = [{"id": "m-taibe-1", "data": {"kind": "merge", "source": "x"}},
                 {"id": "m-2", "data": {"kind": "merge", "source": "Координатор"}}]
        checks = [{"id": "m-taibe-1", "data": {"done": True, "at": "2026-11-07T10:00:00Z"}},
                  {"id": "m-2", "data": {"done": True, "at": "2026-11-07T10:01:00Z"}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else checks, {})):
            sources.poll_queue(ctx)
        self.assertIn("m-2", " ".join(r["text"] for r in self.records()), "обход очереди не остановился")

    def test_reactivation_is_a_new_seed(self):
        """Линза 1: выключенный продукт теряет отметку seed — включение заново не отдаёт накопленное будилками."""
        self.peered()
        wj(os.path.join(self.tdir(), "state.json"),
           {"seeded": "2026-11-07T10:00:00+00:00", "queue": {"seeded": "2026-11-07T10:01:00+00:00", "bytes": {}}})
        self.taibe["active"] = False
        ctx = nerve.Ctx(CFG, self.d)
        nerve.attach_peers(ctx, True)
        self.assertEqual(ctx.peers, {})
        st = nerve.load_json(os.path.join(self.tdir(), "state.json"), {})
        self.assertNotIn("seeded", st)
        self.assertNotIn("seeded", st.get("queue", {}), "SE-242: отметка первого опроса очереди тоже снимается")
        self.assertIn("bytes", st.get("queue", {}))
        self.taibe["active"] = True
        ctx = nerve.Ctx(CFG, self.d)
        nerve.attach_peers(ctx, True)
        self.assertFalse(ctx.peers["taibe"].deliver, "после простоя — снова seed")
        self.assertNotIn("seeded", ctx.peers["taibe"].state.get("queue", {}))

    def test_item_product_field_wins_over_id(self):
        """Мост: поле `product` документа с продуктом из peers важнее метки в id; входящее с продуктом — coord этого
        продукта и стоп только туда. Поле с продуктом по умолчанию метку `-taibe-` не перебивает (SE-88)."""
        self.taibe["queue"] = dict(CFG["queue"], match="-taibe-")
        ctx = self.peered()
        self.assertIs(ctx.for_item("s-set-control-b1-0711", "taibe"), ctx.peers["taibe"])
        self.assertIs(ctx.for_item("d-taibe-m1m2-0411", "hr-helper"), ctx.peers["taibe"])
        self.assertIs(ctx.for_item("d-465", "hr-helper"), ctx)
        self.assertIs(ctx.for_item("d-taibe-1", "gone"), ctx.peers["taibe"], "неизвестный продукт — по метке")
        items = [{"id": "i-2", "product": "taibe",
                  "data": {"kind": "inbox", "inbox": {"text": "стоп", "urgency": "now"}}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else [], {})):
            sources.poll_queue(ctx)
        self.assertEqual(sorted(r["kind"] for r in self.records("taibe")), ["owner.inbox", "owner.stop"])
        self.assertEqual(self.records(), [], "входящее tAIBE не будит coord HR")

    def test_queue_match_is_a_regex(self):
        """SE-109: `queue.match` — регулярное выражение. `m-taibe310-1411` (метка без дефиса после продукта) — tAIBE,
        а не координатору HR; HR-пункты и чужие слова с `taibe` внутри — продукту по умолчанию."""
        self.taibe["queue"] = dict(CFG["queue"], match=r"-taibe(-|\d|$)", source_roles=[["taibe-310", "release"]])
        ctx = self.peered()
        for item_id in ("m-taibe310-1411", "d-taibe-x", "s-restart-4-taibe-1211", "m-taibe-79", "s-restart-taibe"):
            self.assertIs(ctx.for_item(item_id, "hr-helper"), ctx.peers["taibe"], item_id)
        self.assertIs(ctx.for_item("taibe-m-93", "taibe"), ctx.peers["taibe"], "начало id — полем product")
        for item_id in ("d-hr-x-1411", "d-1", "m-465", "d-taibeta-1", "taibe-m-93"):
            self.assertIs(ctx.for_item(item_id, "hr-helper"), ctx, item_id)
        items = [{"id": "m-taibe310-1411", "product": "hr-helper", "data": {"kind": "merge", "source": "taibe-310"}}]
        checks = [{"id": "m-taibe310-1411", "data": {"done": True, "at": "2026-11-14T18:00:00Z"}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else checks, {})), \
                mock.patch.object(sources, "active_roles", return_value=[]), \
                mock.patch.object(sources, "surplus_roles", return_value=set()):
            sources.poll_queue(ctx)
        self.assertEqual([(r["kind"], r["to"]) for r in self.records("taibe")], [("owner.answer", ["release"])])
        self.assertEqual([r for r in self.records() if r["kind"] == "owner.answer"], [])

    def test_answer_in_another_journal_is_not_repeated(self):
        """SE-109, линза boards: ответ, уже записанный в журнал HR по старому правилу, после смены `queue.match` в
        журнал tAIBE не идёт; новый ответ на тот же пункт (другое `at`) — идёт."""
        self.taibe["queue"] = dict(CFG["queue"], match=r"-taibe(-|\d|$)", source_roles=[["taibe-310", "release"]])
        ctx = self.peered()
        old_at, new_at = "2026-11-14T13:41:36.560Z", "2026-11-14T19:00:00Z"
        ctx.journal.emit(f"oq:answer:m-taibe310-1411:{old_at}", "owner.answer", NERVOUS, ["coord"], "старое", "queue")
        items = [{"id": "m-taibe310-1411", "product": "hr-helper", "data": {"kind": "merge", "source": "taibe-310"}}]
        checks = [{"id": "m-taibe310-1411", "data": {"done": True, "at": old_at}}]
        poll = lambda: sources.poll_queue(ctx)  # noqa: E731
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else checks, {})), \
                mock.patch.object(sources, "active_roles", return_value=[]), \
                mock.patch.object(sources, "surplus_roles", return_value=set()):
            poll()
        self.assertEqual([r for r in self.records("taibe") if r["kind"] == "owner.answer"], [])
        self.assertEqual(len([r for r in self.records() if r["kind"] == "owner.answer"]), 1, "в HR — только старое")
        checks = [{"id": "m-taibe310-1411", "data": {"done": True, "at": new_at}}]
        with mock.patch.object(sources, "_oq_get", side_effect=lambda c, col: (items if col == "items" else checks, {})), \
                mock.patch.object(sources, "active_roles", return_value=[]), \
                mock.patch.object(sources, "surplus_roles", return_value=set()):
            poll()
        self.assertEqual([r["key"] for r in self.records("taibe") if r["kind"] == "owner.answer"],
                         [f"oq:answer:m-taibe310-1411:{new_at}"])

    def test_broken_queue_match_falls_back_to_substring(self):
        """SE-109: битое выражение (минуя проверку `products.py`) не роняет обход очереди — сравнение подстрокой."""
        self.taibe["queue"] = dict(CFG["queue"], match="-taibe[")
        ctx = self.peered()
        self.assertIs(ctx.for_item("d-taibe[-1"), ctx.peers["taibe"])
        self.assertIs(ctx.for_item("d-taibe-1"), ctx)

    def test_broken_instances_keeps_last_good_products(self):
        """Линза 1: сбой instances/ на проходе — событие release и продукты последней удачной загрузки."""
        self.peered()
        with mock.patch.object(nerve, "load_products", side_effect=ValueError("taibe.json: не JSON")):
            ctx = nerve.Ctx(CFG, self.d)
            with redirect_stderr(io.StringIO()):
                nerve.attach_peers(ctx, True)
        self.assertIn("taibe", ctx.peers)
        self.assertTrue(any(r["kind"] == "nerve.error" for r in self.records()))

    def test_map_roles_reads_worktree_transcripts(self):
        """R-9: сессия в worktree пишет транскрипт в `<project_dir>-worktrees-*`."""
        base = os.path.join(self.d, "proj")
        wt = base + "-worktrees-fix-x"
        for d, role in ((base, "coord"), (wt, "backend")):
            os.makedirs(d)
            with open(os.path.join(d, f"{role}.jsonl"), "w", encoding="utf-8") as f:
                f.write(json.dumps({"type": "user", "message": {"content": f"сборка Т3, ключ реестра {role}"}}) + "\n")
        ctx = nerve.Ctx(dict(CFG, team=dict(CFG["team"], project_dir=base, roles=["coord", "backend"])), self.d)
        self.assertEqual(sources.active_roles(ctx), ["backend", "coord"])

    def test_broken_instances_keeps_default_tap_alive(self):
        with mock.patch.object(nerve, "load_products", side_effect=ValueError("taibe.json: не JSON")):
            open(os.path.join(self.d, "journal.jsonl"), "w").close()
            _, err = self.tap(None)
            self.assertIn("instances/ не читается", err)
            with self.assertRaises(SystemExit):
                self.tap("taibe")
            ctx = nerve.Ctx(CFG, self.d)
            nerve.run_products(ctx, True)
        recs, _ = read_from(os.path.join(self.d, "journal.jsonl"), 0)
        self.assertTrue(any(r["kind"] == "nerve.error" and "instances/" in r["text"] for r in recs))

    def test_emit_to_inactive_product_refused(self):
        self.taibe["active"] = False
        with redirect_stderr(io.StringIO()):
            rc = nerve.cmd_emit(CFG, Namespace(role="coord", text="x", kind="assign", product="taibe"))
        self.assertEqual(rc, 2)
        self.assertFalse(os.path.exists(os.path.join(self.tdir(), "journal.jsonl")))

    def test_inactive_product_is_not_polled(self):
        self.taibe["active"] = False
        self.keys = ["k1"]
        nerve.other_product_passes(True)
        self.assertFalse(os.path.exists(self.tdir()))

    def test_product_from_env_and_fallback_line(self):
        os.makedirs(self.tdir())
        open(os.path.join(self.tdir(), "journal.jsonl"), "w").close()
        open(os.path.join(self.d, "journal.jsonl"), "w").close()
        _, err = self.tap(None, env_product="taibe")
        self.assertEqual(err, "")
        self.assertTrue(os.path.exists(os.path.join(self.tdir(), "tap-boards.json")))
        _, err = self.tap(None)
        self.assertIn("продукт по умолчанию hr-helper", err)
        self.assertTrue(os.path.exists(os.path.join(self.d, "tap-boards.json")))

    def test_flag_beats_env_of_other_product(self):
        """SE-189: сессия, поднятая `claude --resume` без генома, наследует TAIBE_PRODUCT чужого продукта. HR-промпт
        пишет `--product hr-helper`, флаг побеждает env, и событие release tAIBE в тап release HR не приходит."""
        os.makedirs(self.tdir())
        open(os.path.join(self.tdir(), "journal.jsonl"), "w").close()
        open(os.path.join(self.d, "journal.jsonl"), "w").close()
        self.tap("hr-helper", env_product="taibe", role="release")   # курсоры с конца журнала HR
        with redirect_stdout(io.StringIO()):
            nerve.cmd_emit(CFG, Namespace(role="release", text="tAIBE #192 на мёрж", kind="review", product="taibe"))
            nerve.cmd_emit(CFG, Namespace(role="release", text="HR #866 на мёрж", kind="review", product="hr-helper"))
        out, _ = self.tap("hr-helper", env_product="taibe", role="release")
        self.assertIn("HR #866", out)
        self.assertNotIn("tAIBE #192", out)
        self.assertFalse(os.path.exists(os.path.join(self.tdir(), "tap-release.json")), "курсор — не в журнале tAIBE")

    def test_emit_writes_to_product_journal(self):
        with redirect_stdout(io.StringIO()):
            nerve.cmd_emit(CFG, Namespace(role="coord", text="первая карточка", kind="assign", product="taibe"))
        recs, _ = read_from(os.path.join(self.tdir(), "journal.jsonl"), 0)
        self.assertEqual([r["text"] for r in recs], ["первая карточка"])
        self.assertFalse(os.path.exists(os.path.join(self.d, "journal.jsonl")))

    def test_unknown_product_refused(self):
        with self.assertRaises(SystemExit):
            nerve.resolve_product(CFG, Namespace(product="nope"))

    def test_heartbeat_from_file(self):
        with open(os.path.join(self.d, "heartbeat"), "w") as f:
            f.write("2026-11-07T00:00:00+00:00")
        wj(os.path.join(self.d, "state.json"), {"heartbeat": "old"})
        self.assertEqual(nerve.read_heartbeat(), "2026-11-07T00:00:00+00:00")
        os.remove(os.path.join(self.d, "heartbeat"))
        self.assertEqual(nerve.read_heartbeat(), "old", "демон старее — пульс из state.json")


class RoleNumberingTest(unittest.TestCase):
    """Role numbers live in two places: team.roles here and role_num() in spawn_session.sh. If only one changes,
    «emit 4» silently reaches a different role than the session launched as role 4."""

    SPAWN_LIB = os.path.join(HERE, "..", "tools", "spawn_lib.sh")

    @unittest.skipUnless(os.path.exists(SPAWN_LIB), "нет eval/tools/spawn_lib.sh — выгрузка только eval/nerve")
    def test_spawn_session_role_num_matches_team_roles(self):
        with open(self.SPAWN_LIB, encoding="utf-8") as f:
            body = re.search(r"^role_num\(\) \{\n(.*?)^\}", f.read(), re.S | re.M)
        self.assertIsNotNone(body, f"role_num() not found in {self.SPAWN_LIB}")
        numbered = {key: int(n) for key, n in re.findall(r"([\w-]+)\) echo (\d+)", body.group(1))}
        expected = {key: i for i, key in enumerate(CFG["team"]["roles"], 1)}
        self.assertEqual(numbered, expected)


class QueueTokenTest(unittest.TestCase):
    """Срез «Сессий» продукта уходит его токеном: токен основного продукта видит только свой продукт (17.12: PUT taibe
    токеном HR — «консоль не приняла taibe»)."""

    def ctx(self, secrets, token_name=None):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, ignore_errors=True)
        c = nerve.Ctx(CFG, d)
        if token_name:
            c.token_name = token_name
        asked = []

        def fake(cmd, **kw):
            asked.append(cmd[-1])
            return mock.Mock(stdout=secrets.get(cmd[-1], "") + "\n", returncode=0)
        return c, asked, fake

    def test_default_product_reads_oq_token(self):
        c, asked, fake = self.ctx({"OQ_TOKEN": "tok-hr"})
        with mock.patch.object(nerve.subprocess, "run", side_effect=fake):
            self.assertEqual(c.oq_token(), "tok-hr")
            self.assertEqual(c.oq_token(), "tok-hr")
        self.assertEqual(asked, ["OQ_TOKEN"])

    def test_peer_reads_its_product_token(self):
        c, asked, fake = self.ctx({"OQ_TOKEN": "tok-hr", "OQ_TOKEN_taibe": "tok-tb"}, "OQ_TOKEN_taibe")
        with mock.patch.object(nerve.subprocess, "run", side_effect=fake):
            self.assertEqual(c.oq_token(), "tok-tb")
        self.assertEqual(asked, ["OQ_TOKEN_taibe"])

    def test_peer_without_its_secret_falls_back_to_oq_token(self):
        c, asked, fake = self.ctx({"OQ_TOKEN": "tok-hr"}, "OQ_TOKEN_taibe")
        with mock.patch.object(nerve.subprocess, "run", side_effect=fake), redirect_stderr(io.StringIO()) as err:
            self.assertEqual(c.oq_token(), "tok-hr")
        self.assertEqual(asked, ["OQ_TOKEN_taibe", "OQ_TOKEN"])
        self.assertIn("нет OQ_TOKEN_taibe", err.getvalue())

    def test_no_secret_at_all_raises(self):
        c, _, fake = self.ctx({}, "OQ_TOKEN_taibe")
        with mock.patch.object(nerve.subprocess, "run", side_effect=fake), redirect_stderr(io.StringIO()):
            with self.assertRaises(RuntimeError):
                c.oq_token()

    def test_peer_contexts_name_the_product_token(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, ignore_errors=True)
        tb = dict(CFG, active=True, slug="taibe")
        with mock.patch.object(nerve, "product_state", return_value=d):
            peers = nerve.peer_contexts(False, ("hr-helper", {"hr-helper": CFG, "taibe": tb}))
        self.assertEqual(peers["taibe"].token_name, "OQ_TOKEN_taibe")


if __name__ == "__main__":
    unittest.main()
