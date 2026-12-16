#!/usr/bin/env python3
"""lmstudio_client.py: Inkling-2-Mini в LM Studio — мало памяти Mac → пропуск с причиной без вызова; ответ после
</think>; сбой сети и ответ без choices → неуспех. HTTP подменён. Запуск: python3 infra/ai-council/selftest_lmstudio_client.py
"""
import sys
import unittest
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lmstudio_client as lm  # noqa: E402


class LmStudioClientTest(unittest.TestCase):
    def client(self, answer=None, exc=None, avail=30.0):
        self.calls = []

        def post(body):
            self.calls.append(body)
            if exc:
                raise exc
            return answer
        return lm.LmStudioClient(post=post, snapshot={"avail_gb": avail, "swap_free_gb": 1.0, "pressure": 1})

    def test_low_memory_skips_without_a_call(self):
        res = self.client(avail=7.9).chat("s", "pr_review.целостность и цель", "lensmap", [])
        self.assertFalse(res.ok)
        self.assertIn("мало памяти", res.error)
        self.assertEqual(self.calls, [])

    def test_answer_after_think_and_jit_ttl(self):
        ans = {"choices": [{"message": {"content": '<think>смотрю</think>{"verdict": "accept"}'}, "finish_reason": "stop"}]}
        res = self.client(ans).chat("s", "p", "lensmap", [{"role": "user", "content": "x"}])
        self.assertEqual((res.ok, res.text), (True, '{"verdict": "accept"}'))
        self.assertEqual((self.calls[0]["model"], self.calls[0]["ttl"]), (lm.MODEL, lm.TTL))  # модель выгрузится сама

    def test_loaded_model_skips_the_memory_gate(self):
        ans = {"choices": [{"message": {"content": '{"verdict": "accept"}'}}]}
        client = self.client(ans, avail=30.0)
        self.assertTrue(client.chat("s", "p", "", []).ok)
        client._snapshot = {"avail_gb": 5.0}  # 17 ГБ уже заняла сама модель
        self.assertTrue(client.chat("s", "p", "", []).ok)
        self.assertEqual(len(self.calls), 2)

    def test_failures(self):
        self.assertIn("LM Studio", self.client(exc=urllib.error.URLError("refused")).chat("s", "p", "", []).error)
        self.assertIn("без choices", self.client({"error": "no model"}).chat("s", "p", "", []).error)
        empty = {"choices": [{"message": {"content": ""}, "finish_reason": "length"}]}
        self.assertIn("length", self.client(empty).chat("s", "p", "", []).error)


if __name__ == "__main__":
    unittest.main()
