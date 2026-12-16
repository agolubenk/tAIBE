#!/usr/bin/env python3
"""Where a GLM Code session sends traffic (owner 16.12, variant A: one headroom for Claude and GLM).

Routes, best first:
  headroom  ANTHROPIC_BASE_URL=:8787; the token is the placeholder `sk-ant-api-glm-<sha256(key)[:16]>`; the headers
            `x-headroom-base-url: http://127.0.0.1:8792` and `x-headroom-mode: passthrough`. headroom forwards the body
            unchanged (byte-equal to the old :8788 instance, verified 16.12) to glm-proxy. glm-proxy swaps the
            placeholder for the key and rewrites tool_reference blocks (SE-233). The real key never enters headroom:
            headroom sends count_tokens to api.anthropic.com and polls the Anthropic subscription with a bearer that it
            saw (OPS-126). headroom skips bearers with the prefix sk-ant-api for that poll.
  proxy     ANTHROPIC_BASE_URL=:8792 with the real key: headroom has no zai_window route, does not allow the glm-proxy
            origin, or glm-proxy does not know the key (a key from env only). GLM_ROUTE=proxy forces it.
  direct    Z.AI directly: glm-proxy is down; 400 [1210] errors are possible (SE-233).
  override  GLM_CODE_BASE_URL is set: that address with the real key. An override to headroom :8787 is ignored:
            the real key must not enter headroom (review 16.12, security lens; OPS-126).

CLI for the host launcher ~/.local/bin/glm-code. The key comes on stdin, never in argv. The output has no key:
  printf %s "$KEY" | python3 -I glm_route.py
  -> one KEY=value line each: GLM_ROUTE, GLM_BASE, GLM_TOKEN (the placeholder; empty off the headroom route: the
     launcher keeps the real key), GLM_HEADERS (the newline is written as \n), GLM_WHY (why not headroom).
     Values have no quotes and no spaces at the ends; GLM_WHY can have spaces.
Tests: test_glm_route.py.
"""
import hashlib
import json
import os
import sys
import urllib.parse
import urllib.request

HEADROOM_URL = "http://127.0.0.1:8787"
PROXY_URL = "http://127.0.0.1:8792"  # glm-proxy (infra/glm-proxy): key swap, tool_reference -> text
DIRECT_URL = "https://api.z.ai/api/anthropic"
ROUTE_PATH = "/zai-window/route"  # served by the headroom extension infra/headroom/zai_window
PLACEHOLDER_PREFIX = "sk-ant-api-glm-"
HEADERS = f"x-headroom-base-url: {PROXY_URL}\nx-headroom-mode: passthrough"


def key_ref(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]


def placeholder(key: str) -> str:
    return PLACEHOLDER_PREFIX + key_ref(key)


def get_json(url: str, timeout: float = 1.0):
    """A local probe: the JSON answer, or None (down, not 200, not JSON)."""
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return json.loads(r.read(65536)) if r.status == 200 else None
    except (OSError, ValueError):
        return None


def is_headroom(url: str) -> bool:
    try:
        u = urllib.parse.urlsplit(url.strip())
        return u.hostname in ("127.0.0.1", "localhost", "::1") and (u.port or 80) == 8787
    except ValueError:
        return False


def route(key: str, env=os.environ, get=None) -> dict:
    """{"route", "base", "token", "headers", "why"}: token is the placeholder on the headroom route, else the key."""
    get = get or get_json  # looked up at call time: tests patch the module attribute
    notes = []
    override = env.get("GLM_CODE_BASE_URL")
    if override and is_headroom(override):
        notes.append(f"GLM_CODE_BASE_URL={override} ignored: the real key must not enter headroom")
    elif override:
        return {"route": "override", "base": override, "token": key, "headers": "", "why": "GLM_CODE_BASE_URL"}
    proxy = get(f"{PROXY_URL}/healthz?ref={key_ref(key)}")
    if not isinstance(proxy, dict) or not proxy.get("ok"):
        notes.append(f"glm-proxy {PROXY_URL} is down; 400 [1210] errors are possible (SE-233)")
        return {"route": "direct", "base": DIRECT_URL, "token": key, "headers": "", "why": "; ".join(notes)}
    if env.get("GLM_ROUTE") == "proxy":
        notes.append("GLM_ROUTE=proxy")
    elif proxy.get("known") is not True:
        notes.append("glm-proxy does not know this key (not in GLM_PROXY_KEY_SOURCES)" if proxy.get("keySwap")
                     else "glm-proxy is an old build without the key swap: restart it (glm-headroom)")
    else:
        hr = get(f"{HEADROOM_URL}{ROUTE_PATH}")
        allowed = str(hr.get("allowed_base_urls") or "") if isinstance(hr, dict) else ""
        if PROXY_URL in [x.strip().rstrip("/") for x in allowed.split(",")]:
            return {"route": "headroom", "base": HEADROOM_URL, "token": placeholder(key), "headers": HEADERS,
                    "why": "; ".join(notes)}
        notes.append(f"headroom {HEADROOM_URL} has no zai_window extension" if not isinstance(hr, dict)
                     else f"headroom does not allow {PROXY_URL} (HEADROOM_ALLOWED_BASE_URLS)")
    return {"route": "proxy", "base": PROXY_URL, "token": key, "headers": "", "why": "; ".join(notes)}


def main() -> int:
    key = sys.stdin.read().strip()
    if not key:
        print("glm_route: no key on stdin", file=sys.stderr)
        return 2
    r = route(key)
    on = r["route"] == "headroom"
    print("\n".join(f"{k}={v}" for k, v in (
        ("GLM_ROUTE", r["route"]), ("GLM_BASE", r["base"]), ("GLM_TOKEN", r["token"] if on else ""),
        ("GLM_HEADERS", r["headers"].replace("\n", "\\n")), ("GLM_WHY", r["why"].replace("\n", " ")))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
