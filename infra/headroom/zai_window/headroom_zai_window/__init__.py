"""headroom proxy extension `zai_window` (owner 16.12, variant A: one headroom for Claude and GLM).

The dashboard of the shared headroom (:8787) shows the "z.ai Subscription Window" next to the Anthropic one.

- Data: `python -I <HEADROOM_ZAI_QUOTA_SCRIPT> quota --json` (.claude/scripts/glm_quota.py) in a daemon thread,
  not more often than HEADROOM_ZAI_POLL_S (300 s), only while the dashboard asks for /stats. The Z.AI key stays
  in that child process: headroom never holds it. A failed poll keeps the last values and shows the error.
- /stats: a QuotaTracker with the key `zai_quota`. headroom resets its tracker registry at startup, after the
  extensions are installed (server.py: reset_quota_registry), so the middleware registers the tracker on the
  first request instead of in install().
- /dashboard: the panel goes in before ANCHOR (the Codex block that follows the Anthropic one). No anchor
  (another headroom version) or a compressed body - the page goes out unchanged.
- GET /zai-window/route: what GLM routing needs from this headroom - {"extension", "allowed_base_urls"}.
  `.claude/scripts/glm_route.py` sends GLM through :8787 only when the glm-proxy origin is listed here.
- GLM guard: a request with the key placeholder (`Bearer sk-ant-api-glm-...`) goes into headroom only as
  POST /v1/messages with `x-headroom-base-url: <glm-proxy>`. Other placeholder requests (count_tokens, /v1/models)
  go straight to glm-proxy: headroom sends those paths to api.anthropic.com whatever the header says, and GLM
  content must not leave for Anthropic (review 16.12, failure lens). POST /v1/messages without the header - 400.

Enable: HEADROOM_PROXY_EXTENSIONS=zai_window (headroom_launchd.py writes it). Tests: test_zai_window.py.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

log = logging.getLogger("headroom.zai_window")

KEY = "zai_quota"
LABEL = "z.ai GLM Coding Plan"
ANCHOR = "<!-- Codex Rate-Limit Window -->"
ROUTE_PATH = "/zai-window/route"
DASHBOARD_PATHS = ("/dashboard", "/dashboard/")
CHILD_TIMEOUT_S = 75  # worst case of glm_quota.py: Keychain 20 s + host_root 20 s + curl 25 s
GLM_PROXY = "http://127.0.0.1:8792"  # HEADROOM_ZAI_GLM_PROXY overrides it (the e2e test runs on free ports)
PLACEHOLDER = b"bearer sk-ant-api-glm-"
HOP_HEADERS = {b"host", b"content-length", b"connection", b"accept-encoding", b"transfer-encoding"}

PANEL = """<!-- z.ai Subscription Window (tAIBE infra/headroom/zai_window) -->
                <template x-if="stats.zai_quota">
                    <div class="bg-surface rounded-lg p-4 border border-border mb-6">
                        <div class="flex justify-between items-center mb-4">
                            <div class="text-sm font-medium text-gray-300">z.ai Subscription Window</div>
                            <span class="text-xs text-gray-500 font-mono"
                                  x-text="'GLM Coding Plan · ' + (stats.zai_quota.level || '?') + (stats.zai_quota.peak ? ' · peak hours: GLM-5.3 ×3' : '')"></span>
                        </div>
                        <template x-if="stats.zai_quota.five_hour">
                            <div class="grid grid-cols-1 md:grid-cols-2 gap-4 mb-2">
                                <template x-for="w in [['5-Hour Window', stats.zai_quota.five_hour], ['Weekly Window', stats.zai_quota.week]]" :key="w[0]">
                                    <div>
                                        <div class="flex justify-between text-xs mb-1">
                                            <span class="text-gray-400 uppercase tracking-wide" x-text="w[0]"></span>
                                            <span class="tabular-nums font-mono"
                                                  :class="(w[1].pct || 0) > 80 ? 'text-red-400' : (w[1].pct || 0) > 60 ? 'text-amber-400' : 'text-emerald-400'"
                                                  x-text="(w[1].pct || 0).toFixed(1) + '%'"></span>
                                        </div>
                                        <div class="w-full h-3 bg-border rounded-full overflow-hidden">
                                            <div class="h-full rounded-full transition-all duration-500"
                                                 :class="(w[1].pct || 0) > 80 ? 'bg-red-500' : (w[1].pct || 0) > 60 ? 'bg-amber-500' : 'bg-emerald-500'"
                                                 :style="'width: ' + Math.min(w[1].pct || 0, 100) + '%'"></div>
                                        </div>
                                        <div class="text-xs text-gray-500 mt-1"
                                             x-text="w[1].used + ' / ' + w[1].total + ' credits · ' + (w[1].seconds_to_reset != null ? 'Resets in ' + formatResetTime(w[1].seconds_to_reset) : 'window not started')"></div>
                                    </div>
                                </template>
                            </div>
                        </template>
                        <template x-if="stats.zai_quota.error">
                            <div class="text-xs text-amber-400 mt-2"
                                 x-text="(stats.zai_quota.five_hour ? 'Last poll failed, values from ' + stats.zai_quota.polled_at + ': ' : 'No data yet: ') + stats.zai_quota.error"></div>
                        </template>
                    </div>
                </template>
                """


def window(w: dict, now: float) -> dict:
    reset = w.get("reset")
    return {"used": int(w.get("used") or 0), "total": int(w.get("total") or 0), "left": int(w.get("left") or 0),
            "pct": float(w.get("pct") or 0), "reset_at": reset,
            "seconds_to_reset": max(0, int(reset - now)) if isinstance(reset, (int, float)) else None}


def to_stats(q: dict, now: float) -> dict:
    """glm_quota JSON -> the panel's dict. seconds_to_reset is counted at read time, not poll time."""
    return {"level": q.get("level") or "?", "peak": bool(q.get("peak")),
            "five_hour": window(q["h5"], now), "week": window(q["week"], now)}


