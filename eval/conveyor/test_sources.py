"""Unit tests for the conveyor task sources (no network)."""
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import sources  # noqa: E402
from store import Store  # noqa: E402

CFG = {
    "boards": {"key_name": "T_BOARDS_API_KEY"},
    "modules": [
        {"key": "eval", "title": "eval", "paths": ["eval"], "hint": "make check-eval"},
        {"key": "infra", "title": "infra", "paths": ["infra"], "hint": "make check-infra"},
    ],
}


def make_store():
    d = tempfile.mkdtemp(prefix="conveyor-src-")
    return Store(os.path.join(d, "state.db"))


def card(num, title="Задача", col="to-do", desc="описание"):
    return {"data": {"columns": [
        {"id": col, "slug": col, "isFinal": False,
         "tasks": [{"id": "t%s" % num, "number": num, "title": title, "description": desc}]},
    ]}}


class ParseBoardTest(unittest.TestCase):
    def test_parses_open_columns_and_skips_final(self):
        payload = {"data": {"columns": [
            {"id": "to-do", "slug": "to-do", "isFinal": False,
             "tasks": [{"id": "t1", "number": 35, "title": "Сделать X", "description": "d" * 5000}]},
            {"id": "done", "slug": "done", "isFinal": True,
             "tasks": [{"id": "t2", "number": 36, "title": "Готово"}]},
        ]}}
        items = sources.parse_board(payload, "TB")
        self.assertEqual(len(items), 1)
        it = items[0]
        self.assertEqual(it["key"], "card:TB-35")
        self.assertEqual(it["priority"], 20)
        self.assertEqual(it["payload"]["code"], "TB-35")
        self.assertEqual(it["payload"]["column"], "to-do")
        self.assertTrue(it["payload"]["description"].endswith("…"))
        self.assertLessEqual(len(it["payload"]["description"]), 1300)

    def test_skips_permanent_cards(self):
        payload = {"data": {"columns": [
            {"id": "to-do", "slug": "to-do", "isFinal": False,
             "tasks": [{"id": "t1", "number": 2, "title": "Постоянная", "permanence": "check"},
                       {"id": "t2", "number": 3, "title": "Обычная"}]},
        ]}}
        items = sources.parse_board(payload, "GL")
        self.assertEqual([i["key"] for i in items], ["card:GL-3"])

    def test_priority_by_column(self):
        for col, expected in (("in-progress", 10), ("grilling", 15), ("to-do", 20), ("new", 30), ("in-review", 40)):
            items = sources.parse_board(card(1, col=col), "SE")
            self.assertEqual(items[0]["priority"], expected, col)


class DispatchGateTest(unittest.TestCase):
    def cards(self, *nums):
        return [{"key": "card:SE-%d" % n, "kind": "card", "payload": {"task_id": "t%d" % n}} for n in nums]

    def gate(self, items, leases=None, metas=None, limit=None, lease_error=None, conn_error=None):
        def get_json(url, key, timeout=25):
            if url.endswith("/leases"):
                if lease_error:
                    raise lease_error
                return leases or []
            tid = url.rsplit("/", 2)[-2]
            meta = (metas or {}).get(tid, {"halfBaked": False})
            if isinstance(meta, Exception):
                raise meta
            return meta

        conn = mock.patch.object(sources, "_boards_conn",
                                 return_value=("https://b", "w", "k"))
        if conn_error:
            conn = mock.patch.object(sources, "_boards_conn", side_effect=conn_error)
        with conn, mock.patch.object(sources, "_get_json", side_effect=get_json):
            return sources.dispatch_gate({}, ".", items, limit=limit)

    def test_card_with_live_lease_of_another_session_is_held(self):
        items = self.cards(1, 2)
        gate = self.gate(items, leases=[{"taskId": "t1", "holderName": "роль 6"}])
        self.assertEqual(list(gate), ["card:SE-1"])
        self.assertIn("аренда", gate["card:SE-1"])
        self.assertIn("роль 6", gate["card:SE-1"])

    def test_half_baked_card_is_held(self):
        items = self.cards(1, 2)
        gate = self.gate(items, metas={"t2": {"halfBaked": True}})
        self.assertEqual(list(gate), ["card:SE-2"])
        self.assertIn("halfBaked", gate["card:SE-2"])

    def test_clean_card_is_not_held(self):
        self.assertEqual(self.gate(self.cards(1, 2)), {})

    def test_unreadable_leases_hold_every_card(self):
        gate = self.gate(self.cards(1, 2), lease_error=sources.SourceError("HTTP 503"))
        self.assertEqual(sorted(gate), ["card:SE-1", "card:SE-2"])
        self.assertTrue(all("аренда не прочитана" in reason for reason in gate.values()))

    def test_unreadable_board_connection_holds_every_card(self):
        gate = self.gate(self.cards(1), conn_error=sources.SourceError("нет ключа"))
        self.assertEqual(list(gate), ["card:SE-1"])
        self.assertIn("доска не прочитана", gate["card:SE-1"])

    def test_unreadable_meta_holds_only_that_card(self):
        items = self.cards(1, 2)
        gate = self.gate(items, metas={"t1": sources.SourceError("HTTP 500")})
        self.assertEqual(list(gate), ["card:SE-1"])
        self.assertIn("halfBaked не прочитана", gate["card:SE-1"])

    def test_meta_reads_are_capped_per_tick(self):
        items = self.cards(1, 2, 3)
        gate = self.gate(items, limit=1)
        self.assertEqual(list(gate), ["card:SE-2", "card:SE-3"])
        self.assertTrue(all("лимит" in reason for reason in gate.values()))

    def test_module_items_are_never_gated(self):
        items = [{"key": "module:eval", "kind": "module", "payload": {"paths": ["eval"]}}]
        self.assertEqual(self.gate(items, lease_error=sources.SourceError("нет доски")), {})


