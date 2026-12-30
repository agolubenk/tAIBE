#!/usr/bin/env python3
"""Тесты forge model: правила, бюджеты, прокси перед llm-gateway, аудит, ошибки."""
import hashlib
import json
import os
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import budget


class Clock:
    def __init__(self, now=1_800_000_000):
        self.now = now

    def __call__(self):
        return self.now


class Gateway:
    def __init__(self, status=200, body=None, content_type="application/json"):
        self.requests = []
        self.status = status
        self.content_type = content_type
        self.body = body if body is not None else json.dumps(
            {"id": "x", "choices": [], "usage": {"total_tokens": 7}}).encode()
        gw = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                data = self.rfile.read(length)
                gw.requests.append({"path": self.path, "headers": dict(self.headers), "body": data})
                self.send_response(gw.status)
                self.send_header("Content-Type", gw.content_type)
                self.send_header("Content-Length", str(len(gw.body)))
                self.end_headers()
                self.wfile.write(gw.body)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


ROLES = {
    "roles": {
        "executor": {"username": "forge-bot-executor", "projects": ["taibe/forge"],
                     "actions": ["api", "write_repository"]},
        "reviewer": {"username": "forge-bot-reviewer", "projects": ["taibe/forge"], "actions": ["api"]},
    }
}
RULES = {"defaults": {"requests_per_day": 2, "tokens_per_day": 10000}, "roles": {}}


