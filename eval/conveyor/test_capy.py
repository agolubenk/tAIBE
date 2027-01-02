"""Unit tests for the Capy client helpers (no network)."""
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import capy  # noqa: E402


class ParseResultTest(unittest.TestCase):
    def test_reads_result_line_from_last_assistant_message(self):
        msgs = [
            {"source": "user", "text": "go"},
            {"source": "assistant", "text": "Сделал.\nCONVEYOR_RESULT: {\"item\":\"card:TB-1\",\"outcome\":\"pr\",\"pr\":\"https://github.com/agolubenk/taibe/pull/12\",\"note\":\"ok\"}\n"},
        ]
        res = capy.parse_result(msgs)
        self.assertEqual(res["outcome"], "pr")
        self.assertEqual(capy.pr_number(res["pr"]), 12)
        self.assertEqual(res["note"], "ok")

    def test_result_in_code_fence(self):
        msgs = [{"source": "assistant", "text": "Итог:\n```\nCONVEYOR_RESULT: {\"item\":\"module:eval\",\"outcome\":\"done\",\"pr\":null,\"note\":\"зелено\"}\n```"}]
        res = capy.parse_result(msgs)
        self.assertEqual(res["outcome"], "done")
        self.assertIsNone(res["pr"])

    def test_falls_back_to_pr_link(self):
        msgs = [{"source": "assistant", "text": "Открыл https://github.com/agolubenk/taibe/pull/1017 — прошу посмотреть."}]
        res = capy.parse_result(msgs)
        self.assertEqual(res["outcome"], "pr")
        self.assertEqual(capy.pr_number(res["pr"]), 1017)

    def test_missing_result(self):
        self.assertIsNone(capy.parse_result([{"source": "assistant", "text": "просто текст"}]))

    def test_pr_number_forms(self):
        self.assertEqual(capy.pr_number("https://github.com/agolubenk/taibe/pull/77"), 77)
        self.assertEqual(capy.pr_number("agolubenk/taibe#55"), 55)
        self.assertEqual(capy.pr_number("#9"), 9)
        self.assertIsNone(capy.pr_number("нет номера"))