class ModuleItemsTest(unittest.TestCase):
    def test_one_item_per_module(self):
        items = sources.module_items(CFG)
        self.assertEqual([i["key"] for i in items], ["module:eval", "module:infra"])
        self.assertEqual(items[0]["source"], "modules")
        self.assertEqual(items[0]["kind"], "module")
        self.assertEqual(items[0]["payload"]["paths"], ["eval"])


class SyncTest(unittest.TestCase):
    def test_sync_adds_and_closes_items(self):
        store = make_store()
        with mock.patch.object(sources, "fetch_cards", return_value=sources.parse_board(card(1), "TB") + sources.parse_board(card(2), "TB")):
            s1 = sources.sync(store, CFG, ".", 1)
        self.assertEqual(s1["cards"], 2)
        self.assertEqual(s1["modules"], 2)
        self.assertEqual(s1["new"], 4)
        self.assertIsNotNone(store.item("card:TB-1"))
        self.assertIsNotNone(store.item("module:eval"))
        with mock.patch.object(sources, "fetch_cards", return_value=sources.parse_board(card(2), "TB")):
            s2 = sources.sync(store, CFG, ".", 1)
        self.assertEqual(s2["closed"], 1)
        self.assertEqual(store.item("card:TB-1")["status"], "done")
        self.assertEqual(store.item("card:TB-1")["note"], "закрыта на доске")
        self.assertEqual(store.item("card:TB-2")["status"], "queued")
        self.assertEqual(s2["new"], 0)

    def test_card_reopened_on_board_returns_to_queue(self):
        store = make_store()
        with mock.patch.object(sources, "fetch_cards", return_value=sources.parse_board(card(1), "TB")):
            sources.sync(store, CFG, ".", 1)
        with mock.patch.object(sources, "fetch_cards", return_value=[]):
            sources.sync(store, CFG, ".", 1)
        self.assertEqual(store.item("card:TB-1")["status"], "done")
        with mock.patch.object(sources, "fetch_cards", return_value=sources.parse_board(card(1), "TB")):
            s3 = sources.sync(store, CFG, ".", 2)
        it = store.item("card:TB-1")
        self.assertEqual(it["status"], "queued")
        self.assertIsNone(it["note"])
        self.assertEqual(it["attempts"], 0)
        self.assertEqual(it["cycle"], 2)
        self.assertEqual(s3["reopened"], 1)

    def test_source_outage_is_recorded_not_raised(self):
        store = make_store()
        with mock.patch.object(sources, "fetch_cards", side_effect=sources.SourceError("нет ключа")):
            s = sources.sync(store, CFG, ".", 1)
        self.assertEqual(s["cards"], 0)
        self.assertEqual(s["modules"], 2)
        self.assertTrue(s["errors"])
        self.assertIsNotNone(store.item("module:eval"))

    def test_refresh_keeps_status_and_updates_title(self):
        store = make_store()
        with mock.patch.object(sources, "fetch_cards", return_value=sources.parse_board(card(1, title="Старое"), "TB")):
            sources.sync(store, CFG, ".", 1)
        store.update_item("card:TB-1", status="running")
        with mock.patch.object(sources, "fetch_cards", return_value=sources.parse_board(card(1, title="Новое"), "TB")):
            sources.sync(store, CFG, ".", 1)
        it = store.item("card:TB-1")
        self.assertEqual(it["status"], "running")
        self.assertIn("Новое", it["title"])


