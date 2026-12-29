"""Тесты probe_hub.py: событие SSE берётся по id запроса, а не последнее (OPS-153, как OPS-150 в hub_tools)."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import probe_hub as p  # noqa: E402

RAW = (HERE / "fixtures" / "tools_list.json").read_text(encoding="utf-8")


class FakeResponse:
    def __init__(self, body: str) -> None:
        self.body, self.headers = body.encode(), {}

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self) -> bytes:
        return self.body


class Sse(unittest.TestCase):
    def test_reply_with_own_id_survives_a_notification_after_it(self):
        payload = json.dumps({**json.loads(RAW), "id": 1})
        sse = (f"event: message\ndata: {payload}\n\nevent: message\n"
               'data: {"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}\n\n')
        with mock.patch("urllib.request.urlopen", return_value=FakeResponse(sse)):
            result = p.Hub("http://127.0.0.1:1/mcp", 1).rpc("tools/list", {})
        self.assertEqual(len(result.get("tools", [])), 5)

    def test_reply_without_result_is_an_error(self):
        with mock.patch("urllib.request.urlopen", return_value=FakeResponse("")):
            with self.assertRaises(RuntimeError) as cm:
                p.Hub("http://127.0.0.1:1/mcp", 1).rpc("tools/list", {})
        self.assertIn("tools/list", str(cm.exception))

    def test_close_sends_delete_with_session_id(self):  # IDEA-50
        seen = []
        with mock.patch("urllib.request.urlopen",
                        side_effect=lambda req, timeout=0: (seen.append((req.method, req.get_header("Mcp-session-id"))),
                                                            FakeResponse(""))[1]):
            hub = p.Hub("http://127.0.0.1:1/mcp", 1)
            hub.sid = "sess-1"
            hub.close()
        self.assertEqual(seen, [("DELETE", "sess-1")])
        self.assertIsNone(hub.sid)


if __name__ == "__main__":
    unittest.main()