def write_json(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    return path


class RulesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def test_load_rules(self):
        rules = budget.load_rules(write_json(os.path.join(self.tmp.name, "b.json"), RULES))
        self.assertEqual(rules["defaults"], {"requests_per_day": 2, "tokens_per_day": 10000})
        bad = [
            [],
            {},
            {"defaults": {"requests_per_day": 1}},
            {"defaults": {"requests_per_day": 0, "tokens_per_day": 1}},
            {"defaults": {"requests_per_day": 1.5, "tokens_per_day": 1}},
            {"defaults": {"requests_per_day": 1, "tokens_per_day": -1}},
            {"defaults": {"requests_per_day": 1, "tokens_per_day": 1}, "roles": {"": {"requests_per_day": 1}}},
            {"defaults": {"requests_per_day": 1, "tokens_per_day": 1}, "roles": {"x": {"bogus": 1}}},
            {"defaults": {"requests_per_day": 1, "tokens_per_day": 1}, "other": {}},
        ]
        for i, data in enumerate(bad):
            with self.assertRaises(ValueError):
                budget.load_rules(write_json(os.path.join(self.tmp.name, f"bad{i}.json"), data))
        path = os.path.join(self.tmp.name, "nan.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write('{"defaults": {"requests_per_day": 1, "tokens_per_day": NaN}}')
        with self.assertRaises(ValueError):
            budget.load_rules(path)


class BudgetServiceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.clock = Clock()
        self.svc = budget.BudgetService(os.path.join(self.tmp.name, "state"),
                                        budget.load_rules(write_json(os.path.join(self.tmp.name, "b.json"), RULES)),
                                        clock=self.clock)

    def tearDown(self):
        self.tmp.cleanup()

    def test_requests_per_day_and_retry_after(self):
        res = self.svc.reserve("executor", "SCO-1")
        self.assertEqual((res["requests"], res["remaining_requests"]), (1, 1))
        self.svc.reserve("executor", "SCO-2")
        with self.assertRaises(budget.BudgetExceeded) as ctx:
            self.svc.reserve("executor", "SCO-1")
        self.assertEqual(ctx.exception.scope, "requests_per_day")
        self.assertEqual(ctx.exception.retry_after, 86400 - (self.clock.now % 86400))
        self.svc.reserve("reviewer", "SCO-1")
        self.clock.now += 86400
        self.svc.reserve("executor", "SCO-1")

    def test_tokens_budget_and_usage(self):
        svc = budget.BudgetService(os.path.join(self.tmp.name, "state-t"),
                                   budget.load_rules(write_json(os.path.join(self.tmp.name, "bt.json"),
                                                                {"defaults": {"requests_per_day": 5,
                                                                              "tokens_per_day": 100},
                                                                 "roles": {}})), clock=self.clock)
        svc.reserve("executor", "SCO-1")
        svc.add_tokens("executor", "SCO-1", 60)
        svc.add_tokens("executor", "SCO-1", 40)
        usage = svc.usage("executor")
        self.assertEqual((usage["requests"], usage["tokens"]), (1, 100))
        with self.assertRaises(budget.BudgetExceeded) as ctx:
            svc.reserve("executor", "SCO-1", reserve_tokens=1)
        self.assertEqual(ctx.exception.scope, "tokens_per_day")
        with self.assertRaises(budget.BudgetExceeded):
            svc.reserve("executor", "SCO-1")
        svc.release("executor", "SCO-1", usage["day"], requests=1, tokens=100)
        self.assertEqual(svc.usage("executor")["requests"], 0)
        for bad in [-1, 1.5, "7", True, float("nan")]:
            with self.assertRaises(ValueError):
                self.svc.add_tokens("executor", "SCO-1", bad)
        with self.assertRaises(ValueError):
            self.svc.reserve("", "SCO-1")
        with self.assertRaises(ValueError):
            self.svc.reserve("executor", " ")

    def test_prune(self):
        self.svc.reserve("executor", "SCO-1")
        self.clock.now += 10 * 86400
        self.svc.reserve("executor", "SCO-1")
        self.assertEqual(self.svc.prune(keep_days=7), {"deleted": 1})
        self.assertEqual(self.svc.usage("executor")["requests"], 1)
        with self.assertRaises(ValueError):
            self.svc.prune(keep_days=0)


class ProxyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.roles_path = write_json(os.path.join(self.tmp.name, "roles.json"), ROLES)
        self.rules_path = write_json(os.path.join(self.tmp.name, "budget.json"), RULES)
        self.state = os.path.join(self.tmp.name, "state")
        self.clock = Clock()
        self.gw = Gateway()
        self.proxy = budget.ModelProxy(self.state, self.roles_path, self.rules_path, self.gw.url,
                                       "gw-secret", clock=self.clock)
        self.server = budget.make_server("127.0.0.1", 0, self.proxy)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.gw.close()
        self.tmp.cleanup()

    def _call(self, method, path, body=None, headers=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method=method,
                                     headers={"Content-Type": "application/json", **(headers or {})})
        def _parse(raw):
            try:
                return json.loads(raw) if raw else None
            except ValueError:
                return raw.decode(errors="replace")

        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                raw = r.read()
                return r.status, dict(r.headers), _parse(raw)
        except urllib.error.HTTPError as e:
            raw = e.read()
            return e.code, dict(e.headers), _parse(raw)

    def _token(self, role="executor"):
        token, meta = self.proxy.tokens.issue(role, "SCO-1")
        return token, meta

    def _chat(self, content="secret prompt"):
        return {"model": "glm-4.6", "messages": [{"role": "user", "content": content}]}

    def _audit_rows(self):
        conn = sqlite3.connect(os.path.join(self.state, "forge.db"))
        rows = conn.execute("SELECT action, record FROM audit").fetchall()
        conn.close()
        return [json.loads(r[1]) for r in rows if r[0] == "model.call"]

    def test_proxy_flow_hash_and_tokens(self):
        token, _ = self._token()
        auth = {"Authorization": f"Bearer {token}"}
        code, _, payload = self._call("POST", "/v1/chat/completions", self._chat(), auth)
        self.assertEqual(code, 200)
        self.assertEqual(payload["usage"]["total_tokens"], 7)
        self.assertEqual(len(self.gw.requests), 1)
        req = self.gw.requests[0]
        self.assertEqual(req["path"], "/v1/chat/completions")
        self.assertEqual(req["headers"]["Authorization"], "Bearer gw-secret")
        self.assertNotIn(token, json.dumps(req["headers"]))
        rows = self._audit_rows()
        self.assertEqual(len(rows), 1)
        expected = hashlib.sha256(json.dumps({"messages": self._chat()["messages"]}, sort_keys=True,
                                             separators=(",", ":"), ensure_ascii=True).encode()).hexdigest()
        self.assertEqual(rows[0]["prompt_hash"], expected)
        self.assertEqual(rows[0]["model"], "glm-4.6")
        self.assertEqual(rows[0]["session"], "SCO-1")
        self.assertEqual(rows[0]["bot"], "forge-bot-executor")
        self.assertEqual(rows[0]["source"], "model")
        self.assertEqual(rows[0]["outcome"], "chat")
        self.assertNotIn("secret prompt", json.dumps(rows))
        usage = self.proxy.budget.usage("executor")
        self.assertEqual((usage["requests"], usage["tokens"]), (1, 7))

    def test_second_request_exceeds_requests_budget(self):
        token, _ = self._token()
        auth = {"Authorization": f"Bearer {token}"}
        self.assertEqual(self._call("POST", "/v1/chat/completions", self._chat(), auth)[0], 200)
        self.gw.body = json.dumps({"usage": {"total_tokens": 300}}).encode()
        self.assertEqual(self._call("POST", "/v1/chat/completions", self._chat(), auth)[0], 200)
        code, headers, body = self._call("POST", "/v1/chat/completions", self._chat(), auth)
        self.assertEqual(code, 429)
        self.assertIn("Retry-After", headers)
        self.assertIn(body["scope"], ("requests_per_day", "tokens_per_day"))

    def test_auth_and_validation(self):
        token, _ = self._token()
        auth = {"Authorization": f"Bearer {token}"}
        self.assertEqual(self._call("POST", "/v1/chat/completions", self._chat(), {})[0], 401)
        self.assertEqual(self._call("POST", "/v1/chat/completions", self._chat(),
                                    {"Authorization": "Bearer nope"})[0], 401)
        self.assertEqual(self._call("POST", "/v1/chat/completions", {"model": "x"}, auth)[0], 400)
        self.assertEqual(self._call("POST", "/v1/chat/completions", {"messages": []}, auth)[0], 400)
        self.assertEqual(self._call("POST", "/v1/models", {}, auth)[0], 404)
        self.assertEqual(self._call("GET", "/health")[0], 200)
        self.assertEqual(self._call("GET", "/nope")[0], 404)
        self.assertEqual(self._call("DELETE", "/v1/chat/completions", None, auth)[0], 405)

    def test_streaming_counts_usage_from_final_chunk(self):
        token, _ = self._token()
        auth = {"Authorization": f"Bearer {token}"}
        self.gw.content_type = "text/event-stream"
        self.gw.body = b'data: {"choices":[]}\n\ndata: {"usage":{"total_tokens":5}}\n\ndata: [DONE]\n\n'
        code, headers, _ = self._call("POST", "/v1/chat/completions", self._chat(), auth)
        self.assertEqual(code, 200)
        self.assertEqual(self.proxy.budget.usage("executor")["tokens"], 5)

    def test_uppercase_content_type_counts_tokens(self):
        token, _ = self._token()
        auth = {"Authorization": f"Bearer {token}"}
        self.gw.content_type = "Application/JSON"
        code, _, _ = self._call("POST", "/v1/chat/completions", self._chat(), auth)
        self.assertEqual(code, 200)
        self.assertEqual(self.proxy.budget.usage("executor")["tokens"], 7)

    def test_token_budget_reserved_before_call(self):
        rules = write_json(os.path.join(self.tmp.name, "tokens.json"),
                           {"defaults": {"requests_per_day": 50, "tokens_per_day": 100}, "roles": {}})
        proxy = budget.ModelProxy(self.state, self.roles_path, rules, self.gw.url, "gw-secret",
                                  clock=self.clock)
        proxy.tokens = self.proxy.tokens
        server = budget.make_server("127.0.0.1", 0, proxy)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))
        token, _ = proxy.tokens.issue("reviewer", "SCO-T")
        auth = {"Authorization": f"Bearer {token}"}
        body = {"model": "glm", "messages": [{"role": "user", "content": "x"}], "max_tokens": 100}
        self.gw.body = json.dumps({"usage": {"total_tokens": 100}}).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=json.dumps(body).encode(),
                                     method="POST", headers={"Content-Type": "application/json", **auth})
        with urllib.request.urlopen(req, timeout=5) as r:
            self.assertEqual(r.status, 200)
        try:
            urllib.request.urlopen(req, timeout=5)
            self.fail("second request should be over the token budget")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 429)
            self.assertEqual(json.loads(e.read().decode())["scope"], "tokens_per_day")

    def test_concurrent_requests_do_not_overshoot_tokens(self):
        import concurrent.futures
        rules = write_json(os.path.join(self.tmp.name, "tokens2.json"),
                           {"defaults": {"requests_per_day": 50, "tokens_per_day": 100}, "roles": {}})
        proxy = budget.ModelProxy(self.state, self.roles_path, rules, self.gw.url, "gw-secret",
                                  clock=self.clock)
        self.gw.body = json.dumps({"usage": {"total_tokens": 100}}).encode()
        proxy.tokens.issue("executor", "SCO-C")
        meta = proxy.tokens.validate(proxy.tokens.issue("executor", "SCO-C2")[0])

        def call(i):
            try:
                res = proxy.budget.reserve(meta["role"], f"S{i}", 100)
                proxy.budget.add_tokens(meta["role"], f"S{i}", 100, day=res["day"], reserved=100)
                return True
            except budget.BudgetExceeded:
                return False

        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            results = list(pool.map(call, range(5)))
        self.assertEqual(sum(results), 1)

    def test_surrogate_prompt_is_handled_without_leak(self):
        token, _ = self._token()
        auth = {"Authorization": f"Bearer {token}"}
        weird = {"model": "glm", "messages": [{"role": "user", "content": "\ud800 SECRET"}]}
        code, _, _ = self._call("POST", "/v1/chat/completions", weird, auth)
        self.assertEqual(code, 200)
        rows = self._audit_rows()
        self.assertEqual(len(rows[-1]["prompt_hash"]), 64)
        self.assertNotIn("SECRET", json.dumps(rows))

    def test_gateway_errors_and_audit_failure(self):
        token, _ = self._token()
        auth = {"Authorization": f"Bearer {token}"}
        self.gw.status = 500
        self.gw.body = b'{"error": "boom"}'
        code, _, payload = self._call("POST", "/v1/chat/completions",
                                      {**self._chat(), "max_tokens": 1000}, auth)
        self.assertEqual(code, 500)
        self.assertEqual(payload, {"error": "boom"})
        usage = self.proxy.budget.usage("executor")
        self.assertEqual((usage["requests"], usage["tokens"]), (1, 0))
        dead = budget.ModelProxy(self.state, self.roles_path, self.rules_path, "http://127.0.0.1:1", "")
        status, _, _ = dead.forward("/v1/chat/completions", b"{}", "application/json")
        self.assertEqual(status, 502)
        original = self.proxy.audit.record

        def broken(*args, **kwargs):
            raise RuntimeError("audit down")

        self.proxy.audit.record = broken
        before = len(self.gw.requests)
        usage_before = self.proxy.budget.usage("executor")
        code, _, payload = self._call("POST", "/v1/chat/completions", self._chat(), auth)
        self.assertEqual(code, 503)
        self.assertEqual(len(self.gw.requests), before)
        self.assertEqual(self.proxy.budget.usage("executor")["requests"], usage_before["requests"])
        self.proxy.audit.record = original


class ExampleConfigTest(unittest.TestCase):
    def test_example_rules_load(self):
        here = os.path.dirname(os.path.abspath(__file__))
        rules = budget.load_rules(os.path.join(here, "budget.example.json"))
        self.assertIn("executor", rules["roles"])
        self.assertGreater(rules["defaults"]["tokens_per_day"], 0)


if __name__ == "__main__":
    unittest.main()