class MoveCardTest(unittest.TestCase):
    def test_move_card_to_final_requests_owner_approval(self):
        item = {"key": "card:TB-1", "pr_url": "https://github.com/agolubenk/tAIBE/pull/77",
                "payload": {"task_id": "t1", "project": "TB"}}
        with mock.patch.object(sources, "secret", return_value="k"), \
                mock.patch.object(sources, "instance_info", return_value={"boards_url": "https://b", "workspace": "w",
                                                                           "repo_root": "", "product": ""}), \
                mock.patch.object(sources, "_get_json", side_effect=[
                    {"id": "t1", "permanence": None},
                    [{"id": "p1", "slug": "TB"}],
                    {"data": {"columns": [{"id": "todo", "slug": "todo", "isFinal": False},
                                          {"id": "done", "slug": "done", "isFinal": True}]}}]), \
                mock.patch.object(sources, "_request_json", return_value={"id": "ap1"}) as req:
            res = sources.move_card_to_final({}, ".", item)
        self.assertEqual(res, {"moved": False, "approval": "ap1", "column": "done"})
        args, kwargs = req.call_args
        self.assertEqual(args[0], "https://b/api/forest/w/approvals")
        self.assertEqual(kwargs["method"], "POST")
        self.assertEqual(kwargs["body"]["action"], "close_task")
        self.assertEqual(kwargs["body"]["targetId"], "t1")
        self.assertEqual(kwargs["body"]["value"], "done")
        self.assertEqual(kwargs["body"]["doneRef"], "https://github.com/agolubenk/tAIBE/pull/77")

    def test_move_card_skips_permanent_card(self):
        item = {"key": "card:GL-2", "pr_url": "https://github.com/agolubenk/tAIBE/pull/77",
                "payload": {"task_id": "t1", "project": "GL"}}
        with mock.patch.object(sources, "secret", return_value="k"), \
                mock.patch.object(sources, "instance_info", return_value={"boards_url": "https://b", "workspace": "w",
                                                                           "repo_root": "", "product": ""}), \
                mock.patch.object(sources, "_get_json", side_effect=[{"id": "t1", "permanence": "check"}]), \
                mock.patch.object(sources, "_request_json") as req:
            res = sources.move_card_to_final({}, ".", item)
        self.assertFalse(res["moved"])
        self.assertIn("перманентная карточка", res["why"])
        req.assert_not_called()

    def test_move_card_without_task_id_is_noop(self):
        self.assertEqual(sources.move_card_to_final({}, ".", {"payload": {}})["moved"], False)

    def approval_body(self, pr_url):
        item = {"key": "card:TB-1", "pr_url": pr_url, "payload": {"task_id": "t1", "project": "TB"}}
        with mock.patch.object(sources, "secret", return_value="k"), \
                mock.patch.object(sources, "instance_info", return_value={"boards_url": "https://b", "workspace": "w",
                                                                           "repo_root": "", "product": ""}), \
                mock.patch.object(sources, "_get_json", side_effect=[
                    {"id": "t1", "permanence": None},
                    [{"id": "p1", "slug": "TB"}],
                    {"data": {"columns": [{"id": "done", "slug": "done", "isFinal": True}]}}]), \
                mock.patch.object(sources, "_request_json", return_value={"id": "ap1"}) as req:
            sources.move_card_to_final({}, ".", item)
        return req.call_args[1]["body"]

    def test_lowercase_repo_url_is_sent_in_the_canonical_done_ref(self):
        # workers send agolubenk/taibe; t-boards DONE_REF_PATTERN accepts only tAIBE and answered 400
        self.assertEqual(self.approval_body("https://github.com/agolubenk/taibe/pull/1318")["doneRef"],
                         "https://github.com/agolubenk/tAIBE/pull/1318")

    def test_commit_url_is_sent_with_the_canonical_repo_and_lowercase_sha(self):
        self.assertEqual(self.approval_body("https://github.com/agolubenk/taibe/commit/ABCDEF12")["doneRef"],
                         "https://github.com/agolubenk/tAIBE/commit/abcdef12")

    def test_other_repo_url_falls_back_to_done_reason(self):
        body = self.approval_body("https://github.com/agolubenk/other/pull/7")
        self.assertNotIn("doneRef", body)
        self.assertEqual(body["doneReason"], "import")


if __name__ == "__main__":
    unittest.main()
