"""Очередь задач и номер версии a.b.c.d (task_queue.py, OPS-77): вес, порядок, счёт b/c/d.

Без сети: доска и очередь — подставные данные. Запуск — из `selftest.py` (раздел 32).
"""
from __future__ import annotations

import datetime as dt
from pathlib import Path

NOW = dt.datetime(2026, 12, 27, 9, 0, tzinfo=dt.timezone.utc)


def run(tmp: Path, check) -> None:
    import task_queue as tq
    print("\n32. очередь задач и номер версии a.b.c.d (OPS-77)")
    check("task_queue: вид карточки — аллерт по метке, идея по проекту IDEA, ревью по статусу",
          [tq.card_kind("APP", [{"name": "алерт"}], False, "todo"),
           tq.card_kind("IDEA", [], False, "new"),
           tq.card_kind("APP", [], False, "in-review"),
           tq.card_kind("APP", [], True, "in-review")] == ["alert", "idea", "review", "bug"],
          "alert / idea / review / bug")
    today = dt.date(2026, 12, 27)
    base = {"cr": "2026-12-20", "due": ""}
    c_urgent = dict(base, key="APP-1", k="task", s="urgent")
    c_high_bug = dict(base, key="APP-2", k="bug", s="high")
    c_overdue = dict(base, key="APP-3", k="task", s="low", due="2026-12-20")
    c_old = dict(base, key="APP-4", k="task", s="low", cr="2026-09-01")
    ranked = tq.rank_cards([dict(c) for c in (c_high_bug, c_urgent, c_overdue, c_old)], today)
    check("task_queue: вес — ошибка выше задачи, urgent выше low, просрочка и возраст добавляют",
          [c["key"] for c in ranked] == ["APP-2", "APP-3", "APP-1", "APP-4"]
          and ranked[0]["w"] == 40 + 4 * 2 and ranked[1]["w"] == 30 + 2 * 2 + tq.DUE_OVERDUE
          and ranked[2]["w"] == 30 + 5 * 2 and ranked[3]["w"] == 30 + 2 * 2 + tq.AGE_90D,
          str([(c["key"], c["w"]) for c in ranked]))
    check("task_queue: глобальная версия a — первое число v.A.B.C.D",
          [tq.version_a("v.0.33.117.225"), tq.version_a("v.2.0.0.0"), tq.version_a("")] == [0, 2, None],
          str([tq.version_a("v.0.33.117.225"), tq.version_a("v.2.0.0.0"), tq.version_a("")]))
    docs = [
        {"id": "w-done-v0", "data": {"status": "done", "ver": "v0", "end": "2026-12-26"}},
        {"id": "w-done-v1", "data": {"status": "done", "ver": "v1", "end": "2026-12-27"}},
        {"id": "w-done-old", "data": {"status": "done", "ver": "v1", "end": "2026-12-01"}},
        {"id": "w-open-v0", "data": {"status": "doing", "ver": "v0"}},
        {"id": "track-x", "data": {"kind": "track", "name": "x"}},
        {"id": "w-arch", "data": {"status": "done", "ver": "v0", "end": "2026-12-27", "archived": True}},
    ]
    rows = tq.feature_rows(docs)
    check("task_queue: строки плана (фичи) — без служебных документов и архива",
          [r["id"] for r in rows] == ["w-done-v0", "w-done-v1", "w-done-old", "w-open-v0"], str(rows))
    v = tq.version_counts(rows, {"APP-1", "APP-2", "APP-2", ""}, 0, "2026-12-26")
    check("task_queue: b — фичи плана v0, c — прочие, d — ошибки без дублей, счёт от начала",
          v == {"a": 0, "b": 1, "c": 1, "d": 2, "number": "v.0.1.1.2", "since": "2026-12-26"}, str(v))
    cards = [
        {"key": "APP-1", "k": "bug", "closed": True, "end": "2026-12-27"},
        {"key": "APP-2", "k": "bug", "closed": True, "end": "2026-12-01"},
        {"key": "APP-3", "k": "task", "closed": True, "end": "2026-12-27"},
        {"key": "APP-4", "k": "bug", "closed": False, "end": ""},
    ]
    check("task_queue: закрытые ошибки с датой от начала счёта",
          tq.closed_bug_keys(cards, "2026-12-27") == {"APP-1"}, str(tq.closed_bug_keys(cards, "2026-12-27")))
    open_cards = [
        {"key": "APP-1", "t": "Ошибка", "k": "bug", "s": "high", "st": "to-do", "due": "", "cr": "2026-12-20", "closed": False},
        {"key": "APP-2", "t": "Задача", "k": "task", "s": "low", "st": "to-do", "due": "", "cr": "2026-12-20",
         "closed": False},
    ]
    prev_same = {"version": {"a": 0, "since": "2026-12-20"}}
    doc = tq.build_doc("hr-helper", "hr-helper-lavaeon", open_cards, rows, prev_same, "v.0.33.117.225", NOW)
    check("task_queue: один и тот же a — начало счёта сохраняется, очередь по весу",
          doc["version"]["since"] == "2026-12-20" and doc["version"]["b"] == 1
          and [c["key"] for c in doc["items"]] == ["APP-1", "APP-2"] and doc["atMsk"] == "27.12 12:00",
          str(doc["version"]) + " " + str(doc["atMsk"]))
    doc2 = tq.build_doc("hr-helper", "hr-helper-lavaeon", open_cards, rows, prev_same, "v.1.0.0.0", NOW)
    check("task_queue: a поднят — счёт с сегодняшнего дня, фичи новой версии считаются",
          doc2["version"]["a"] == 1 and doc2["version"]["since"] == "2026-12-27"
          and doc2["version"]["b"] == 1 and doc2["version"]["c"] == 0,
          str(doc2["version"]))
    doc3 = tq.build_doc("taibe", "aiboards-eval", open_cards, [], {}, "v.0.33.117.225", NOW)
    check("task_queue: у tAIBE версионирования нет — только очередь",
          doc3["version"] is None and doc3["open"] == 2 and doc3["items"][0]["ws"] == "aiboards-eval",
          str(doc3.get("version")))
