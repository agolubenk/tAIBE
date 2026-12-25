"""claude-mem-watchdog: health check and one restart on failure, without the real worker."""
import importlib.util
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "claude-mem-watchdog.py")


def load_module():
    spec = importlib.util.spec_from_file_location("claude_mem_watchdog", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        code = 200 if self.path == "/api/health" else 404
        self.send_response(code)
        self.end_headers()
        self.wfile.write(b'{"status":"ok"}' if code == 200 else b"not found")

    def log_message(self, *args):
        pass


class Watchdog(unittest.TestCase):
    def setUp(self):
        self.mod = load_module()
        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_healthy_url_is_ok(self):
        self.assertTrue(self.mod.healthy(f"http://127.0.0.1:{self.port}"))
        self.assertFalse(self.mod.healthy(f"http://127.0.0.1:{self.port}/nope"))

    def test_check_and_heal_does_not_restart_when_healthy(self):
        calls = []
        state = self.mod.check_and_heal(
            f"http://127.0.0.1:{self.port}", restart_fn=lambda _: calls.append(1) or True
        )
        self.assertEqual(state, "ok")
        self.assertEqual(calls, [])

    def test_check_and_heal_restarts_when_down(self):
        calls = []

        def restart(_):
            calls.append(1)
            return True

        state = self.mod.check_and_heal(
            f"http://127.0.0.1:{self.port}/down", restart_fn=restart
        )
        self.assertEqual(state, "down")
        self.assertEqual(calls, [1])

    def test_once_returns_one_when_down(self):
        rc = self.mod.main(["--once", "--url", f"http://127.0.0.1:{self.port}/down", "--launcher", "/nonexistent"])
        self.assertEqual(rc, 1)

    def test_once_returns_zero_when_healthy(self):
        rc = self.mod.main(["--once", "--url", f"http://127.0.0.1:{self.port}"])
        self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
