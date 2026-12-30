# -*- coding: utf-8 -*-
"""Тесты роя на синтетике: python3 -I -m unittest discover -s supertick-eval/swarm -p 'test_*.py'"""
import io
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import egress  # noqa: E402
import swarm  # noqa: E402

FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0" + ".c2lnbmF0dXJlX2Zha2VfMTIzNA"


class EgressTest(unittest.TestCase):
    def test_denied_paths(self):
        for p in ("/r/apps/backend/.env", "/r/.env.contabo", "/r/infra/certs/site.pem", "/home/u/.ssh/id_ed25519",
                  "/r/db_dump.sql", "/r/backup.sql.gz", "/r/infra/llm-gateway/.state/token", "/r/.mcp.json",
                  "/r/.claude/settings.local.json", "/u/.claude-mem/claude-mem.db"):
            self.assertTrue(egress.denied(p), p)
        for p in ("/r/apps/backend/src/main.ts", "/r/apps/backend/src/config/env.ts", "/r/docs/env.md",
                  "/r/supertick-eval/a.py"):
            self.assertIsNone(egress.denied(p), p)

    def test_masks_secrets_keeps_code(self):
        src = "\n".join([
            "const key = process.env.OPENAI_API_KEY",            # ссылка на env — не секрет
            "apiKey: string",                                     # тип — не секрет
            "API_KEY='sk-ant-abc123def456ghi789jkl'",
            "headers: { Authorization: `Bearer abcdefghijklmnop123456` }",
            "DATABASE_URL=postgresql://app:Sup3rS3cret@postgres:5432/hr",
            f"token={FAKE_JWT}",
            "ghp_" + "a" * 36,
            "Контакт: ivan.petrov@example.com, +375 (29) 123-45-67",
            "Карта: 4111 1111 1111 1111",
            "password: hunter2hunter2",
            "  password: string;",
            "db_password=s3cr3t",
        ])
        out, n = egress.mask(src)
        self.assertIn("process.env.OPENAI_API_KEY", out)
        self.assertIn("apiKey: string", out)
        for leak in ("sk-ant-abc", "abcdefghijklmnop123456", "Sup3rS3cret", "eyJhbGci", "ghp_aaaa", "ivan.petrov",
                     "123-45-67", "4111 1111", "hunter2", "s3cr3t"):
            self.assertNotIn(leak, out, leak)
        self.assertIn("password: string;", out)
        self.assertIn("postgresql://app:<пароль>@postgres:5432/hr", out)
        self.assertIn("Карта: <карта>", out)
        self.assertGreaterEqual(sum(n.values()), 9)

    def test_private_key_block(self):
        out, n = egress.mask("x\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\nBBBB\n-----END OPENSSH PRIVATE KEY-----\ny")
        self.assertEqual(out, "x\n<приватный ключ>\ny")
        self.assertEqual(n, {"private_key": 1})

    def test_timestamps_and_ids_survive(self):
        src = "2026-10-28 16:05:00 req 1234567890 sha 46b9f87e1 line 120"
        self.assertEqual(egress.mask(src)[0], src)


class SwarmTest(unittest.TestCase):
    def test_collect_refuses_secret_files_and_numbers_lines(self):
        with tempfile.TemporaryDirectory() as d:
            ok = os.path.join(d, "a.py")
            with open(ok, "w") as f:
                f.write("x = 1\ny = 2\n")
            env = os.path.join(d, ".env")
            with open(env, "w") as f:
                f.write("SECRET=1\n")
            blocks, refused = swarm.collect([ok, env, "-"], io.StringIO("лог\n"))
            self.assertEqual([b[2] for b in blocks], [2, 1])
            self.assertEqual(len(refused), 1)
            msgs, masks, cut = swarm.build("найди", blocks, 10_000)
            self.assertIn("1| x = 1", msgs[1]["content"])
            self.assertNotIn("SECRET", msgs[1]["content"])
            self.assertFalse(cut)

    def test_clip_keeps_head_and_tail(self):
        t, cut = swarm.clip("H" * 500 + "T" * 500, 100)
        self.assertTrue(cut)
        self.assertTrue(t.startswith("H" * 40) and t.endswith("T" * 60))

    def test_strip_think(self):
        self.assertEqual(swarm.strip_think("◁think▷долго думаю◁/think▷- ответ x.ts:1"), "- ответ x.ts:1")
        self.assertEqual(swarm.strip_think("<think>\nхм\n</think>\n\nок"), "ок")

    def test_check_refs(self):
        blocks = [("apps/backend/src/x.ts", "", 50), ("stdin", "", 10)]
        ans = "- падает в `apps/backend/src/x.ts:12`\n- и в x.ts:49-50\n- лог stdin:3\n- выдумка y.ts:5\n- x.ts:99"
        self.assertEqual(swarm.check_refs(ans, blocks), (5, 2))
        self.assertEqual(swarm.check_refs("ECONNREFUSED 127.0.0.1:5433", blocks), (0, 0), "IP:порт — не ссылка")