class ClientTest(unittest.TestCase):
    def test_requires_key(self):
        with self.assertRaises(capy.CapyError):
            capy.CapyClient("")

    def test_request_builds_auth_header(self):
        calls = []

        class FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b'{"id": "t1"}'

        def fake_urlopen(req, timeout=None, context=None):
            calls.append((req.full_url, req.get_method(), req.headers.get("Authorization"), req.data))
            return FakeResp()

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=0)
        with mock.patch("urllib.request.urlopen", fake_urlopen):
            out = client.request("POST", "/threads", {"a": 1})
        self.assertEqual(out, {"id": "t1"})
        self.assertEqual(calls[0][0], "https://example.test/api/v1/threads")
        self.assertEqual(calls[0][1], "POST")
        self.assertEqual(calls[0][2], "Bearer k")
        self.assertEqual(calls[0][3], b'{"a": 1}')

    def test_request_retries_429_then_succeeds(self):
        import io
        import urllib.error

        calls = []

        class FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b'{"id": "t2"}'

        def fake_urlopen(req, timeout=None, context=None):
            calls.append(req.full_url)
            if len(calls) == 1:
                raise urllib.error.HTTPError(req.full_url, 429, "Too Many Requests", {},
                                             io.BytesIO(b'{"error": "rate limit"}'))
            return FakeResp()

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=1)
        with mock.patch("urllib.request.urlopen", fake_urlopen), \
                mock.patch("time.sleep") as sleep:
            out = client.request("GET", "/threads/t1")
        self.assertEqual(out, {"id": "t2"})
        self.assertEqual(len(calls), 2)
        sleep.assert_called_once_with(2)

    def test_messages_follow_cursor_pages(self):
        calls = []
        pages = [
            {"items": [{"id": "m1"}, {"id": "m2"}], "cursor": "c1"},
            {"items": [{"id": "m3"}], "cursor": None},
        ]

        def fake_request(method, path, body=None):
            calls.append(path)
            return pages[len(calls) - 1]

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=0)
        with mock.patch.object(client, "request", fake_request):
            msgs = client.messages("t1", limit=2)
        self.assertEqual([m["id"] for m in msgs], ["m1", "m2", "m3"])
        self.assertEqual(calls, ["/threads/t1/messages?limit=2",
                                 "/threads/t1/messages?limit=2&after=c1"])

    def test_messages_stop_on_empty_page_with_changing_cursor(self):
        calls = []

        def fake_request(method, path, body=None):
            calls.append(path)
            return {"items": [], "cursor": "c%d" % len(calls)}

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=0)
        with mock.patch.object(client, "request", fake_request):
            msgs = client.messages("t1")
        self.assertEqual(msgs, [])
        self.assertEqual(len(calls), 1)

    def test_messages_hard_page_cap(self):
        calls = []

        def fake_request(method, path, body=None):
            calls.append(path)
            n = len(calls)
            return {"items": [{"id": "m%d" % n}], "cursor": "c%d" % n}

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=0)
        with mock.patch.object(client, "request", fake_request):
            msgs = client.messages("t1", max_pages=2)
        self.assertEqual(len(calls), 2)
        self.assertEqual([m["id"] for m in msgs], ["m1", "m2"])

    def test_messages_max_items_cap(self):
        calls = []

        def fake_request(method, path, body=None):
            calls.append(path)
            n = len(calls)
            return {"items": [{"id": "a%d" % n}, {"id": "b%d" % n}], "cursor": "c%d" % n}

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=0)
        with mock.patch.object(client, "request", fake_request):
            msgs = client.messages("t1", max_items=3)
        self.assertEqual([m["id"] for m in msgs], ["a1", "b1", "a2"])
        self.assertEqual(len(calls), 2)

    def test_messages_after_resumes_from_cursor(self):
        calls = []

        def fake_request(method, path, body=None):
            calls.append(path)
            return {"items": [{"id": "m9"}], "cursor": None}

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=0)
        with mock.patch.object(client, "request", fake_request):
            msgs = client.messages("t1", after="c7")
        self.assertEqual([m["id"] for m in msgs], ["m9"])
        self.assertEqual(calls, ["/threads/t1/messages?limit=50&after=c7"])

    def test_messages_stop_when_predicate_ends_walk_early(self):
        calls = []
        pages = [
            {"items": [{"id": "m1"}], "cursor": "c1"},
            {"items": [{"id": "m2", "hit": True}], "cursor": "c2"},
            {"items": [{"id": "m3"}], "cursor": None},
        ]

        def fake_request(method, path, body=None):
            calls.append(path)
            return pages[len(calls) - 1]

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=0)
        with mock.patch.object(client, "request", fake_request):
            msgs = client.messages("t1", stop_when=lambda items: any(m.get("hit") for m in items))
        self.assertEqual([m["id"] for m in msgs], ["m1", "m2"])
        self.assertEqual(len(calls), 2)

    def test_request_does_not_retry_non_429_http_error(self):
        import io
        import urllib.error

        calls = []

        def fake_urlopen(req, timeout=None, context=None):
            calls.append(req.full_url)
            raise urllib.error.HTTPError(req.full_url, 404, "Not Found", {}, io.BytesIO(b"missing"))

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=3)
        with mock.patch("urllib.request.urlopen", fake_urlopen), \
                mock.patch("time.sleep") as sleep:
            with self.assertRaises(capy.CapyError) as ctx:
                client.request("GET", "/threads/nope")
        self.assertEqual(len(calls), 1)
        sleep.assert_not_called()
        self.assertIn("HTTP 404", str(ctx.exception))

    def test_http_error_body_is_closed(self):
        import io
        import urllib.error

        bodies = []

        def fake_urlopen(req, timeout=None, context=None):
            body = io.BytesIO(b'{"error": "boom"}')
            bodies.append(body)
            raise urllib.error.HTTPError(req.full_url, 500, "Server Error", {}, body)

        client = capy.CapyClient("k", "https://example.test/api/v1", retries=0)
        with mock.patch("urllib.request.urlopen", fake_urlopen):
            with self.assertRaises(capy.CapyError):
                client.request("GET", "/threads/nope")
        self.assertTrue(bodies[0].closed, "HTTPError wraps a temp file: the body must be closed")


if __name__ == "__main__":
    unittest.main()
