"""Unit tests for the conveyor SQLite store (no network)."""
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from store import Store  # noqa: E402


def make_store():
    d = tempfile.mkdtemp(prefix="conveyor-store-")
    return Store(os.path.join(d, "state.db"))


class StoreTest(unittest.TestCase):
    def test_item_payload_and_meta_roundtrip(self):
        store = make_store()
        store.set_meta("last_sync", {"cards": 3})
        store.insert_item(key="card:TB-1", source="boards", kind="card", title="TB-1 — x", payload={"code": "TB-1"})
        it = store.item("card:TB-1")
        self.assertEqual(it["payload"], {"code": "TB-1"})
        self.assertEqual(store.meta("last_sync"), {"cards": 3})
        self.assertEqual(store.counts(), {"queued": 1})
        store.close()

    def test_finish_attempt_only_settles_an_open_attempt(self):
        store = make_store()
        store.insert_item(key="card:TB-1", source="boards", kind="card", title="TB-1 — x", payload={})
        store.start_attempt("card:TB-1", 1, 1, "local", "t1")
        store.finish_attempt("card:TB-1", 1, 1, "infra_retry", note="облако не поднялось")
        store.start_attempt("card:TB-1", 1, 1, "local", "t2")
        store.finish_attempt("card:TB-1", 1, 1, "pr", note="итог", pr_url="u")
        attempts = store.attempts(item_key="card:TB-1")
        self.assertEqual([(a["thread_id"], a["outcome"]) for a in attempts],
                         [("t1", "infra_retry"), ("t2", "pr")])
        self.assertEqual(attempts[0]["note"], "облако не поднялось")
        store.close()

    def test_refresh_item_keeps_status_and_reports_missing(self):
        store = make_store()
        store.insert_item(key="card:TB-1", source="boards", kind="card", title="Старое", payload={})
        store.update_item("card:TB-1", status="running")
        self.assertTrue(store.refresh_item("card:TB-1", title="Новое", priority=10))
        it = store.item("card:TB-1")
        self.assertEqual(it["status"], "running")
        self.assertEqual(it["title"], "Новое")
        self.assertEqual(it["priority"], 10)
        self.assertFalse(store.refresh_item("card:TB-404", title="x"))
        store.close()


if __name__ == "__main__":
    unittest.main()
