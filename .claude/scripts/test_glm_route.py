#!/usr/bin/env python3
"""glm_route: headroom only when glm-proxy knows the key and headroom allows the glm-proxy origin; the placeholder
is not the key and starts with sk-ant-api (headroom does not poll it); the CLI never prints the key.
Run: python3 -I .claude/scripts/test_glm_route.py
"""
import contextlib
import io
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import glm_route as r  # noqa: E402

KEY = "zai-secret-key"


def probes(proxy=None, hr=None):
    def get(url):
        if url.startswith(r.PROXY_URL):
            assert f"ref={r.key_ref(KEY)}" in url and KEY not in url
            return proxy
        if url == r.HEADROOM_URL + r.ROUTE_PATH:
            return hr
        raise AssertionError(url)
    return get


HR_OK = {"extension": "zai_window", "allowed_base_urls": "http://127.0.0.1:8792"}
PROXY_KNOWS = {"ok": True, "keySwap": True, "known": True}


class RouteTest(unittest.TestCase):
    def test_headroom_when_all_parts_agree(self):
        out = r.route(KEY, {}, probes(PROXY_KNOWS, HR_OK))
        self.assertEqual((out["route"], out["base"]), ("headroom", r.HEADROOM_URL))
        self.assertTrue(out["token"].startswith("sk-ant-api"))  # headroom's subscription poll skips this prefix
        self.assertNotIn(KEY, out["token"])
        self.assertIn("x-headroom-base-url: http://127.0.0.1:8792", out["headers"])
        self.assertIn("x-headroom-mode: passthrough", out["headers"])

    def test_proxy_when_a_part_is_missing(self):
        cases = [
            (PROXY_KNOWS, None),                                      # headroom down or without the extension
            (PROXY_KNOWS, {"allowed_base_urls": ""}),                 # origin not allowed: headroom would answer 400
            (PROXY_KNOWS, {"allowed_base_urls": "http://127.0.0.1:8793"}),
            ({"ok": True, "keySwap": True, "known": False}, HR_OK),   # key from env only: glm-proxy cannot swap it
            ({"ok": True}, HR_OK),                                    # old glm-proxy without the key swap
        ]
        for proxy, hr in cases:
            out = r.route(KEY, {}, probes(proxy, hr))
            self.assertEqual((out["route"], out["token"], out["headers"]), ("proxy", KEY, ""), (proxy, hr))
        self.assertEqual(r.route(KEY, {"GLM_ROUTE": "proxy"}, probes(PROXY_KNOWS, HR_OK))["route"], "proxy")

    def test_direct_and_override(self):
        self.assertEqual(r.route(KEY, {}, probes(None))["base"], r.DIRECT_URL)
        out = r.route(KEY, {"GLM_CODE_BASE_URL": "http://127.0.0.1:9"}, probes())
        self.assertEqual((out["route"], out["base"], out["token"]), ("override", "http://127.0.0.1:9", KEY))

    def test_override_to_headroom_never_carries_the_key(self):
        """Review 16.12, security: GLM_CODE_BASE_URL=:8787 with the real key = OPS-126 again. It is ignored."""
        for url in ("http://127.0.0.1:8787", "http://localhost:8787/", "http://127.0.0.1:8787/p/glm"):
            out = r.route(KEY, {"GLM_CODE_BASE_URL": url}, probes(PROXY_KNOWS, HR_OK))
            self.assertEqual((out["route"], out["token"]), ("headroom", r.placeholder(KEY)), url)
            out = r.route(KEY, {"GLM_CODE_BASE_URL": url}, probes(PROXY_KNOWS, None))
            self.assertEqual((out["route"], out["base"]), ("proxy", r.PROXY_URL), url)
            self.assertIn("ignored", out["why"])

    def test_why_names_the_missing_part(self):
        cases = [((PROXY_KNOWS, None), "no zai_window"), ((PROXY_KNOWS, {"allowed_base_urls": ""}), "does not allow"),
                 (({"ok": True, "keySwap": True, "known": False}, HR_OK), "does not know"),
                 (({"ok": True}, HR_OK), "old build"), ((None, None), "is down")]
        for (proxy, hr), text in cases:
            self.assertIn(text, r.route(KEY, {}, probes(proxy, hr))["why"])

    def test_cli_prints_no_key(self):
        for proxy, hr in ((PROXY_KNOWS, HR_OK), (None, None)):
            out = io.StringIO()
            with mock.patch.object(r, "get_json", probes(proxy, hr)), mock.patch.object(sys, "stdin", io.StringIO(KEY + "\n")), \
                    contextlib.redirect_stdout(out):
                self.assertEqual(r.main(), 0)
            self.assertNotIn(KEY, out.getvalue())
            want = "headroom" if proxy else "direct"
            lines = dict(line.split("=", 1) for line in out.getvalue().splitlines())
            self.assertEqual(lines["GLM_ROUTE"], want)
            self.assertEqual(lines["GLM_TOKEN"] == "", want != "headroom")  # off headroom: the launcher keeps the key
            if want == "headroom":
                self.assertEqual(lines["GLM_HEADERS"].replace("\\n", "\n"), r.HEADERS)


if __name__ == "__main__":
    unittest.main()
