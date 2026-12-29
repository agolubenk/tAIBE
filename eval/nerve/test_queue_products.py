# -*- coding: utf-8 -*-
"""SE-240: the queue of a product that is not the default one is read with its own key. The fake console hides the
documents of a product from the key of another product, as products.ts does.
python3 -I -m unittest discover -s eval/nerve -p 'test_queue_products.py'"""
import copy
import json
import os
import sys
import tempfile
import unittest
from datetime import timedelta
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается
import nerve  # noqa: E402
import queue_products  # noqa: E402
import sources  # noqa: E402
from journal import read_from  # noqa: E402
from test_nerve import CFG, FakeCtx  # noqa: E402

KEYS = {"tok-hr": "hr-helper", "tok-tb": "taibe"}


class Console:
    """Both the full lists and /changes; the documents depend on the key."""

    def __init__(self):
        self.docs = {"items": [], "checks": []}
        self.seen = []

    def add(self, iid, product, at=None, kind="decision", **data):
        self.docs["items"].append({"id": iid, "product": product, "data": dict(data, kind=kind, source="coord")})
        if at:
            self.docs["checks"].append({"id": iid, "product": product,
                                        "data": {"choice": "a", "done": True, "at": at.isoformat()}})

    def __call__(self, cmd, stdin=None, timeout=30):
        del timeout
        token = stdin.split("Bearer ", 1)[1].splitlines()[0]
        self.seen.append(KEYS[token])
        mine = {c: [d for d in docs if d["product"] == KEYS[token]] for c, docs in self.docs.items()}
        if "/changes" not in cmd[-1]:
            return 0, json.dumps({"docs": mine[cmd[-1].rsplit("/", 1)[1]]}) + '\n200 1 1 1 W/"same"', ""
        if "since=" in cmd[-1]:
            body = {"cursor": "c", "changes": {c: {"docs": d, "removed": []} for c, d in mine.items()}}
        else:
            body = {"full": True, "cursor": "c", "collections": {c: {"docs": d} for c, d in mine.items()}}
        return 0, json.dumps(body) + "\n200 1 1 1", ""


class ProductCtx(FakeCtx):
    def __init__(self, d, slug, token, delta):
        os.makedirs(d, exist_ok=True)
        super().__init__(d)
        self.cfg = copy.deepcopy(self.cfg)
        self.cfg["slug"] = slug
        self.cfg["queue"]["delta"] = delta
        self.token_name, self.token = f"OQ_TOKEN_{slug}", token
        self.state["seeded"] = "2026-10-28T00:00:00+00:00"

    def oq_token(self):
        return self.token

    def events(self, kind):
        return [(e["key"], e["to"]) for e in read_from(self.journal.path, 0)[0] if e["kind"] == kind]


class QueueProductsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.d = tmp.name
        self.console = Console()
        for p in (mock.patch.object(sources, "run", self.console),
                  mock.patch.object(sources, "active_roles", return_value=["coord"]),
                  mock.patch.dict(sources._OQ_CACHE, clear=True), mock.patch.dict(sources._OQ_DELTA, clear=True),
                  mock.patch.dict(os.environ, {"TAIBE_LINEAGE_DIR": os.path.join(self.d, "lineage")})):
            p.start()
            self.addCleanup(p.stop)

    def pair(self, delta, token="tok-tb"):
        return (ProductCtx(os.path.join(self.d, f"hr-{delta}"), "hr-helper", "tok-hr", delta),
                ProductCtx(os.path.join(self.d, f"tb-{delta}"), "taibe", token, delta))

    def test_each_product_gets_its_answers_with_its_key(self):
        for delta in (True, False):
            with self.subTest(delta=delta):
                hr, tb = self.pair(delta)
                self.console.docs = {"items": [], "checks": []}
                self.console.add("d-1", "hr-helper", hr.now)
                self.console.add("taibe-d-1", "taibe", hr.now)
                for _ in range(2):  # the second pass: 304 or a delta — the lists of the products do not mix
                    sources.poll_queue(hr)
                    queue_products.poll_product_queue(tb)
                at = hr.now.isoformat()
                self.assertEqual(hr.events("owner.answer"), [(f"oq:answer:d-1:{at}", ["coord"])])
                self.assertEqual(tb.events("owner.answer"), [(f"oq:answer:taibe-d-1:{at}", ["coord"])])
                self.assertEqual([w["key"] for w in tb.state["role_watch"]], [f"oq:answer:taibe-d-1:{at}"])

    def test_the_first_poll_wakes_nobody_with_old_documents(self):
        _, tb = self.pair(True)
        now = tb.now
        self.console.add("taibe-d-old", "taibe", now - timedelta(hours=25))
        self.console.add("taibe-d-new", "taibe", now - timedelta(hours=23))
        self.console.add("taibe-i-old", "taibe", kind="inbox", inbox={"text": "СТОП, откатить", "urgency": "now"})
        queue_products.poll_product_queue(tb)
        self.assertEqual([to for _, to in tb.events("owner.answer")], [[], ["coord"]])
        self.assertEqual(tb.events("owner.stop"), [("oq:stop:taibe-i-old", [])])
        seed = [e for e in read_from(tb.journal.path, 0)[0] if e["key"].startswith("oq:seed:")]
        self.assertEqual([e["to"] for e in seed], [["coord"]])
        self.assertIn("записано 2 ", seed[0]["text"])
        self.console.add("taibe-i-new", "taibe", kind="inbox", inbox={"text": "СТОП", "urgency": "now"})
        self.console.add("taibe-d-late", "taibe", now - timedelta(hours=30))  # after the seed the age is not a filter
        queue_products.poll_product_queue(tb)
        self.assertEqual(tb.events("owner.stop")[1:], [("oq:stop:taibe-i-new", ["all"])])
        self.assertEqual(tb.events("owner.answer")[2][1], ["coord"])
        self.assertEqual(len([k for k, _ in tb.events("owner.inbox") if k.startswith("oq:seed:")]), 1)

    def test_a_wrong_key_is_a_source_error_not_an_empty_queue(self):
        _, tb = self.pair(True, token="tok-hr")  # the hr-helper key under the name of the taibe key
        self.console.add("d-1", "hr-helper", tb.now)
        with self.assertRaisesRegex(RuntimeError, "OQ_TOKEN_taibe видит hr-helper вместо taibe"):
            queue_products.poll_product_queue(tb)
        self.assertEqual(tb.events("owner.answer"), [])
        self.assertNotIn("seeded", tb.state.get("queue", {}))

    def test_a_key_lost_for_one_pass_does_not_stop_the_queue(self):
        for delta in (True, False):
            with self.subTest(delta=delta):
                _, tb = self.pair(delta)
                self.console.docs = {"items": [], "checks": []}
                self.console.add("d-1", "hr-helper", tb.now)
                self.console.add("taibe-d-1", "taibe", tb.now)
                queue_products.poll_product_queue(tb)
                tb.token = "tok-hr"
                with self.assertRaises(RuntimeError):
                    queue_products.poll_product_queue(tb)
                self.console.add("taibe-d-2", "taibe", tb.now)  # an answer while the key is lost
                tb.token = "tok-tb"
                queue_products.poll_product_queue(tb)
                self.assertEqual([k.split(":")[2] for k, _ in tb.events("owner.answer")], ["taibe-d-1", "taibe-d-2"])

    def test_a_fallback_to_the_default_key_sends_no_request(self):
        """No hr-helper changes in that pass: there is no alien document, but the cursor would pass the answer by."""
        ctx = nerve.Ctx(dict(CFG, slug="taibe"), self.d)
        ctx.token_name, ctx.state["seeded"] = "OQ_TOKEN_taibe", "x"
        with mock.patch.object(ctx, "_secret", side_effect=lambda n: "tok-hr" if n == "OQ_TOKEN" else ""), \
                mock.patch("sys.stderr"):
            for _ in range(2):  # the second time the key is already taken, as after sessions_feed in the same pass
                with self.assertRaisesRegex(RuntimeError, "нет ключа OQ_TOKEN_taibe"):
                    queue_products.poll_product_queue(ctx)
        self.assertEqual(self.console.seen, [])

    def test_a_new_product_waits_for_its_github_seed(self):
        _, tb = self.pair(True)
        del tb.state["seeded"]  # before it Ctx.deliver is false: every event is written to nobody
        self.console.add("taibe-d-1", "taibe", tb.now)
        queue_products.poll_product_queue(tb)
        self.assertEqual((self.console.seen, tb.state.get("queue")), ([], None))
        tb.state["seeded"] = "x"
        queue_products.poll_product_queue(tb)
        self.assertEqual([to for _, to in tb.events("owner.answer")], [["coord"]])


if __name__ == "__main__":
    unittest.main()
