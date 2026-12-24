"""Тесты hub_tools.py: python3 -I -m unittest discover -s infra/mcp-hub -p 'test_*.py' (make check-infra)."""
from __future__ import annotations

import contextlib
import io
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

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

    def test_sse_reply_by_request_id_skips_a_notification(self):
        # OPS-150: ответ, затем уведомление tools/list_changed — имена берутся из события со своим id.
        sse = f"event: message\ndata: {json.dumps(json.loads(RAW))}\n\n" \
              "event: message\ndata: {\"jsonrpc\": \"2.0\", \"method\": \"notifications/tools/list_changed\"}\n\n"
        self.assertEqual(len(h.tool_names(h.parse_rpc(sse, 2))), 5)
        # Чужой id не подходит: события с id запроса нет — это ошибка, а не пустой список.
        with self.assertRaises(RuntimeError) as cm:
            h.tool_names(h.parse_rpc(sse, 7))
        self.assertIn("tools/list", str(cm.exception))

    def test_empty_body_is_a_tools_error(self):
        self.assertEqual(h.parse_rpc("  \n"), {})
        with self.assertRaises(RuntimeError) as cm:
            h.tool_names({})
        self.assertIn("tools/list", str(cm.exception))

    def test_reply_id_is_compared_as_text_and_multiline_data(self):
        # JSON-RPC id бывает строкой при числовом seq; data: бывает многострочным.
        sse = "event: message\n" + "".join(
            "data: " + line + "\n" for line in json.dumps({**json.loads(RAW), "id": "2"}, indent=0).splitlines()) + "\n"
        self.assertEqual(len(h.tool_names(h.parse_rpc(sse, 2))), 5)
        self.assertEqual(h.parse_rpc(RAW, 7), {})

    def test_reply_without_result_is_a_tools_error(self):
        with self.assertRaises(RuntimeError) as cm:
            h.tool_names({"jsonrpc": "2.0", "id": 2})
        self.assertIn("tools/list", str(cm.exception))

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


class Main(unittest.TestCase):
    def test_tools_list_error_names_no_server(self):
        # OPS-150: tools/list не разобран (пустое тело, нет события с id) — ошибка и код 1, а не «инструментов 0».
        out = io.StringIO()
        with mock.patch.object(h, "fetch_tool_names", side_effect=RuntimeError("tools/list: нет result")), \
                mock.patch.object(sys, "argv", ["hub_tools.py", "--ready", "notion,t-boards"]), \
                contextlib.redirect_stdout(out):
            self.assertEqual(h.main(), 1)
        self.assertIn("tools/list", out.getvalue())
        self.assertNotIn("notion", out.getvalue())
        self.assertNotIn("t-boards", out.getvalue())


if __name__ == "__main__":
    unittest.main()
