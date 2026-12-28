"""ab-back fork checks: no default admin/admin, credentials from env, loopback default bind, JWT secret file.

The static checks use only the standard library. When the backend dependencies are installed (uv sync /
pip install -e .) the functional part boots the server on a free port and checks auth end to end.

Run: python3 -I infra/agent-bridge/ab-back/test_server.py
"""
import ast
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "server.py")


def read_source():
    with open(SERVER, encoding="utf-8") as fh:
        return fh.read()


def have_deps():
    try:
        import fastapi  # noqa: F401
        import uvicorn  # noqa: F401
        import sqlalchemy  # noqa: F401
        import httpx  # noqa: F401
        return True
    except Exception:
        return False


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def http(url, method="GET", data=None, headers=None, cookie=None):
    hdrs = dict(headers or {})
    if cookie:
        hdrs["Cookie"] = cookie
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, resp.headers, resp.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read().decode()


class StaticChecks(unittest.TestCase):
    def test_no_hardcoded_admin_default(self):
        src = read_source()
        tree = ast.parse(src)
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                for t in node.targets:
                    if isinstance(t, ast.Name) and t.id in ("DEFAULT_USERNAME", "DEFAULT_PASSWORD"):
                        self.fail(f"{t.id} is a hardcoded literal, must come from the environment")
        for line in src.splitlines():
            if "admin/admin" in line or "admin:admin" in line:
                self.fail(f"hardcoded admin/admin at: {line.strip()}")

    def test_credentials_and_jwt_file_from_env(self):
        src = read_source()
        self.assertIn('DEFAULT_USERNAME = require_env("AB_DEFAULT_USERNAME")', src)
        self.assertIn('DEFAULT_PASSWORD = require_env("AB_DEFAULT_PASSWORD")', src)
        self.assertIn("AB_BACK_JWT_SECRET_FILE", src)

    def test_default_bind_is_loopback(self):
        src = read_source()
        self.assertIn('os.environ.get("AB_BACK_HOST", "127.0.0.1")', src)
        self.assertNotIn('host="0.0.0.0"', src)

    @unittest.skipUnless(have_deps(), "ab-back dependencies not installed")
    def test_missing_credentials_fail_startup(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("AB_")}
        env["AB_BACK_DB_PATH"] = os.path.join(tempfile.mkdtemp(), "t.db")
        env["AB_BACK_PTY_URL"] = "http://127.0.0.1:8421"
        env["AB_BACK_PTY_WS_URL"] = "ws://127.0.0.1:8421"
        r = subprocess.run([sys.executable, "-c", "import server"], cwd=HERE, env=env, capture_output=True, text=True)
        if r.returncode == 0:
            self.fail("server imported without AB_DEFAULT_USERNAME/AB_DEFAULT_PASSWORD")
        self.assertIn("AB_DEFAULT_", r.stderr)


@unittest.skipUnless(have_deps(), "ab-back dependencies not installed")
class LiveServerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.secret = os.path.join(self.tmp, "jwt")
        with open(self.secret, "w", encoding="utf-8") as fh:
            fh.write("s" * 48)
        self.static = os.path.join(self.tmp, "front")
        os.makedirs(self.static)
        with open(os.path.join(self.static, "index.html"), "w", encoding="utf-8") as fh:
            fh.write('<!doctype html><html><body><div id="root"></div></body></html>')
        self.port = free_port()
        env = dict(os.environ)
        env.update({
            "AB_BACK_STATIC_DIR": self.static,
            "AB_BACK_DB_PATH": os.path.join(self.tmp, "ab.db"),
            "AB_BACK_PORT": str(self.port),
            "AB_BACK_PTY_URL": "http://127.0.0.1:8421",
            "AB_BACK_PTY_WS_URL": "ws://127.0.0.1:8421",
            "AB_DEFAULT_USERNAME": "owner",
            "AB_DEFAULT_PASSWORD": "not-the-default-password",
            "AB_BACK_JWT_SECRET_FILE": self.secret,
            "AB_ENV": "test",
        })
        self.proc = subprocess.Popen([sys.executable, SERVER], cwd=HERE, env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.base = f"http://127.0.0.1:{self.port}"
        deadline = time.time() + 20
        while time.time() < deadline:
            if self.proc.poll() is not None:
                self.fail("server exited: " + (self.proc.stdout.read() or b"").decode())
            try:
                code, _, _ = http(self.base + "/health")
                if code == 200:
                    return
            except Exception:
                time.sleep(0.2)
        self.fail("server did not start")

    def tearDown(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()

    def test_auth_flow(self):
        code, _, _ = http(self.base + "/api/agents")
        self.assertEqual(code, 401)

        code, _, _ = http(self.base + "/api/auth/login", "POST", {"username": "owner", "password": "wrong"})
        self.assertEqual(code, 401)

        code, headers, _ = http(self.base + "/api/auth/login", "POST",
                                {"username": "owner", "password": "not-the-default-password"})
        self.assertEqual(code, 200)
        cookie = headers.get("Set-Cookie", "").split(";")[0]
        self.assertTrue(cookie)

        code, _, body = http(self.base + "/api/auth/status", cookie=cookie)
        self.assertEqual(code, 200)
        self.assertTrue(json.loads(body)["authenticated"])

    def test_serves_built_frontend(self):
        code, _, body = http(self.base + "/")
        self.assertEqual(code, 200)
        self.assertIn("<div id=\"root\"", body)


if __name__ == "__main__":
    unittest.main()
