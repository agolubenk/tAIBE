#!/usr/bin/env python3
"""glm_funnel_log.py: start/end пишут квоту в журнал glm_quota и строку проверки; токены — из транскриптов сессии и
её субагентов в окне проверки, сообщение по частям — один раз; отчёт считает кредиты, чистые замеры, находки; квота
неизвестна — журнал работает. Сеть и ключ подменены. Запуск: python3 .claude/scripts/test_glm_funnel_log.py
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import glm_funnel_log as F  # noqa: E402


def quota(week, h5=0):
    return lambda: {"level": "pro", "week": {"used": week}, "h5": {"used": h5}}


def msg(ts, mid, model, inp, out, cache=0):
    return json.dumps({"type": "assistant", "timestamp": ts, "message": {
        "id": mid, "model": model, "usage": {"input_tokens": inp, "output_tokens": out,
                                             "cache_read_input_tokens": cache}}})


class FunnelLogTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        self.log, self.home = d / "funnel.jsonl", d / "glm"
        (self.home / "sessions").mkdir(parents=True)
        (self.home / "sessions" / f"{os.getpid()}.json").write_text("{}")  # одна живая сессия GLM
        proj = self.home / "projects" / "-repo"
        (proj / "sid1" / "subagents").mkdir(parents=True)
        (proj / "sid1.jsonl").write_text("\n".join([
            msg("2026-12-19T10:00:30Z", "m1", "glm-5.3", 1000, 50, cache=4000),
            msg("2026-12-19T10:00:31Z", "m1", "glm-5.3", 1000, 50, cache=4000),   # то же сообщение частями
            msg("2026-12-19T09:00:00Z", "m0", "glm-5.3", 9999, 9999)]) + "\n")   # до проверки — мимо
        (proj / "sid1" / "subagents" / "agent-a.jsonl").write_text(
            msg("2026-12-19T10:01:00Z", "s1", "glm-5.3-flash", 3000, 400) + "\n")
        self.env = mock.patch.dict(os.environ, {"GLM_CODE_HOME": str(self.home), "CLAUDE_CODE_SESSION_ID": "sid1",
                                                "GLM_LEDGER": str(d / "quota.jsonl")})
        self.env.start()
        self.ledger = mock.patch.object(F.Q, "LEDGER", d / "quota.jsonl")
        self.ledger.start()

    def tearDown(self):
        self.ledger.stop()
        self.env.stop()
        self.tmp.cleanup()

    def test_start_end_report(self):
        t0 = 1797674400.0  # 2026-12-19 10:00 UTC, суббота — не пик
        cid = F.start("641", "TB-1", quota=quota(1000), now=lambda: t0, path=self.log)
        row = F.end(cid, "changes", {"found": 5, "accepted": 2, "rejected": 3}, quota=quota(1600),
                    now=lambda: t0 + 600, path=self.log)
        self.assertEqual((row["credits"], row["seconds"]), (600, 600))
        self.assertEqual(row["tokens"]["glm-5.3"], {"in": 1000, "cache": 4000, "out": 50, "calls": 1})
        self.assertEqual(row["tokens"]["glm-5.3-flash"]["out"], 400)
        labels = [json.loads(ln)["label"] for ln in (Path(self.tmp.name) / "quota.jsonl").read_text().splitlines()]
        self.assertEqual(labels, [f"funnel-{cid}:start", f"funnel-{cid}:end"])
        text = F.report(path=self.log, now=lambda: t0 + 700)
        self.assertIn("закончено 1", text)
        self.assertIn("медиана 600", text)
        self.assertIn("чистых замеров (одна сессия GLM) 1", text)
        self.assertIn("принято 2 (40 %)", text)
        self.assertIn("В час пик (GLM-5.3 ×3): 0 из 1", text)

    def test_unknown_quota_and_aborted_check(self):
        cid = F.start("0", "", quota=lambda: None, now=lambda: 100.0, path=self.log)
        row = F.end(cid, "aborted", {}, quota=lambda: None, now=lambda: 160.0, path=self.log)
        self.assertIsNone(row["credits"])
        self.assertIn("прервано 1", F.report(path=self.log, now=lambda: 200.0))
        self.assertIn("проверок нет", F.report(path=Path(self.tmp.name) / "none.jsonl", now=lambda: 200.0))

    def test_check_without_end_still_counts_tokens(self):
        t0 = 1797674400.0
        F.start("642", "", quota=quota(1000), now=lambda: t0, path=self.log)  # роль не вызвала end
        text = F.report(path=self.log, now=lambda: t0 + 7200)
        self.assertIn("без конца 1", text)
        self.assertIn("Без end: 1 (PR 642); выход токенов за их окна (до 3 ч) — 450", text)

    def test_flag_is_not_a_value(self):
        with mock.patch.object(F, "start", return_value="x") as st, mock.patch("builtins.print"):
            F.main(["start", "--pr", "--card", "TB-1"])
        st.assert_called_once_with("", "TB-1")


if __name__ == "__main__":
    unittest.main()