def run_child(cmd: list, timeout: float) -> subprocess.CompletedProcess:
    """The child in its own process group: on timeout the whole group dies (curl, security), not only python."""
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        out, err = p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        p.communicate()
        raise
    return subprocess.CompletedProcess(cmd, p.returncode, out, err)


class Poller:
    """Last good quota and the last error. get() never blocks: a stale value starts one background refresh."""

    def __init__(self, script: str, poll_s: float = 300.0, run=run_child, clock=time.time, spawn=None):
        self.script, self.poll_s, self._run, self._clock = script, poll_s, run, clock
        self._spawn = spawn or (lambda fn: threading.Thread(target=fn, name="zai-window", daemon=True).start())
        self._lock = threading.Lock()
        self._q, self._polled, self._tried, self._error, self._busy = None, None, 0.0, "first poll pending", False

    def refresh(self) -> None:
        try:
            r = self._run([sys.executable, "-I", self.script, "quota", "--json"], timeout=CHILD_TIMEOUT_S)
            line = (r.stdout or "").strip().splitlines()[-1:] or ["{}"]
            d = json.loads(line[0])
            if r.returncode != 0 or "h5" not in d or "week" not in d:
                raise ValueError(str(d.get("error") or (r.stderr or "").strip()[-160:] or f"exit {r.returncode}"))
            with self._lock:
                self._q, self._polled, self._error = d, self._clock(), None
        except Exception as e:  # noqa: BLE001 - a poll must never break /stats
            with self._lock:
                self._error = f"{type(e).__name__}: {e}"[:200]
        finally:
            with self._lock:
                self._busy = False

    def get(self) -> dict:
        now = self._clock()
        with self._lock:
            start = not self._busy and now - self._tried >= self.poll_s
            if start:
                self._busy, self._tried = True, now
        if start:
            try:
                self._spawn(self.refresh)  # a thread: returns at once; the values below are the last good ones
            except Exception as e:  # noqa: BLE001 - no thread: the next get() tries again
                with self._lock:
                    self._busy, self._error = False, f"poll not started: {type(e).__name__}: {e}"[:200]
        with self._lock:
            q, polled, error = self._q, self._polled, self._error
        out = to_stats(q, now) if q else {}
        out.update(error=error, polled_at=time.strftime("%H:%M", time.localtime(polled)) if polled else None)
        return out


def inject(html: str) -> str:
    return html.replace(ANCHOR, PANEL + ANCHOR, 1) if ANCHOR in html and "z.ai Subscription Window" not in html else html


def forward_sync(method: str, url: str, headers: list, body: bytes, timeout: float = 600.0, glm_proxy=GLM_PROXY):
    """(status, headers, body) of one request to glm-proxy; glm-proxy down - 502 in the Anthropic error shape."""
    req = urllib.request.Request(url, data=body if method not in ("GET", "HEAD") else None, method=method,
                                 headers={k.decode("latin-1"): v.decode("latin-1") for k, v in headers})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, list(r.headers.items()), r.read()
    except urllib.error.HTTPError as e:
        return e.code, list(e.headers.items()), e.read()
    except (OSError, ValueError) as e:
        msg = json.dumps({"type": "error", "error": {"type": "api_error",
                                                     "message": f"zai_window: glm-proxy {glm_proxy} unreachable: {e}"}})
        return 502, [("content-type", "application/json")], msg.encode()


