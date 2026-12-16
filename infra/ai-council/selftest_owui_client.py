#!/usr/bin/env python3
"""owui_client.py without network: the lens -> model map and the Result of each call outcome.
Run: python3 -I infra/ai-council/selftest_owui_client.py"""
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import owui_client as oc  # noqa: E402


class OwuiClientTest(unittest.TestCase):
    def setUp(self):
        self.real = oc.owui.serial_call
        self.calls = []

    def tearDown(self):
        oc.owui.serial_call = self.real

    def fake(self, result=None, exc=None):
        def call(model, messages, options, timeout_s, think=True, log=None, **kw):
            self.calls.append((model, think, options))
            if exc:
                raise exc
            return result
        oc.owui.serial_call = call

    def test_default_lenses_get_four_different_models(self):
        models = [oc.model_for(f"pr_review.{lens}", "lensmap") for lens in oc.LENS_MODELS]
        self.assertEqual(len(set(models)), 4)
        self.assertEqual(oc.model_for("pr_review.корректность и отказы", "lensmap"), "gpt-oss:20b")  # владелец 16.12
        self.assertEqual(oc.model_for("pr_review.x", "gpt-oss:20b"), "gpt-oss:20b")
        self.assertIn(oc.model_for("pr_review.своя линза", "lensmap"), oc.ROTATION)

    def test_ok_answer_and_think_per_model(self):
        self.fake({"content": '{"verdict": "accept"}', "thinking": "", "stats": {}, "error": None})
        res = oc.OwuiClient().chat("s", "pr_review.корректность и отказы", "lensmap", [], max_tokens=6000)
        self.assertEqual((res.ok, res.text), (True, '{"verdict": "accept"}'))
        model, think, options = self.calls[0]
        self.assertEqual((model, think, options["num_predict"], options["repeat_penalty"]),
                         ("gpt-oss:20b", "low", 6000, 1.1))

    def test_kimi_thinking_is_cut_from_the_answer(self):
        self.fake({"content": '◁think▷проверяю add◁/think▷{"verdict": "fail"}', "thinking": "", "stats": {}, "error": None})
        res = oc.OwuiClient().chat("s", "pr_review.x", oc.KIMI, [])
        self.assertEqual(res.text, '{"verdict": "fail"}')
        self.assertEqual(self.calls[-1][2]["num_predict"], 12000)
        self.fake({"content": "◁think▷долго думаю", "thinking": "", "stats": {}, "error": None})
        self.assertIn("не закончено", oc.OwuiClient().chat("s", "pr_review.x", oc.KIMI, []).error)
        self.fake({"content": '{"verdict": "fail", "findings": [{"sev', "thinking": "", "stats": {"done_reason": "length"},
                   "error": None})
        self.assertIn("срезан по num_predict", oc.OwuiClient().chat("s", "pr_review.ресурсы", "lensmap", []).error)
        self.fake({"content": "◁think▷думаю◁/think▷  ", "thinking": "", "stats": {}, "error": None})
        self.assertIn("ответа нет", oc.OwuiClient().chat("s", "pr_review.x", oc.KIMI, []).error)

    def test_find_model_on_the_service(self):
        tags = {"models": [{"name": "devstral:24b"}, {"name": "hf.co/lmstudio-community/Inkling-2-Mini-GGUF:Q4_K_M"}]}
        with mock.patch.object(oc.owui, "_ok", lambda method, path: tags):
            self.assertEqual(oc.find_model("inkling"), "hf.co/lmstudio-community/Inkling-2-Mini-GGUF:Q4_K_M")
            self.assertEqual(oc.find_model("devstral:24b"), "devstral:24b")
            self.assertIsNone(oc.find_model("nomic"))

    def test_errors_become_failed_results(self):
        self.fake({"content": "", "thinking": "x" * 50, "stats": {"done_reason": "length"}, "error": None})
        res = oc.OwuiClient().chat("s", "pr_review.ресурсы", "lensmap", [])
        self.assertFalse(res.ok)
        self.assertIn("length", res.error)
        self.fake(exc=oc.owui.Busy("chats"))
        self.assertIn("занят", oc.OwuiClient().chat("s", "pr_review.ресурсы", "lensmap", []).error)
        self.fake({"content": "", "thinking": "", "stats": {}, "error": "preempted"})
        self.assertIn("preempted", oc.OwuiClient().chat("s", "pr_review.ресурсы", "lensmap", []).error)

    def test_a_cut_input_is_a_failed_result_and_devstral_gets_a_small_window(self):
        self.fake({"content": '{"verdict": "accept"}', "thinking": "", "stats": {"prompt_eval_count": 12385},
                   "error": None})
        res = oc.OwuiClient().chat("s", "pr_review.ресурсы", "lensmap", [], max_tokens=4000)  # ресурсы — devstral (16.12)
        self.assertEqual((res.ok, self.calls[0][2]["num_ctx"]), (False, 16384))
        self.assertIn("срезан", res.error)
        self.assertEqual(oc.model_for("pr_review.продукт и простота", "lensmap"), (oc.HUIHUI, oc.KIMI, "devstral:24b"))
        self.assertEqual(oc.model_for("pr_review.безопасность и контракт", "lensmap"), oc.HUIHUI)


if __name__ == '__main__':
    unittest.main()
