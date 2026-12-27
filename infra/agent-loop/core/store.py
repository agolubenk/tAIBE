"""Журнал круга: append-only JSONL, один файл на всё состояние (stdlib)."""
import json
import os
import time

KINDS = ("cycle", "thought", "ask", "answer", "owner_note", "permit", "permit_decision")


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class Journal:
    def __init__(self, root):
        self.root = root
        self.path = os.path.join(root, "journal.jsonl")
        os.makedirs(root, exist_ok=True)

    def append(self, rec):
        if rec.get("kind") not in KINDS:
            raise ValueError(f"неизвестный вид записи: {rec.get('kind')!r}")
        rec.setdefault("at", now_iso())
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        return rec

    def records(self):
        if not os.path.exists(self.path):
            return []
        out = []
        with open(self.path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    out.append(json.loads(line))
        return out

    def next_id(self, prefix, kind):
        n = sum(1 for r in self.records() if r.get("kind") == kind)
        return f"{prefix}-{n + 1:06d}"


def by_kind(records, kind):
    return [r for r in records if r.get("kind") == kind]


def answered_ids(records):
    return {r["ask"] for r in by_kind(records, "answer") if r.get("ask")}


def open_asks(records):
    done = answered_ids(records)
    return [r for r in by_kind(records, "ask") if r["id"] not in done]


def decided_permit_ids(records):
    return {r["permit"] for r in by_kind(records, "permit_decision") if r.get("permit")}


def pending_permits(records):
    decided = decided_permit_ids(records)
    return [r for r in by_kind(records, "permit") if r["id"] not in decided]


def permit_status(records, permit_id):
    for r in by_kind(records, "permit_decision"):
        if r.get("permit") == permit_id:
            return r
    return None


def thoughts_of_cycle(records, cycle_id):
    return [r for r in by_kind(records, "thought") if r.get("cycle") == cycle_id]


def last_cycle_id(records):
    cycles = by_kind(records, "cycle")
    return cycles[-1]["id"] if cycles else None


def owner_input(records, limit=6):
    """Последние ответы владельца и заметки — вход следующего цикла."""
    items = [r for r in records if r.get("kind") in ("answer", "owner_note")]
    return items[-limit:]