class ZaiWindowMiddleware:
    """Raw ASGI: registers the tracker on the first request, answers ROUTE_PATH, guards GLM placeholder requests,
    adds the panel to /dashboard."""

    def __init__(self, app, poller: Poller, register=None, allowed=None, forward=forward_sync, glm_proxy=None):
        self.app, self.poller, self._register, self._forward = app, poller, register, forward
        self.glm = (glm_proxy or os.environ.get("HEADROOM_ZAI_GLM_PROXY") or GLM_PROXY).rstrip("/")
        self._allowed = allowed if allowed is not None else os.environ.get("HEADROOM_ALLOWED_BASE_URLS", "")
        self._registered = False

    @staticmethod
    async def _json(send, status, obj):
        body = json.dumps(obj).encode()
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})

    async def _to_glm_proxy(self, scope, receive, send):
        body, more = b"", True
        while more:
            m = await receive()
            if m["type"] == "http.disconnect":
                return None
            body += m.get("body", b"")
            more = m.get("more_body", False)
        qs = scope.get("query_string", b"").decode("latin-1")
        url = self.glm + scope.get("path", "/") + (f"?{qs}" if qs else "")
        headers = [(k, v) for k, v in scope.get("headers", [])
                   if k.lower() not in HOP_HEADERS and not k.lower().startswith(b"x-headroom-")]
        status, rh, rb = await asyncio.to_thread(self._forward, scope.get("method", "GET"), url, headers, body)
        out = [(k.lower().encode("latin-1"), str(v).encode("latin-1")) for k, v in rh
               if k.lower() not in ("content-length", "transfer-encoding", "connection", "content-encoding")]
        await send({"type": "http.response.start", "status": status,
                    "headers": out + [(b"content-length", str(len(rb)).encode())]})
        await send({"type": "http.response.body", "body": rb})

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            return await self.app(scope, receive, send)
        if not self._registered and self._register:
            try:
                self._registered = self._register()
            except Exception as e:  # noqa: BLE001
                log.warning("zai_window: tracker not registered: %s", e)
        path, method = scope.get("path", ""), scope.get("method", "")
        hdrs = {k.lower(): v for k, v in scope.get("headers", [])}
        if hdrs.get(b"authorization", b"").lower().startswith(PLACEHOLDER):
            base = hdrs.get(b"x-headroom-base-url", b"").decode("latin-1").strip().rstrip("/")
            if method == "POST" and path == "/v1/messages":
                if base == self.glm:
                    return await self.app(scope, receive, send)
                return await self._json(send, 400, {"type": "error", "error": {"type": "invalid_request_error",
                    "message": f"zai_window: a GLM request needs x-headroom-base-url: {self.glm}"}})
            return await self._to_glm_proxy(scope, receive, send)
        if path == ROUTE_PATH and method == "GET":
            return await self._json(send, 200, {"extension": "zai_window", "allowed_base_urls": self._allowed})
        if path not in DASHBOARD_PATHS or method != "GET":
            return await self.app(scope, receive, send)
        start, chunks = {}, []

        async def capture(message):
            if message["type"] == "http.response.start":
                start.update(message)
                return None
            if message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))
                if message.get("more_body"):
                    return None
                return await flush()
            return await send(message)

        async def flush():
            body = b"".join(chunks)
            headers = [(k, v) for k, v in start.get("headers", [])]
            names = {k.lower() for k, _ in headers}
            ctype = next((v for k, v in headers if k.lower() == b"content-type"), b"")
            if b"content-encoding" not in names and b"html" in ctype:
                new = inject(body.decode("utf-8", "replace")).encode("utf-8")
                if new != body:
                    body = new
                    headers = [(k, v) for k, v in headers if k.lower() != b"content-length"]
                    headers.append((b"content-length", str(len(body)).encode()))
            await send({**start, "headers": headers})
            await send({"type": "http.response.body", "body": body})

        return await self.app(scope, receive, capture)


def install(app, config) -> None:  # noqa: ARG001 - headroom passes the ProxyConfig
    script = os.environ.get("HEADROOM_ZAI_QUOTA_SCRIPT", "")
    if not script or not os.path.isfile(script):
        raise RuntimeError(f"HEADROOM_ZAI_QUOTA_SCRIPT is not a file: {script!r}")  # headroom skips the extension
    from headroom.subscription.base import QuotaTracker, get_quota_registry

    poller = Poller(script, float(os.environ.get("HEADROOM_ZAI_POLL_S", "300")))

    class ZaiQuotaTracker(QuotaTracker):
        key = KEY
        label = LABEL

        def get_stats(self):
            return poller.get()

    def register() -> bool:
        registry = get_quota_registry()
        if any(t.key == KEY for t in registry.trackers):
            return True
        try:
            registry.register(ZaiQuotaTracker())
        except ValueError:  # another request registered it a moment ago
            pass
        return True

    app.add_middleware(ZaiWindowMiddleware, poller=poller, register=register)
    log.info("zai_window: z.ai window on /dashboard, data from %s", script)
