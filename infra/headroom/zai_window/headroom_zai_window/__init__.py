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

Enable: HEADROOM_PROXY_EXTENSIONS=zai_window (headroom_launchd.py writes it). Tests: test_zai_window.py.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import threading
import time

log = logging.getLogger("headroom.zai_window")

KEY = "zai_quota"
LABEL = "z.ai GLM Coding Plan"
ANCHOR = "<!-- Codex Rate-Limit Window -->"
ROUTE_PATH = "/zai-window/route"
DASHBOARD_PATHS = ("/dashboard", "/dashboard/")
CHILD_TIMEOUT_S = 40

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


class Poller:
    """Last good quota and the last error. get() never blocks: a stale value starts one background refresh."""

    def __init__(self, script: str, poll_s: float = 300.0, run=subprocess.run, clock=time.time, spawn=None):
        self.script, self.poll_s, self._run, self._clock = script, poll_s, run, clock
        self._spawn = spawn or (lambda fn: threading.Thread(target=fn, name="zai-window", daemon=True).start())
        self._lock = threading.Lock()
        self._q, self._polled, self._tried, self._error, self._busy = None, None, 0.0, "first poll pending", False

    def refresh(self) -> None:
        try:
            r = self._run([sys.executable, "-I", self.script, "quota", "--json"], capture_output=True, text=True,
                          timeout=CHILD_TIMEOUT_S)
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
            self._spawn(self.refresh)  # a thread: returns at once; the values below are the last good ones
        with self._lock:
            q, polled, error = self._q, self._polled, self._error
        out = to_stats(q, now) if q else {}
        out.update(error=error, polled_at=time.strftime("%H:%M", time.localtime(polled)) if polled else None)
        return out


def inject(html: str) -> str:
    return html.replace(ANCHOR, PANEL + ANCHOR, 1) if ANCHOR in html and "z.ai Subscription Window" not in html else html


class ZaiWindowMiddleware:
    """Raw ASGI: registers the tracker on the first request, answers ROUTE_PATH, adds the panel to /dashboard."""

    def __init__(self, app, poller: Poller, register=None, allowed=None):
        self.app, self.poller, self._register = app, poller, register
        self._allowed = allowed if allowed is not None else os.environ.get("HEADROOM_ALLOWED_BASE_URLS", "")
        self._registered = False

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            return await self.app(scope, receive, send)
        if not self._registered and self._register:
            try:
                self._registered = self._register()
            except Exception as e:  # noqa: BLE001
                log.warning("zai_window: tracker not registered: %s", e)
        path, method = scope.get("path", ""), scope.get("method", "")
        if path == ROUTE_PATH and method == "GET":
            body = json.dumps({"extension": "zai_window", "allowed_base_urls": self._allowed}).encode()
            await send({"type": "http.response.start", "status": 200,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
            return await send({"type": "http.response.body", "body": body})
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
