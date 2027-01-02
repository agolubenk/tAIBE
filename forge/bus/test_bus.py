#!/usr/bin/env python3
"""Тесты forge bus: нормализация, дедуп, маршрутизация, доставка/ретраи/DLQ, аудит, gate."""
import contextlib
import hashlib
import hmac
import io
import json
import os
import re
import sqlite3
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import bus as bus_mod

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "gate"))
import gate  # noqa: E402


class Clock:
    def __init__(self, now=1_800_000_000):
        self.now = now

    def __call__(self):
        return self.now


def issue_payload(action="open", project="taibe/forge", iid=7, user="forge-bot-executor"):
    return {"object_kind": "issue", "project": {"path_with_namespace": project},
            "object_attributes": {"action": action, "iid": iid}, "user": {"username": user}}


def mr_payload():
    return {"object_kind": "merge_request", "project": {"path_with_namespace": "taibe/forge"},
            "object_attributes": {"action": "open", "iid": 11}, "user": {"username": "forge-bot-executor"}}


def pipeline_payload():
    return {"object_kind": "pipeline", "project": {"path_with_namespace": "taibe/forge"},
            "object_attributes": {"status": "success", "id": 33}, "user": {"username": "forge-bot-ci"}}


def note_payload():
    return {"object_kind": "note", "project": {"path_with_namespace": "taibe/forge"},
            "object_attributes": {"note": "lgtm"}, "merge_request": {"iid": 11},
            "user": {"username": "forge-bot-reviewer"}}


class Sink:
    """Локальный HTTP-приёмник подписчика: считает запросы, отдаёт заданные коды."""

    def __init__(self, codes=None):
        self.requests = []
        self.codes = list(codes or [200])
        sink = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                code = sink.codes.pop(0) if len(sink.codes) > 1 else sink.codes[0]
                sink.requests.append({"path": self.path, "headers": dict(self.headers), "body": body,
                                      "code": code})
                self.send_response(code)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/events"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class NormalizeTest(unittest.TestCase):
    def test_kinds_and_fields(self):
        self.assertEqual(bus_mod.normalize_event(issue_payload()),
                         {"kind": "issue", "action": "open", "project": "taibe/forge", "iid": 7,
                          "user": "forge-bot-executor"})
        self.assertEqual(bus_mod.normalize_event(mr_payload())["kind"], "merge_request")
        pipeline = bus_mod.normalize_event(pipeline_payload())
        self.assertEqual((pipeline["kind"], pipeline["action"], pipeline["iid"]), ("pipeline", "success", None))
        note = bus_mod.normalize_event(note_payload())
        self.assertEqual((note["kind"], note["iid"]), ("comment", 11))
        push = bus_mod.normalize_event({"object_kind": "push", "project": {"path_with_namespace": "taibe/forge"},
                                        "user_username": "agolubenk"})
        self.assertEqual((push["kind"], push["user"]), ("push", "agolubenk"))

    def test_bad_payloads(self):
        for payload in [
            "not a dict",
            {"object_kind": "unknown", "project": {"path_with_namespace": "taibe/forge"}},
            {"object_kind": "issue"},
            {"project": {"path_with_namespace": "taibe/forge"}},
        ]:
            with self.assertRaises(ValueError):
                bus_mod.normalize_event(payload)


class SubscribersTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def _write(self, data):
        path = os.path.join(self.tmp.name, "subs.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f)
        return path

    def test_load_and_secret_env(self):
        path = self._write({"subscribers": [
            {"name": "dispatcher", "url": "http://127.0.0.1:9/events", "kinds": ["issue"],
             "project": "taibe/forge", "secret_env": "SUB_SECRET"},
            {"name": "all", "url": "https://example.test/h", "kinds": ["pipeline"], "project": "*"},
        ]})
        subs = bus_mod.load_subscribers(path, env={"SUB_SECRET": "s3cr3t"})
        self.assertEqual([s.name for s in subs], ["dispatcher", "all"])
        self.assertEqual(subs[0].secret, "s3cr3t")
        self.assertEqual(subs[1].secret, "")
        with self.assertRaises(ValueError):
            bus_mod.load_subscribers(path, env={})

    def test_load_auth_env(self):
        path = self._write({"subscribers": [
            {"name": "policy", "url": "http://127.0.0.1:8092/events", "kinds": ["merge_request"],
             "project": "*", "auth_env": "POLICY_TOKEN"},
        ]})
        subs = bus_mod.load_subscribers(path, env={"POLICY_TOKEN": "ptok"})
        self.assertEqual(subs[0].auth, "ptok")
        self.assertEqual(subs[0].secret, "")
        with self.assertRaises(ValueError):
            bus_mod.load_subscribers(path, env={})
        for bad in ("", 5):
            bad_path = self._write({"subscribers": [
                {"name": "policy", "url": "http://127.0.0.1:8092/events", "kinds": ["issue"],
                 "auth_env": bad}]})
            with self.assertRaises(ValueError):
                bus_mod.load_subscribers(bad_path, env={"POLICY_TOKEN": "ptok"})

    def test_rejects_bad_config(self):
        bad = [
            {},
            {"subscribers": []},
            {"subscribers": [{"name": "a b", "url": "http://x/", "kinds": ["issue"]}]},
            {"subscribers": [{"name": "a", "url": "ftp://x/", "kinds": ["issue"]}]},
            {"subscribers": [{"name": "a", "url": "http://x/", "kinds": ["nope"]}]},
            {"subscribers": [{"name": "a", "url": "http://x/", "kinds": ["issue"]},
                             {"name": "a", "url": "http://x/", "kinds": ["issue"]}]},
            {"subscribers": [{"name": "a", "url": "http://x/", "kinds": ["issue"], "project": ""}]},
        ]
        for data in bad:
            with self.assertRaises(ValueError):
                bus_mod.load_subscribers(self._write(data), env={})


class BusTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = os.path.join(self.tmp.name, "state")
        self.clock = Clock()
        self.sink = Sink()
        self.sink_issue = Sink()
        self.subs = [
            bus_mod.Subscriber("issues", self.sink_issue.url, ("issue", "merge_request"), "taibe/forge", "topsecret"),
            bus_mod.Subscriber("all-pipe", self.sink.url, ("pipeline", "comment"), "*"),
        ]
        self.bus = bus_mod.Bus(self.state, self.subs, clock=self.clock)

    def tearDown(self):
        self.sink.close()
        self.sink_issue.close()
        self.tmp.cleanup()

    def test_publish_dedup_and_routing(self):
        first = self.bus.publish(issue_payload(), delivery_id="uuid-1")
        self.assertFalse(first["duplicate"])
        self.assertEqual(first["deliveries"], 1)
        again = self.bus.publish(issue_payload(), delivery_id="uuid-1")
        self.assertTrue(again["duplicate"])
        self.assertEqual(again["event"]["id"], first["event"]["id"])
        self.assertEqual(again["deliveries"], 0)
        other = self.bus.publish(issue_payload(project="other/repo"), delivery_id="uuid-2")
        self.assertEqual(other["deliveries"], 0)
        pipe = self.bus.publish(pipeline_payload(), delivery_id="uuid-3")
        self.assertEqual(pipe["deliveries"], 1)
        self.assertEqual(self.bus.stats(), {"events": 3, "pending": 2, "delivered": 0, "dead": 0})
        self.assertEqual(len(self.bus.deliveries(first["event"]["id"])), 1)
        self.assertEqual(self.bus.deliveries(first["event"]["id"])[0]["subscriber"], "issues")
        with self.assertRaises(ValueError):
            self.bus.publish({"object_kind": "unknown"})
        with self.assertRaises(ValueError):
            self.bus.publish(issue_payload(), delivery_id="")

    def test_delivery_signature_and_payload(self):
        published = self.bus.publish(issue_payload(), delivery_id="uuid-deliver")
        result = self.bus.run_due()
        self.assertEqual(result, {"delivered": 1, "retried": 0, "dead": 0})
        self.assertEqual(len(self.sink_issue.requests), 1)
        req = self.sink_issue.requests[0]
        body = req["body"]
        ts = req["headers"]["X-Forge-Timestamp"]
        expected = hmac.new(b"topsecret", f"{ts}.".encode("utf-8") + body, hashlib.sha256).hexdigest()
        self.assertEqual(req["headers"]["X-Forge-Signature"], f"sha256={expected}")
        self.assertEqual(req["headers"]["X-Forge-Event"], "uuid-deliver")
        self.assertEqual(req["headers"]["X-Forge-Kind"], "issue")
        data = json.loads(body.decode())
        self.assertEqual(data["delivery_id"], "uuid-deliver")
        self.assertEqual(data["event"]["id"], published["event"]["id"])
        self.assertEqual(data["payload"]["object_kind"], "issue")
        self.assertEqual(self.bus.stats(), {"events": 1, "pending": 0, "delivered": 1, "dead": 0})
        self.assertEqual(self.bus.run_due(), {"delivered": 0, "retried": 0, "dead": 0})

    def test_retry_then_deliver(self):
        self.sink_issue.codes = [500, 500, 200]
        self.bus.publish(issue_payload(), delivery_id="uuid-retry")
        first = self.bus.run_due()
        self.assertEqual(first, {"delivered": 0, "retried": 1, "dead": 0})
        self.assertEqual(len(self.sink_issue.requests), 1)
        self.assertEqual(self.bus.run_due(), {"delivered": 0, "retried": 0, "dead": 0})
        self.clock.now += 30
        self.assertEqual(self.bus.run_due(), {"delivered": 0, "retried": 1, "dead": 0})
        self.clock.now += 60
        self.assertEqual(self.bus.run_due(), {"delivered": 1, "retried": 0, "dead": 0})
        self.assertEqual(len(self.sink_issue.requests), 3)
        self.assertEqual(self.sink_issue.requests[-1]["headers"]["X-Forge-Attempt"], "3")

    def test_dead_letter_and_requeue(self):
        self.sink_issue.codes = [503]
        small = bus_mod.Bus(self.state, self.subs, clock=self.clock, max_attempts=3, retry_base=10)
        small.publish(issue_payload(), delivery_id="uuid-dead")
        for _ in range(3):
            small.run_due()
            self.clock.now += 1000
        self.assertEqual(small.stats()["dead"], 1)
        self.assertEqual(len(self.sink_issue.requests), 3)
        self.assertEqual(small.retry_dead(), 1)
        self.assertEqual(small.stats()["pending"], 1)
        self.sink_issue.codes = [200]
        self.assertEqual(small.run_due(), {"delivered": 1, "retried": 0, "dead": 0})

    def test_concurrent_runners_do_not_double_deliver(self):
        self.bus.publish(issue_payload(), delivery_id="uuid-claim")
        other = bus_mod.Bus(self.state, self.subs, clock=self.clock)
        results = []
        lock = threading.Lock()

        def runner(b):
            out = b.run_due()
            with lock:
                results.append(out)

        threads = [threading.Thread(target=runner, args=(b,)) for b in (self.bus, other)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(self.sink_issue.requests), 1)
        self.assertEqual(sum(r["delivered"] for r in results), 1)
        self.assertEqual(self.bus.stats()["delivered"], 1)

    def test_stale_inflight_is_reclaimed(self):
        self.bus.publish(issue_payload(), delivery_id="uuid-stale")
        conn = sqlite3.connect(os.path.join(self.state, "forge.db"))
        conn.execute("UPDATE bus_deliveries SET status='inflight', claimed_at=? WHERE event_id=1",
                     (self.clock.now - 1000,))
        conn.commit()
        conn.close()
        self.assertEqual(self.bus.run_due(), {"delivered": 1, "retried": 0, "dead": 0})

    def test_prune_removes_old_events(self):
        self.bus.publish(issue_payload(), delivery_id="uuid-old")
        self.bus.run_due()
        self.clock.now += 10 * 86400
        self.bus.publish(issue_payload(iid=8), delivery_id="uuid-new")
        self.assertEqual(self.bus.prune(self.clock.now - 86400), {"events": 1, "deliveries": 1})
        self.assertEqual(self.bus.stats()["events"], 1)
        self.assertEqual(self.bus.stats()["pending"], 1)

    def test_prune_keeps_events_with_undelivered_rows(self):
        self.bus.publish(issue_payload(), delivery_id="uuid-pending")
        self.clock.now += 10 * 86400
        self.assertEqual(self.bus.prune(self.clock.now - 86400), {"events": 0, "deliveries": 0})
        self.assertEqual(self.bus.stats(), {"events": 1, "pending": 1, "delivered": 0, "dead": 0})

    def test_stale_worker_finish_does_not_overwrite_new_claim(self):
        self.bus.publish(issue_payload(), delivery_id="uuid-claim")
        conn = sqlite3.connect(os.path.join(self.state, "forge.db"))
        did = conn.execute("SELECT id FROM bus_deliveries").fetchone()[0]
        conn.execute("UPDATE bus_deliveries SET status='inflight', claimed_at=?, attempts=1 WHERE id=?",
                     (self.clock.now, did))
        conn.commit()
        conn.close()
        self.bus._finish(did, (self.clock.now - 1000, 1), "delivered", self.clock.now, None)
        self.assertEqual(self.bus.stats()["delivered"], 0)
        self.assertEqual(self.bus.stats()["pending"], 1)
        self.bus._finish(did, (self.clock.now, 1), "delivered", self.clock.now, None)
        self.assertEqual(self.bus.stats()["delivered"], 1)

    def test_unreachable_subscriber_goes_dead(self):
        sub = [bus_mod.Subscriber("down", "http://127.0.0.1:1/events", ("push",), "*")]
        small = bus_mod.Bus(self.state, sub, clock=self.clock, max_attempts=2, retry_base=1, timeout=1)
        small.publish({"object_kind": "push", "project": {"path_with_namespace": "taibe/forge"}},
                      delivery_id="uuid-down")
        small.run_due()
        self.clock.now += 5
        small.run_due()
        self.assertEqual(small.stats()["dead"], 1)

    def test_delivery_sends_bearer_from_auth_env(self):
        auth_sink = Sink()
        try:
            subs = [bus_mod.Subscriber("policy", auth_sink.url, ("merge_request",), "*", "", "ptok")]
            small = bus_mod.Bus(self.state, subs, clock=self.clock)
            small.publish(mr_payload(), delivery_id="uuid-auth")
            self.assertEqual(small.run_due(), {"delivered": 1, "retried": 0, "dead": 0})
            headers = auth_sink.requests[0]["headers"]
            self.assertEqual(headers.get("Authorization"), "Bearer ptok")
            self.assertNotIn("X-Forge-Signature", headers)
            for name in os.listdir(self.state):
                with open(os.path.join(self.state, name), "rb") as f:
                    self.assertNotIn(b"ptok", f.read())
        finally:
            auth_sink.close()

    def test_audit_event_written_to_shared_journal(self):
        self.bus.publish(issue_payload(), delivery_id="uuid-audit")
        conn = sqlite3.connect(os.path.join(self.state, "forge.db"))
        rows = conn.execute("SELECT action, record FROM audit").fetchall()
        conn.close()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][0], "event.received")
        record = json.loads(rows[0][1])
        self.assertEqual(record["source"], "bus")
        self.assertEqual(record["task"], "taibe/forge#7")
        self.assertEqual(record["outcome"], "issue:open")


class GateBusTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.sink = Sink()
        self.bus = bus_mod.Bus(os.path.join(self.tmp.name, "state"), [
            bus_mod.Subscriber("sink", self.sink.url, ("issue",), "*"),
        ])
        self.journal = gate.Journal(os.path.join(self.tmp.name, "events.jsonl"))
        self.server = gate.make_server("127.0.0.1", 0, self.journal, "hook-secret", self.bus)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.sink.close()
        self.tmp.cleanup()

    def _post(self, body, headers=None):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/webhook", data=json.dumps(body).encode(),
                                     method="POST",
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode())

    def test_gate_publishes_and_dedupes_by_event_uuid(self):
        headers = {"X-Gitlab-Token": "hook-secret", "X-Gitlab-Event-UUID": "evt-1"}
        code, body = self._post(issue_payload(), headers)
        self.assertEqual(code, 202)
        self.assertEqual(body["bus"], {"event_id": 1, "duplicate": False, "deliveries": 1})
        code, body = self._post(issue_payload(), headers)
        self.assertEqual(code, 202)
        self.assertTrue(body["bus"]["duplicate"])
        code, body = self._post({"object_kind": "unknown", "project": {"path_with_namespace": "x/y"}}, headers)
        self.assertEqual(code, 400)
        code, body = self._post(issue_payload())
        self.assertEqual(code, 401)
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health", timeout=5) as r:
            health = json.loads(r.read().decode())
        self.assertEqual(health["events"], 2)
        self.assertEqual(health["bus"]["events"], 1)
        self.assertTrue(health["webhook_secret"])
        self.assertEqual(self.bus.run_due(), {"delivered": 1, "retried": 0, "dead": 0})

    def test_gate_rejects_without_configured_secret_and_bad_field_types(self):
        open_server = gate.make_server("127.0.0.1", 0, self.journal, "")
        port = open_server.server_address[1]
        thread = threading.Thread(target=open_server.serve_forever, daemon=True)
        thread.start()
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{port}/webhook", data=b"{}", method="POST",
                                         headers={"Content-Type": "application/json"})
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req, timeout=5)
            self.assertEqual(ctx.exception.code, 503)
        finally:
            open_server.shutdown()
            open_server.server_close()
        weird = {"object_kind": "issue", "project": {"path_with_namespace": "taibe/forge"},
                 "user": "not-a-dict", "object_attributes": "oops"}
        code, body = self._post(weird, {"X-Gitlab-Token": "hook-secret"})
        self.assertEqual(code, 202)
        self.assertEqual(body["event"]["user"], "")
        code, _ = self._post({"object_kind": ["issue"], "project": {"path_with_namespace": "x/y"}},
                             {"X-Gitlab-Token": "hook-secret"})
        self.assertEqual(code, 400)
        code, _ = self._post({"object_kind": "issue"}, {"X-Gitlab-Token": "hook-secret"})
        self.assertEqual(code, 400)


