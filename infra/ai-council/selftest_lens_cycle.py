#!/usr/bin/env python3
"""lens_cycle.py: цикл согласования моделей на линзе — согласие, вето с уликой и без, оспаривание, выбывание после двух
сорванных ходов, прежние неудачи в каждом ходе и между прогонами, бюджет окна, потолок кругов. Модели подменены.
Запуск: python3 infra/ai-council/selftest_lens_cycle.py
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lens_cycle as lc  # noqa: E402
import owui_client as oc  # noqa: E402
from opencode_client import Result  # noqa: E402

TASK = ("Линза: продукт и простота.\n\nОписание PR:\nцель\n\nДифф:\ndiff --git a/eval/tools/glm_wake.py b/eval/tools/glm_wake.py\n"
        "+++ b/eval/tools/glm_wake.py\n+def week_note(st, text, now, note):\n+    when = reset_at(text)\n")
MSGS = [{"role": "system", "content": "Ты — рецензент."}, {"role": "user", "content": TASK}]
MODELS = ("hf.co/x/Huihui-Q:1", "hf.co/y/Kimi-VL:2", "devstral:24b")
QUOTE = "when = reset_at(text)"  # строка диффа — улика согласия
F1 = {"severity": "major", "where": "eval/tools/glm_wake.py:2", "scenario": "reset_at не определена", "fix": "импорт"}


def turn(votes=(), new=()):
    return Result(True, text=json.dumps({"votes": list(votes), "new": list(new)}, ensure_ascii=False))


class Fake:
    def __init__(self, script, room=None):
        self.script = {k: list(v) for k, v in script.items()}
        self.calls, self.log_lines = [], []
        if room:
            self.room = lambda model, max_tokens: room
        self.log = self.log_lines.append

    def chat(self, scope, purpose, model, messages, temperature=0.2, max_tokens=4000):
        self.calls.append((lc.short(model), messages))
        queue = self.script.get(lc.short(model)) or []
        return queue.pop(0) if queue else turn()


class LensCycleTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def run_cycle(self, fake, scope="taibe:pr-7"):
        res = lc.run(fake, scope, "pr_review.продукт и простота", MODELS, MSGS, state_dir=self.dir)
        return res, (json.loads(res.text) if res.ok else None)

    def test_consensus_in_one_round(self):
        fake = Fake({"huihui": [turn(new=[F1])], "kimi": [turn([{"id": "F1", "vote": "agree", "evidence": QUOTE}])],
                     "devstral": [turn([{"id": "F1", "vote": "agree", "evidence": QUOTE}])]})
        res, out = self.run_cycle(fake)
        self.assertEqual(len(fake.calls), 3)
        self.assertEqual((out["verdict"], out["findings"][0]["state"]), ("fail", "подтверждена"))
        self.assertIn("согласие", out["checked"][0])
        for _who, msgs in fake.calls:  # исходная задача — в каждом ходе целиком
            self.assertEqual(msgs[1]["content"], TASK)

    def test_veto_with_evidence_strikes_and_is_fed_back(self):
        veto = {"id": "F1", "vote": "veto", "reason": "функция есть в модуле вне диффа",
                "evidence": "eval/tools/glm_wake.py:69"}
        fake = Fake({"huihui": [turn(new=[F1])], "kimi": [turn([veto])],
                     "devstral": [turn([{"id": "F1", "vote": "agree", "reason": "да"}])]})  # без цитаты — не в счёт
        res, out = self.run_cycle(fake)
        self.assertEqual((out["verdict"], out["findings"]), ("accept", []))
        self.assertIn("снята kimi", fake.calls[2][1][2]["content"])  # следующий ход видит снятие и причину
        self.assertTrue(any("снята" in c for c in out["checked"]))
        # Второй сторонник с цитатой: вето блокирует согласие, но не снимает — спорная, решает следующее звено.
        fake = Fake({"huihui": [turn(new=[F1])], "kimi": [turn([veto])],
                     "devstral": [turn([{"id": "F1", "vote": "agree", "evidence": QUOTE}])]})
        out = self.run_cycle(fake, scope="taibe:pr-9")[1]
        self.assertEqual((out["verdict"], out["findings"][0]["state"]), ("fail", "спорная"))
        self.assertFalse(any("снята kimi" in c for c in out["checked"]))  # в память «не повторять» не попала

    def test_veto_that_repeats_the_finding_address_is_not_evidence(self):
        echo = {"id": "F1", "vote": "veto", "reason": "нет", "evidence": "eval/tools/glm_wake.py:2"}
        fake = Fake({"huihui": [turn(new=[F1])], "kimi": [turn([echo])], "devstral": [turn([echo])]})
        self.assertEqual(self.run_cycle(fake)[1]["findings"][0]["state"], "спорная")

    def test_malformed_turn_is_a_missed_turn(self):
        fake = Fake({"huihui": [turn(new=[F1])], "kimi": [Result(True, text=json.dumps({"votes": 5, "new": {"a": 1}}))] * 3,
                     "devstral": [turn([{"id": "F1", "vote": "agree", "evidence": QUOTE}])]})
        out = self.run_cycle(fake)[1]
        self.assertEqual(out["findings"][0]["state"], "подтверждена")
        self.assertIn("не по протоколу", fake.calls[2][1][2]["content"])

    def test_one_model_answering_is_not_a_negotiation(self):
        down = Result(False, error="503")
        fake = Fake({"huihui": [turn(new=[F1])] * 3, "kimi": [down] * 3, "devstral": [down] * 3})
        res = self.run_cycle(fake)[0]
        self.assertFalse(res.ok)
        self.assertIn("ответили 1 из 3", res.error)

    def test_bare_veto_is_disputed_and_keep_contests_a_strike(self):
        bare = {"id": "F1", "vote": "veto", "reason": "не верю"}
        fake = Fake({"huihui": [turn(new=[F1])], "kimi": [turn([bare])], "devstral": [turn([{"id": "F1", "vote": "agree", "evidence": QUOTE}])]})
        self.assertEqual(self.run_cycle(fake)[1]["findings"][0]["state"], "спорная")
        veto = {"id": "F1", "vote": "veto", "reason": "есть", "evidence": "glm_wake.py:69"}
        keep = {"id": "F1", "vote": "keep", "reason": "вызов есть", "evidence": "`when = reset_at(text)`"}
        fake = Fake({"huihui": [turn(new=[F1])], "kimi": [turn([veto])], "devstral": [turn([keep])]})
        res, out = self.run_cycle(fake, scope="taibe:pr-8")
        self.assertEqual((out["verdict"], out["findings"][0]["state"]), ("fail", "спорная"))

    def test_agree_without_a_quote_does_not_confirm(self):
        lazy = {"id": "F1", "vote": "agree", "reason": "согласен", "evidence": "eval/tools/glm_wake.py:2"}
        fake = Fake({"huihui": [turn(new=[F1])], "kimi": [turn([lazy])], "devstral": [turn([lazy])]})
        out = self.run_cycle(fake)[1]
        self.assertEqual(out["findings"][0]["state"], "открыта")
        self.assertIn("без улики", fake.calls[2][1][2]["content"])

    def test_a_late_finding_gets_a_second_round(self):
        f2 = {**F1, "where": "eval/tools/glm_wake.py:3", "scenario": "другое"}
        agree = lambda *ids: turn([{"id": i, "vote": "agree", "evidence": QUOTE} for i in ids])  # noqa: E731
        fake = Fake({"huihui": [turn(new=[F1]), agree("F1", "F2")], "kimi": [agree("F1"), agree("F1", "F2")],
                     "devstral": [turn([{"id": "F1", "vote": "agree", "evidence": QUOTE}], new=[f2])]})
        res, out = self.run_cycle(fake)
        self.assertEqual(len(fake.calls), 5)  # huihui, kimi, devstral, huihui, kimi — devstral автор F2
        self.assertEqual([f["state"] for f in out["findings"]], ["подтверждена", "подтверждена"])

    def test_failed_turns_are_fed_back_and_the_model_drops_out(self):
        cut = Result(False, error="ответ срезан по num_predict 12000")
        fake = Fake({"huihui": [turn(new=[F1]), turn()], "kimi": [cut, cut],
                     "devstral": [turn([{"id": "F1", "vote": "agree", "evidence": QUOTE}]), turn()]})
        res, out = self.run_cycle(fake)
        self.assertIn("ход kimi сорван", fake.calls[2][1][2]["content"])
        self.assertEqual([w for w, _ in fake.calls].count("kimi"), 2)
        self.assertEqual(out["findings"][0]["state"], "подтверждена")

    def test_prior_failures_reach_the_next_run_and_other_prs(self):
        veto = {"id": "F1", "vote": "veto", "reason": "функция есть в модуле", "evidence": "glm_wake.py:69"}
        self.run_cycle(Fake({"huihui": [turn(new=[F1])], "kimi": [turn([veto])], "devstral": [turn()]}))
        again = Fake({})
        self.run_cycle(again)
        self.assertIn("прошлый прогон этого PR", again.calls[0][1][2]["content"])
        other = Fake({})
        self.run_cycle(other, scope="taibe:pr-9")
        self.assertIn("другой PR", other.calls[0][1][2]["content"])

    def test_small_window_drops_old_failures_but_never_the_task(self):
        lc.Store(self.dir, "taibe:pr-7", "продукт и простота", TASK).save(["F9 (x) снята kimi: «старое»"], [])
        fake = Fake({}, room=(len(TASK) + len(lc.PROTOCOL) + 200) // lc.CHARS_PER_TOKEN)
        self.run_cycle(fake)
        first = fake.calls[0][1]
        self.assertEqual(first[1]["content"], TASK)
        self.assertNotIn("старое", first[2]["content"])

    def test_round_cap_and_no_answers(self):
        new = lambda n: turn(new=[{**F1, "where": f"eval/tools/glm_wake.py:{n}"}])  # noqa: E731
        fake = Fake({m: [new(i * 10 + k) for k in range(3)] for i, m in enumerate(("huihui", "kimi", "devstral"))})
        res, out = self.run_cycle(fake)
        self.assertEqual(len(fake.calls), 9)
        self.assertIn("без согласия", out["checked"][0])
        down = Fake({m: [Result(False, error="524")] * 2 for m in ("huihui", "kimi", "devstral")})
        self.assertFalse(self.run_cycle(down, scope="taibe:pr-10")[0].ok)

    def test_parse_turn(self):
        self.assertEqual(lc._parse('Вот ответ:\n```json\n{"votes": [], "new": []}\n```')["new"], [])
        self.assertEqual(lc._parse('{"votes": [{"id": "F1", "vote": "agree", "reason": "строка\nдве"}], "new": []} хвост')
                         ["votes"][0]["id"], "F1")
        self.assertIsNone(lc._parse('{"verdict": "accept"}'))
        self.assertIsNone(lc._parse('{"votes": 5, "new": []}'))
        self.assertIsNone(lc._parse("не JSON"))

    def test_evidence_rules(self):
        paths = lc.diff_paths(TASK)
        self.assertTrue(lc.evidence_ok("glm_wake.py:69", TASK, paths))
        self.assertFalse(lc.evidence_ok("glm_wake.py:69", TASK, paths, "agree"))  # согласие — только цитатой
        self.assertTrue(lc.evidence_ok(QUOTE, TASK, paths, "agree", "eval/tools/glm_wake.py:2"))
        other = TASK + "diff --git a/x.py b/x.py\n+++ b/x.py\n+print('another file line')\n"
        self.assertFalse(lc.evidence_ok("print('another file line')", other, paths, "agree", "eval/tools/glm_wake.py:2"))
        self.assertTrue(lc.evidence_ok("цитата «when = reset_at(text)»", TASK, paths))
        self.assertFalse(lc.evidence_ok("я думаю, что это не так", TASK, paths))


class OwuiIntegrationTest(unittest.TestCase):
    def test_product_lens_runs_the_cycle_on_three_service_models(self):
        seen = []

        def serial_call(name, messages, options, timeout, think=None, log=None):
            seen.append(name)
            body = {"votes": [], "new": [F1] if not seen[:-1] else []} if name == oc.HUIHUI else \
                {"votes": [{"id": "F1", "vote": "agree", "evidence": QUOTE}], "new": []}
            return {"content": json.dumps(body), "thinking": "", "stats": {}, "error": None}

        with tempfile.TemporaryDirectory() as d, mock.patch.object(lc, "STATE", Path(d)), \
                mock.patch.object(oc.owui, "serial_call", serial_call):
            res = oc.OwuiClient().chat("taibe:pr-1", "pr_review.продукт и простота", "lensmap", MSGS)
        self.assertEqual(seen, [oc.HUIHUI, oc.KIMI, "devstral:24b"])
        self.assertEqual(json.loads(res.text)["verdict"], "fail")


if __name__ == "__main__":
    unittest.main()
