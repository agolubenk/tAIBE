#!/usr/bin/env python3
"""End-to-end check of variant A on the Mac (real headroom from uv, real glm-proxy, a stub upstream; no Z.AI calls).

Starts on free ports: a stub upstream (answers JSON or SSE, records auth and body), glm-proxy (node) with a temporary
key file, headroom with the extension zai_window (temporary site dir with a dist-info: no build tool) and the stub
quota script. Checks:
  1. GLM turn: placeholder + x-headroom-* -> the stub gets the real key, the same body, no x-headroom-* headers;
     a streaming answer reaches the client whole.
  2. count_tokens with the placeholder -> glm-proxy (the stub), not api.anthropic.com.
  3. Unknown placeholder -> 401 from glm-proxy, nothing reaches the stub. Origin not allowed -> 400.
  4. /stats has zai_quota from the quota script; the Anthropic tracker never saw a token.
  5. /dashboard has both windows; /zai-window/route lists the glm-proxy origin.
Run: python3 -I infra/headroom/zai_window/e2e_zai_window.py   (exit 0 = all checks passed; about 10 s)
"""
import hashlib
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
HEADROOM = Path.home() / ".local/bin/headroom"
KEY = "e2e-real-zai-key"
SEEN = []


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Stub(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers.get("content-length") or 0))
        SEEN.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
        if b'"stream": true' in body or b'"stream":true' in body:
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            for ev in (b"event: message_start\ndata: {}\n\n", b"event: message_stop\ndata: {}\n\n"):
                self.wfile.write(ev)
                self.wfile.flush()
                time.sleep(0.05)
            return
        out = json.dumps({"type": "message", "input_tokens": 3, "content": [{"type": "text", "text": "ok"}]}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


def req(url, data=None, headers=None):
    r = urllib.request.Request(url, data=data, headers=headers or {}, method="POST" if data is not None else "GET")
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def wait_up(url, seconds=60):
    for _ in range(seconds * 4):
        try:
            urllib.request.urlopen(url, timeout=1)
            return True
        except (OSError, ValueError):
            time.sleep(0.25)
    return False


def main() -> int:
    if not HEADROOM.exists():
        print(f"skip: no {HEADROOM}")
        return 0
    fails, procs = [], []

    def check(name, ok, detail=""):
        print(f"{'ok  ' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail and not ok else ""))
        if not ok:
            fails.append(name)

    with tempfile.TemporaryDirectory() as d:
        d = Path(d)
        stub = ThreadingHTTPServer(("127.0.0.1", free_port()), Stub)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        (d / "k.env").write_text(f'ZAI_API_KEY="{KEY}"\n')
        quota = d / "quota.py"
        quota.write_text("import json,time;print(json.dumps({'level':'e2e','peak':False,'at':time.time(),"
                         "'h5':{'used':1,'total':10,'left':9,'pct':10,'reset':time.time()+600},"
                         "'week':{'used':5,'total':10,'left':5,'pct':50,'reset':None}}))\n")
        site = d / "site"
        dist = site / "headroom_zai_window-0.1.0.dist-info"
        dist.mkdir(parents=True)
        (dist / "METADATA").write_text("Metadata-Version: 2.1\nName: headroom-zai-window\nVersion: 0.1.0\n")
        (dist / "entry_points.txt").write_text("[headroom.proxy_extension]\nzai_window = headroom_zai_window:install\n")
        (site / "headroom_zai_window").symlink_to(HERE / "headroom_zai_window")
        gp, hp = free_port(), free_port()
        glm = f"http://127.0.0.1:{gp}"
        procs.append(subprocess.Popen(["node", str(ROOT / "infra/glm-proxy/server.mjs")], stdout=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL, env={**os.environ, "GLM_PROXY_PORT": str(gp),
                                      "GLM_PROXY_UPSTREAM": f"http://127.0.0.1:{stub.server_port}",
                                      "GLM_PROXY_KEY_SOURCES": f"{d / 'k.env'}#ZAI_API_KEY"}))
        env = {"HOME": str(Path.home()), "PATH": "/usr/bin:/bin:/opt/homebrew/bin", "PYTHONPATH": str(site),
               "HEADROOM_WORKSPACE_DIR": str(d / "ws"), "HEADROOM_TELEMETRY": "off", "HEADROOM_BEACON": "off",
               "HF_HUB_OFFLINE": "1", "TIKTOKEN_CACHE_DIR": str(Path.home() / ".headroom/tiktoken-cache"),
               "HEADROOM_ALLOWED_BASE_URLS": f"{glm},api.z.ai", "HEADROOM_PROXY_EXTENSIONS": "zai_window",
               "HEADROOM_ZAI_QUOTA_SCRIPT": str(quota), "HEADROOM_ZAI_POLL_S": "300", "HEADROOM_ZAI_GLM_PROXY": glm}
        procs.append(subprocess.Popen([str(HEADROOM), "proxy", "--host", "127.0.0.1", "--port", str(hp), "--mode",
                                       "cache", "--backend", "anthropic", "--no-telemetry", "--no-http2", "--no-cache"],
                                      env=env, stdout=subprocess.DEVNULL, stderr=(d / "headroom.log").open("w"),
                                      start_new_session=True))
        hr = f"http://127.0.0.1:{hp}"
        try:
            if not (wait_up(f"{glm}/healthz") and wait_up(f"{hr}/health")):
                print("FAIL start: glm-proxy or headroom did not come up")
                return 1
            ph = "sk-ant-api-glm-" + hashlib.sha256(KEY.encode()).hexdigest()[:16]
            base = {"authorization": f"Bearer {ph}", "content-type": "application/json",
                    "anthropic-version": "2023-06-01", "x-headroom-base-url": glm, "x-headroom-mode": "passthrough"}
            body = json.dumps({"model": "glm-5.3", "max_tokens": 8, "stream": True,
                               "messages": [{"role": "user", "content": "hi"}]}).encode()
            code, out = req(f"{hr}/v1/messages?beta=true", body, base)
            last = SEEN[-1] if SEEN else {}
            check("1 GLM turn through headroom", code == 200 and b"message_stop" in out, f"{code} {out[:120]!r}")
            check("1 upstream got the real key", last.get("headers", {}).get("authorization") == f"Bearer {KEY}")
            check("1 body unchanged", last.get("body") == body)
            check("1 no x-headroom-* upstream", not [k for k in last.get("headers", {}) if k.startswith("x-headroom")])
            n = len(SEEN)
            code, _ = req(f"{hr}/v1/messages/count_tokens", json.dumps({"messages": []}).encode(), base)
            check("2 count_tokens goes to glm-proxy", code == 200 and len(SEEN) == n + 1
                  and SEEN[-1]["path"].startswith("/v1/messages/count_tokens"), f"{code}")
            n = len(SEEN)
            code, _ = req(f"{hr}/v1/messages", body, {**base, "authorization": f"Bearer {ph[:-16]}{'0' * 16}"})
            check("3 unknown placeholder -> 401, not forwarded", code == 401 and len(SEEN) == n, f"{code}")
            code, _ = req(f"{hr}/v1/messages", body, {**base, "x-headroom-base-url": f"http://127.0.0.1:{stub.server_port}"})
            check("3 origin not allowed -> 400", code == 400 and len(SEEN) == n, f"{code}")
            req(f"{hr}/stats")
            z = {}
            for _ in range(40):
                z = json.loads(req(f"{hr}/stats")[1]).get("zai_quota") or {}
                if z.get("level"):
                    break
                time.sleep(0.25)
            check("4 /stats zai_quota", z.get("level") == "e2e" and (z.get("week") or {}).get("pct") == 50.0, str(z)[:160])
            sw = json.loads(req(f"{hr}/stats")[1]).get("subscription_window") or {}
            check("4 Anthropic tracker saw no GLM token", not sw.get("last_active_at"), str(sw)[:160])
            code, page = req(f"{hr}/dashboard")
            check("5 dashboard has both windows", code == 200 and b"z.ai Subscription Window" in page
                  and b"Anthropic Subscription Window" in page)
            route = json.loads(req(f"{hr}/zai-window/route")[1])
            check("5 route lists glm-proxy", glm in route.get("allowed_base_urls", ""))
        finally:
            for p in procs:
                p.terminate()
            for p in procs:
                try:
                    p.wait(10)
                except subprocess.TimeoutExpired:
                    p.kill()
            stub.shutdown()
    print("PASS" if not fails else f"FAILED: {len(fails)}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
