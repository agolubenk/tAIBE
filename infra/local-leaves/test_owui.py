#!/usr/bin/env python3
"""test_owui.py: active_chats reads the new runs route and falls back to the old tasks route.

Run: python3 -I infra/local-leaves/test_owui.py
"""
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import owui  # noqa: E402


class ActiveChatsTest(unittest.TestCase):
    def test_new_runs_route(self):
        paths = []

        def fake_ok(method, path):
            paths.append((method, path))
            if path == "/api/v1/runs":
                return {"runs": [1, 2]}
            raise owui.ServiceError("unexpected path")

        with mock.patch.object(owui, "_ok", fake_ok):
            self.assertEqual(owui.active_chats(), [1, 2])
        self.assertEqual(paths, [("GET", "/api/v1/runs")])

    def test_falls_back_to_old_tasks_route(self):
        def fake_ok(method, path):
            if path == "/api/v1/runs":
                raise owui.ServiceError("404")
            if path == "/api/tasks":
                return {"tasks": ["t-1"]}
            raise owui.ServiceError("unexpected path")

        with mock.patch.object(owui, "_ok", fake_ok):
            self.assertEqual(owui.active_chats(), ["t-1"])

    def test_no_route_gives_empty_list_and_warns_once(self):
        calls = []

        def fake_ok(method, path):
            calls.append(path)
            raise owui.ServiceError("not a JSON object: <!doctype html>")

        owui._TASKS_WARNED.clear()
        with mock.patch.object(owui, "_ok", fake_ok):
            self.assertEqual(owui.active_chats(), [])
            self.assertEqual(owui.active_chats(), [])
        self.assertEqual(len(calls), 4)
        self.assertEqual(len(owui._TASKS_WARNED), 1)


if __name__ == '__main__':
    unittest.main()