class LevelTest(unittest.TestCase):
    def test_confidential_defaults_to_local(self):
        self.assertEqual(swarm.effective_model("free", "public", False), "free")
        self.assertEqual(swarm.effective_model("free", "confidential", False), "local")
        self.assertEqual(swarm.effective_model("local/code", "confidential", False), "local/code")
        self.assertEqual(swarm.effective_model("free", "confidential", True), "free")
        with self.assertRaises(ValueError):
            swarm.effective_model("glm", "confidential", False)
        self.assertEqual(swarm.effective_model("glm", "confidential", True), "glm")

    def test_level_headers(self):
        self.assertEqual(swarm.level_headers("public", False), {})
        self.assertEqual(swarm.level_headers("confidential", False), {"X-Task-Level": "confidential"})
        self.assertEqual(swarm.level_headers("confidential", True),
                         {"X-Task-Level": "confidential", "X-Allow-Cloud": "1"})

    def test_confidential_keeps_direct_providers_off(self):
        called = {}

        def fake(model, m, t, headers=None):
            called["args"] = (model, headers)
            return "local", "local", 0.1

        orig_call = swarm.call
        swarm.call = fake
        try:
            self.assertEqual(swarm.call_free([{"role": "user", "content": "x"}], 5,
                                             headers={"X-Task-Level": "confidential"})[0], "local")
        finally:
            swarm.call = orig_call
        self.assertEqual(called["args"], ("free", {"X-Task-Level": "confidential"}))


