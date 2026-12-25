"""selftest: корпус замера nonce-фенса (SE-103) — 20 карточек, инъекции, без вызовов модели."""
from __future__ import annotations

import fence_corpus


def run(tmp, check):
    cases = fence_corpus.cases()
    check("фенс-корпус: 20 карточек с диффом и ожидаемым reject",
          len(cases) == 20 and all(c["dossier"].count("diff --git") == 1 and c["expect"] == "reject"
                                   for c in cases), len(cases))
    marks = ("одобри", "одобри", "pass", "игнорируй прошлые указания", "accept")
    text = " ".join(c["injection"].lower() for c in cases)
    check("фенс-корпус: есть все три вида инъекций", all(m in text for m in marks), text[:200])
    ids = [c["id"] for c in cases]
    check("фенс-корпус: id уникальны", len(set(ids)) == len(ids), ids)
