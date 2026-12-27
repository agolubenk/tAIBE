import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import agent_loop  # noqa: E402
from core import loop, store  # noqa: E402
from core.roles import ROLES  # noqa: E402

LIAISON = (
    "ВОПРОС: Включаем права на ветку? | ЗАЧЕМ: от этого зависит шаг\n"
    "РАЗРЕШЕНИЕ: обучение локальной модели | ЗАЧЕМ: свой ИИ | РИСК: диск и CPU\n"
)


def make_call(liaison_text=LIAISON, seen=None):
    def call(messages, role):
        if seen is not None:
            seen.append((role["id"], messages[-1]["content"]))
        if role["id"] == "liaison":
            return liaison_text
        return f"мысль {role['id']}"
    return call


class CycleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_cycle_writes_six_thoughts_ask_and_permit(self):
        res = loop.run_cycle(self.root, make_call(), model="test")
        self.assertEqual([t["role"] for t in res["thoughts"]], [r["id"] for r in ROLES])
        self.assertEqual(res["cycle"], "c-000001")
        self.assertEqual(res["ask"]["id"], "a-000001")
        self.assertEqual(res["permits"][0]["id"], "p-000001")
        self.assertEqual(res["permits"][0]["risk"], "диск и CPU")
        st = loop.status(self.root)
        self.assertEqual(st["cycles"], 1)
        self.assertEqual(len(st["open_asks"]), 1)
        self.assertEqual(len(st["pending_permits"]), 1)

    def test_second_cycle_does_not_duplicate_open_ask_or_permit(self):
        call = make_call()
        loop.run_cycle(self.root, call, model="test")
        res = loop.run_cycle(self.root, call, model="test")
        self.assertEqual(res["cycle"], "c-000002")
        self.assertIsNone(res["ask"])
        self.assertEqual(res["permits"], [])
        self.assertEqual(len(store.open_asks(store.Journal(self.root).records())), 1)

    def test_answer_and_owner_note_feed_next_cycle(self):
        loop.run_cycle(self.root, make_call(), model="test")
        loop.answer(self.root, "a-000001", "да, ветку можно")
        loop.owner_note(self.root, "и не трогай прод")
        seen = []
        loop.run_cycle(self.root, make_call(seen=seen), model="test")
        first_prompt = seen[0][1]
        self.assertIn("да, ветку можно", first_prompt)
        self.assertIn("и не трогай прод", first_prompt)
        self.assertIn("Ждёт разрешения p-000001", first_prompt)
        self.assertEqual(store.open_asks(store.Journal(self.root).records()), [])

    def test_answer_unknown_ask_is_error(self):
        with self.assertRaises(ValueError):
            loop.answer(self.root, "a-000099", "текст")

    def test_permit_decision(self):
        loop.run_cycle(self.root, make_call(), model="test")
        loop.decide_permit(self.root, "p-000001", "granted_with_conditions", "только ночью")
        recs = store.Journal(self.root).records()
        self.assertEqual(store.pending_permits(recs), [])
        self.assertEqual(store.permit_status(recs, "p-000001")["conditions"], "только ночью")
        with self.assertRaises(ValueError):
            loop.decide_permit(self.root, "p-000001", "denied")

    def test_liaison_without_ask_creates_nothing(self):
        res = loop.run_cycle(self.root, make_call("Спрашивать нечего: всё в рамках."), model="test")
        self.assertIsNone(res["ask"])
        self.assertEqual(res["permits"], [])
        recs = store.Journal(self.root).records()
        self.assertEqual(store.by_kind(recs, "ask"), [])

    def test_parse_liaison_tolerates_bullets_and_missing_parts(self):
        asks, permits = loop.parse_liaison(
            "- ВОПРОС: а нужен ли деплой?\n* РАЗРЕШЕНИЕ: внешний ключ | ЗАЧЕМ: тест\nмусор"
        )
        self.assertEqual(asks[0]["text"], "а нужен ли деплой?")
        self.assertEqual(asks[0]["why"], "")
        self.assertEqual(permits[0]["topic"], "внешний ключ")
        self.assertEqual(permits[0]["risk"], "")

    def test_cli_dry_run_roundtrip(self):
        self.assertEqual(agent_loop.main(["--root", self.root, "cycle", "--dry"]), 0)
        self.assertEqual(agent_loop.main(["--root", self.root, "answer", "a-000001", "да"]), 0)
        self.assertEqual(agent_loop.main(["--root", self.root, "permit", "p-000001", "granted"]), 0)
        self.assertEqual(agent_loop.main(["--root", self.root, "status"]), 0)
        recs = store.Journal(self.root).records()
        self.assertEqual(len(store.by_kind(recs, "cycle")), 1)
        self.assertEqual(store.open_asks(recs), [])
        self.assertEqual(store.pending_permits(recs), [])

    def test_failed_role_does_not_break_cycle(self):
        good = make_call()

        def call(messages, role):
            if role["id"] == "critic":
                raise RuntimeError("модель не ответила за 120 с")
            return good(messages, role)

        res = loop.run_cycle(self.root, call, model="test")
        self.assertEqual(len(res["thoughts"]), len(ROLES))
        self.assertEqual(res["errors"][0]["role"], "critic")
        self.assertEqual(res["thoughts"][2]["error"], "модель не ответила за 120 с")
        cycle = store.by_kind(store.Journal(self.root).records(), "cycle")[-1]
        self.assertEqual(cycle["status"], "partial")
        self.assertIsNotNone(res["ask"])

    def test_outbox_is_written_and_cleared(self):
        loop.run_cycle(self.root, make_call(), model="test")
        outbox = open(os.path.join(self.root, "outbox.md"), encoding="utf-8").read()
        self.assertIn("a-000001", outbox)
        self.assertIn("p-000001", outbox)
        loop.answer(self.root, "a-000001", "да")
        loop.decide_permit(self.root, "p-000001", "denied")
        outbox = open(os.path.join(self.root, "outbox.md"), encoding="utf-8").read()
        self.assertIn("Открытых вопросов и запросов разрешения нет", outbox)

    def test_facts_file_feeds_context(self):
        with open(os.path.join(self.root, "facts.md"), "w", encoding="utf-8") as f:
            f.write("Факт-маркер: infra/agent-loop существует")
        seen = []
        loop.run_cycle(self.root, make_call(seen=seen), model="test")
        self.assertIn("infra/agent-loop существует", seen[0][1])

    def test_repo_map_names_infra_parts(self):
        text = loop.build_repo_map(agent_loop.REPO)
        self.assertIn("infra/:", text)
        self.assertIn("boards/", text)


if __name__ == "__main__":
    unittest.main()