class _Handler(BaseHTTPRequestHandler):
    seen = []

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        _Handler.seen.append((self.path, self.headers.get("authorization"), json.loads(self.rfile.read(n))))
        body = json.dumps({"model": "m-answer", "choices": [{"message": {"content": "<think>хм</think>ок"}}]}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class _EmptyHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        self.rfile.read(n)
        body = json.dumps({"model": "m", "choices": []}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class AuditHeadersTest(unittest.TestCase):
    def test_call_sends_task_and_masked_headers(self):
        seen = {}

        class H(BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("content-length") or 0)
                self.rfile.read(n)
                seen["task"] = self.headers.get("X-Task-Id")
                seen["masked"] = self.headers.get("X-Masked")
                body = json.dumps({"model": "m", "choices": [{"message": {"content": "ок"}}]}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        with tempfile.NamedTemporaryFile("w", delete=False) as tf:
            tf.write("tok\n")
            token_file = tf.name
        orig_url, orig_token = swarm.GW_URL, swarm.TOKEN_FILE
        swarm.GW_URL = f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
        swarm.TOKEN_FILE = token_file
        try:
            text, model, _ = swarm.call(
                "m", [{"role": "user", "content": "привет"}], 5,
                {"X-Task-Id": "IDEA-71", "X-Masked": "1"})
        finally:
            swarm.GW_URL, swarm.TOKEN_FILE = orig_url, orig_token
            os.unlink(token_file)
            server.shutdown()
            server.server_close()
        self.assertEqual(text, "ок")
        self.assertEqual(model, "m")
        self.assertEqual(seen, {"task": "IDEA-71", "masked": "1"})

    def test_audit_headers_are_ascii_for_russian_task(self):
        task = "Проверить выжимку «файл.py» — ключ sk-" + "a" * 20
        headers = swarm.audit_headers(task, ["token"])
        for value in headers.values():
            # http.client передаёт заголовки только в latin-1: кириллица в заголовке роняет вызов
            value.encode("latin-1")
        self.assertEqual(headers["X-Masked"], "1")
        decoded = urllib.parse.unquote(headers["X-Task-Id"])
        self.assertEqual(decoded, "Проверить выжимку «файл.py» — ключ <токен>")
        self.assertEqual(swarm.audit_headers("задача", {})["X-Masked"], "0")


class ProvidersTest(unittest.TestCase):
    def test_http_error_carries_code_and_body(self):
        class Failing(BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("content-length") or 0)
                self.rfile.read(n)
                body = b'{"error": "quota exceeded"}'
                self.send_response(429)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Failing)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            provider = {"id": "p", "key": "k", "url": f"http://127.0.0.1:{server.server_port}", "model": "m"}
            with self.assertRaises(RuntimeError) as err:
                swarm.providers.call(provider, [{"role": "user", "content": "x"}], 5)
            self.assertIn("p 429", str(err.exception))
            self.assertIn("quota exceeded", str(err.exception))
        finally:
            server.shutdown()
            server.server_close()

    def test_configured_reads_keys_and_overrides(self):
        env = {"GROQ_API_KEY": "g", "CEREBRAS_API_KEY": "c", "MISTRAL_MODEL": "m2"}
        ps = swarm.providers.configured(env)
        self.assertEqual([p["id"] for p in ps], ["groq", "cerebras"])
        self.assertEqual(ps[0]["model"], "llama-3.3-70b-versatile")
        cloud = swarm.providers.configured({"CLOUDFLARE_WORKERS_AI_TOKEN": "t", "CLOUDFLARE_ACCOUNT_ID": "acct"})
        self.assertEqual(cloud[0]["url"], "https://api.cloudflare.com/client/v4/accounts/acct/ai/v1")
        self.assertEqual(swarm.providers.configured({"CLOUDFLARE_WORKERS_AI_TOKEN": "t"}), [])
        self.assertEqual(swarm.providers.configured({"GROQ_API_KEY": "g", "GROQ_MODEL": "m1"})[0]["model"], "m1")

    def test_call_and_fallback(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}"
            bad = {"id": "bad", "key": "k0", "url": "http://127.0.0.1:1", "model": "x"}
            good = {"id": "good", "key": "k1", "url": url, "model": "m1"}
            msgs = [{"role": "user", "content": "привет"}]
            _Handler.seen = []
            orig = swarm.providers.configured
            swarm.providers.configured = lambda env=None: [bad, good]
            try:
                text, model, sec = swarm.call_free(msgs, 5)
            finally:
                swarm.providers.configured = orig
            self.assertEqual(text, "ок")
            self.assertEqual(model, "good:m-answer")
            self.assertEqual(_Handler.seen[0][0], "/chat/completions")
            self.assertEqual(_Handler.seen[0][1], "Bearer k1")
            self.assertEqual(_Handler.seen[0][2]["model"], "m1")
            # без провайдеров — прежний путь шлюза
            called = {}
            orig_call = swarm.call
            swarm.call = lambda model, m, t: (called.setdefault("model", model), "free", 0.1)
            swarm.providers.configured = lambda env=None: []
            try:
                self.assertEqual(swarm.call_free(msgs, 5), ("free", "free", 0.1))
            finally:
                swarm.call = orig_call
                swarm.providers.configured = orig
            self.assertEqual(called["model"], "free")

            # пустой ответ провайдера не останавливает перебор
            empty = ThreadingHTTPServer(("127.0.0.1", 0), _EmptyHandler)
            ethread = threading.Thread(target=empty.serve_forever, daemon=True)
            ethread.start()
            try:
                eurl = f"http://127.0.0.1:{empty.server_port}"
                blank = {"id": "blank", "key": "k", "url": eurl, "model": "m"}
                swarm.providers.configured = lambda env=None: [blank, good]
                self.assertEqual(swarm.call_free(msgs, 5)[0], "ок")
            finally:
                swarm.providers.configured = orig
                empty.shutdown()
                empty.server_close()
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
