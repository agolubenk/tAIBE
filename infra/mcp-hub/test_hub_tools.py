"""Тесты hub_tools.py: python3 -I -m unittest discover -s infra/mcp-hub -p 'test_*.py' (make check-infra)."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import hub_tools as h  # noqa: E402

RAW = (HERE / "fixtures" / "tools_list.json").read_text(encoding="utf-8")


class Parse(unittest.TestCase):
    def test_json_body(self):
        self.assertEqual(len(h.tool_names(h.parse_rpc(RAW))), 5)

    def test_sse_body_takes_last_event(self):
        sse = "event: message\ndata: {\"jsonrpc\": \"2.0\", \"id\": 1, \"result\": {}}\n\n" \
              f"event: message\ndata: {json.dumps(json.loads(RAW))}\n\n"
        self.assertIn("sentry_1mcp_whoami", h.tool_names(h.parse_rpc(sse)))

    def test_empty_body(self):
        self.assertEqual(h.parse_rpc("  \n"), {})
        self.assertEqual(h.tool_names({}), [])

    def test_rpc_error_raises(self):
        with self.assertRaises(RuntimeError):
            h.tool_names({"jsonrpc": "2.0", "id": 2, "error": {"code": -32000, "message": "x"}})


class Counts(unittest.TestCase):
    names = h.tool_names(h.parse_rpc(RAW))

    def test_counts_by_prefix(self):
        self.assertEqual(h.tool_counts(self.names, ["t-boards", "sentry", "notion"]),
                         {"t-boards": 2, "sentry": 1, "notion": 0})

    def test_prefix_needs_separator(self):
        # notion-extra_1mcp_search — не tool сервера notion.
        self.assertEqual(h.tool_counts(self.names, ["notion"])["notion"], 0)

    def test_logged_out_server_is_named(self):
        self.assertEqual(h.zero_tool_servers(["t-boards", "notion", "context7", "cloudflare"], self.names),
                         ["cloudflare", "notion"])

    def test_all_logged_in(self):
        self.assertEqual(h.zero_tool_servers(["t-boards", "sentry", "context7"], self.names), [])


if __name__ == "__main__":
    unittest.main()
