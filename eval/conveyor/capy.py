"""Capy REST client and result helpers for the conveyor (stdlib only).

Docs: https://docs.capy.ai/api-reference. The key is read from env CAPY_API_KEY or the macOS Keychain
(service hr-helper-mcp, account CAPY_API_KEY) and is never printed or written to logs.
"""
from __future__ import annotations

import json
import os
import re
import ssl
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_BASE = "https://api.capy.ai/api/v1"
RESULT_MARK = "CONVEYOR_RESULT:"
PR_RE = re.compile(r"https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)")
PR_PATH_RE = re.compile(r"([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)")
FINISHED_STATUSES = ("idle", "failed", "archived")


class CapyError(Exception):
    pass


def tls_context():
    """None when the interpreter has its own CA store; else a verifying context on the system bundle."""
    paths = ssl.get_default_verify_paths()
    if paths.cafile or paths.capath:
        return None
    for cafile in ("/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"):
        if os.path.isfile(cafile):
            return ssl.create_default_context(cafile=cafile)
    return None


def secret(name, service="hr-helper-mcp"):
    """A secret from the environment or the macOS Keychain; None when absent. The value is never printed."""
    if not name:
        return None
    val = os.environ.get(name)
    if val:
        return val
    try:
        out = subprocess.run(
            ["security", "find-generic-password", "-s", service, "-a", name, "-w"],
            capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None
    return out.stdout.strip() or None


def api_key(cfg):
    capy = cfg.get("capy") or {}
    return secret(capy.get("key_env", "CAPY_API_KEY"), capy.get("keychain_service", "hr-helper-mcp"))


class CapyClient:
    """Minimal Capy REST client: threads only — what the conveyor needs."""

    def __init__(self, key, base=DEFAULT_BASE, timeout=30, retries=3):
        if not key:
            raise CapyError("нет CAPY_API_KEY (env CAPY_API_KEY или Keychain hr-helper-mcp)")
        self.key = key
        self.base = (base or DEFAULT_BASE).rstrip("/")
        self.timeout = timeout
        self.retries = retries
        self._ctx = tls_context()

    def request(self, method, path, body=None):
        url = self.base + path
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Authorization": "Bearer " + self.key, "Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        last = None
        for attempt in range(self.retries + 1):
            req = urllib.request.Request(url, data=data, method=method, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout, context=self._ctx) as resp:
                    raw = resp.read().decode("utf-8", "replace")
                    return json.loads(raw) if raw else {}
            except urllib.error.HTTPError as err:
                detail = ""
                try:
                    detail = err.read().decode("utf-8", "replace")[:300]
                except Exception:  # noqa: BLE001 — best-effort error text
                    detail = ""
                finally:
                    err.close()  # HTTPError wraps a temp file: an unclosed error object leaks it
                last = CapyError("%s %s → HTTP %s: %s" % (method, path, err.code, detail))
                if err.code == 429 and attempt < self.retries:
                    time.sleep(2 * (attempt + 1))
                    continue
                raise last
            except (urllib.error.URLError, TimeoutError, OSError) as err:
                last = CapyError("%s %s → %s" % (method, path, err))
                if attempt < self.retries:
                    time.sleep(2 * (attempt + 1))
                    continue
                raise last
        raise last or CapyError("%s %s failed" % (method, path))

    # ── threads ────────────────────────────────────────────────────────────────────────────────────
    def projects(self):
        data = self.request("GET", "/projects")
        if isinstance(data, dict):
            return data.get("items") or data.get("projects") or []
        return data or []

    def find_project(self, code):
        wanted = (code or "").strip().lower()
        for p in self.projects():
            if wanted and wanted in (str(p.get("code", "")).lower(), str(p.get("name", "")).lower(), str(p.get("id", "")).lower()):
                return p
        return None

    def create_thread(self, body):
        return self.request("POST", "/threads", body)

    def thread(self, thread_id):
        return self.request("GET", "/threads/%s" % thread_id)

    def list_threads(self, project_id=None, limit=100, cursor=None):
        query = {"limit": str(int(limit))}
        if project_id:
            query["projectId"] = project_id
        if cursor:
            query["cursor"] = cursor
        return self.request("GET", "/threads?" + urllib.parse.urlencode(query))

    def messages(self, thread_id, limit=50, after=None, max_pages=50, max_items=5000, stop_when=None):
        """Messages of a thread, following the server cursor page by page.

        `limit` is the page size of one HTTP request, not a total: the walk continues while the
        server returns a new `cursor`. `after` resumes from a cursor seen earlier. `stop_when(items)`
        ends the walk early once it returns true. Bounded by `max_pages` pages and `max_items`
        messages so a cursor that keeps changing on empty pages cannot loop forever; hitting a
        limit stops the walk with the messages collected so far.
        """
        page_size = max(1, int(limit))
        cap_items = int(max_items) if max_items else None
        items, cursor, seen = [], after, set()
        if after:
            seen.add(after)
        pages = max(1, int(max_pages or 1))
        for _ in range(pages):
            path = "/threads/%s/messages?limit=%d" % (thread_id, page_size)
            if cursor:
                path += "&after=" + urllib.parse.quote(cursor)
            data = self.request("GET", path)
            if not isinstance(data, dict):
                items.extend(data or [])
                break
            page_items = data.get("items") or []
            if not page_items:
                break
            items.extend(page_items)
            if cap_items and len(items) > cap_items:
                items = items[:cap_items]
                break
            if stop_when is not None and stop_when(items):
                break
            next_cursor = data.get("cursor")
            if not next_cursor or next_cursor in seen:
                break
            cursor = next_cursor
            seen.add(cursor)
        return items

    def send(self, thread_id, text, delivery="queue"):
        return self.request("POST", "/threads/%s/message" % thread_id, {"text": text, "delivery": delivery})

    def interrupt(self, thread_id):
        return self.request("POST", "/threads/%s/interrupt" % thread_id, {})

    def archive(self, thread_id):
        return self.request("POST", "/threads/%s/archive" % thread_id, {})


def parse_result(messages):
    """The last CONVEYOR_RESULT dict from assistant messages, else a PR link fallback. None when absent."""
    for msg in reversed(messages or []):
        if msg.get("source") != "assistant":
            continue
        text = msg.get("text") or ""
        idx = text.rfind(RESULT_MARK)
        if idx < 0:
            continue
        tail = text[idx + len(RESULT_MARK):].strip()
        line = tail.splitlines()[0].strip().strip("`").strip() if tail else ""
        parsed = _loads_result(line)
        if parsed is None:
            match = re.search(r"\{.*\}", line)
            if match:
                parsed = _loads_result(match.group(0))
        if parsed is not None:
            return parsed
    for msg in reversed(messages or []):
        if msg.get("source") != "assistant":
            continue
        hit = PR_RE.search(msg.get("text") or "")
        if hit:
            return {"outcome": "pr", "pr": hit.group(0)}
    return None


def _loads_result(text):
    try:
        data = json.loads(text)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def pr_number(pr_url):
    """The PR number from a GitHub PR URL or 'owner/repo#N' / '#N' form; None otherwise."""
    if not pr_url:
        return None
    text = str(pr_url).strip()
    hit = PR_RE.search(text)
    if hit:
        return int(hit.group(2))
    if "#" in text:
        tail = text.rsplit("#", 1)[1].strip()
        if tail.isdigit():
            return int(tail)
    if text.isdigit():
        return int(text)
    return None