class ExampleSubscribersTest(unittest.TestCase):
    def test_example_subscribers_load_and_secrets_are_documented(self):
        here = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(here, "subscribers.example.json")
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
        secret_envs = {spec["secret_env"] for spec in raw["subscribers"] if spec.get("secret_env")}
        auth_envs = {spec["auth_env"] for spec in raw["subscribers"] if spec.get("auth_env")}
        self.assertTrue(secret_envs)
        self.assertTrue(auth_envs)
        subs = bus_mod.load_subscribers(path, {name: "s3cret" for name in secret_envs | auth_envs})
        self.assertEqual(len(subs), len(raw["subscribers"]))
        root = os.path.dirname(here)
        with open(os.path.join(root, ".env.example"), encoding="utf-8") as f:
            env_example = f.read()
        with open(os.path.join(root, "compose.layer.yml"), encoding="utf-8") as f:
            compose = f.read()
        for name in secret_envs | auth_envs:
            self.assertIn(f"{name}=", env_example)
            self.assertIn(name, compose)

    def test_example_subscribers_point_at_layer_services(self):
        here = os.path.dirname(os.path.abspath(__file__))
        root = os.path.dirname(here)
        with open(os.path.join(here, "subscribers.example.json"), encoding="utf-8") as f:
            raw = json.load(f)
        with open(os.path.join(root, "compose.layer.yml"), encoding="utf-8") as f:
            compose = f.read()
        for spec in raw["subscribers"]:
            match = re.fullmatch(r"http://([a-z0-9-]+):(\d+)(/\S*)", spec["url"])
            self.assertIsNotNone(match, spec["url"])
            host, port, route = match.groups()
            self.assertIn(f"container_name: forge-{host}", compose)
            self.assertIn(f'--port", "{port}"', compose)
            with open(os.path.join(root, host, "server.py"), encoding="utf-8") as f:
                server = f.read()
            self.assertIn(f'["{route.strip("/")}"]', server)


class CliTest(unittest.TestCase):
    def test_corrupt_state_db_is_clean_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, "forge.db"), "w", encoding="utf-8") as f:
                f.write("garbage")
            subs = os.path.join(tmp, "subs.json")
            with open(subs, "w", encoding="utf-8") as f:
                json.dump({"subscribers": [{"name": "policy", "url": "http://127.0.0.1:9/events",
                                            "kinds": ["merge_request"]}]}, f)
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = bus_mod.main(["--state", tmp, "--subscribers", subs, "stats"])
            self.assertEqual(code, 2)
            self.assertIn("forge bus:", err.getvalue())
            self.assertNotIn("Traceback", err.getvalue())


if __name__ == "__main__":
    unittest.main()
