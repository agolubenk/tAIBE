"""Один цикл круга: шесть ролей по очереди, вопрос владельцу, запрос разрешения."""
import os
import re

from . import store
from .roles import ROLES

ASK_RE = re.compile(r"^(?:[-*•]\s*)?ВОПРОС:\s*(.+?)(?:\s*\|\s*ЗАЧЕМ:\s*(.*))?$", re.I)
PERMIT_RE = re.compile(
    r"^(?:[-*•]\s*)?РАЗРЕШЕНИЕ:\s*([^|]+?)(?:\s*\|\s*ЗАЧЕМ:\s*([^|]+?))?(?:\s*\|\s*РИСК:\s*(.*))?$",
    re.I,
)

PERMIT_VERDICTS = ("granted", "denied", "granted_with_conditions")
VERDICT_RU = {
    "granted": "разрешено",
    "denied": "запрещено",
    "granted_with_conditions": "разрешено с условиями",
}


def parse_liaison(text):
    asks, permits = [], []
    for raw in (text or "").splitlines():
        line = raw.strip()
        m = ASK_RE.match(line)
        if m:
            asks.append({"text": m.group(1).strip(), "why": (m.group(2) or "").strip()})
            continue
        m = PERMIT_RE.match(line)
        if m:
            permits.append({
                "topic": m.group(1).strip(),
                "why": (m.group(2) or "").strip(),
                "risk": (m.group(3) or "").strip(),
            })
    return asks[:1], permits[:1]


def _read_text(path, max_chars):
    if not os.path.isfile(path):
        return ""
    with open(path, encoding="utf-8") as f:
        text = f.read().strip()
    return text[-max_chars:] if len(text) > max_chars else text


def read_facts(root, max_chars=2500):
    parts = []
    for name in ("facts.md", "repo-map.md"):
        text = _read_text(os.path.join(root, name), max_chars)
        if text:
            parts.append(text)
    return "\n\n".join(parts)


def build_repo_map(repo_root, max_chars=2500):
    """Короткая карта репо для контекста: части, живая память — из CLAUDE.md и списка папок."""
    lines = []
    claude = os.path.join(repo_root, "CLAUDE.md")
    if os.path.isfile(claude):
        with open(claude, encoding="utf-8") as f:
            text = f.read()
        m = re.search(r"^## Parts\s*$(.*?)^## ", text, re.M | re.S)
        if m:
            lines.append(m.group(1).strip())
    infra = os.path.join(repo_root, "infra")
    if os.path.isdir(infra):
        names = sorted(n for n in os.listdir(infra) if os.path.isdir(os.path.join(infra, n)))
        lines.append("infra/: " + ", ".join(names))
    out = "\n".join(lines).strip()
    return out[:max_chars]


def build_context(records, facts="", max_chars=6000):
    parts = []
    if facts:
        parts.append("Факты о проекте:\n" + facts)
    cycles = store.by_kind(records, "cycle")[-2:]
    summaries = []
    for c in cycles:
        liaison = [r for r in store.thoughts_of_cycle(records, c["id"]) if r.get("role") == "liaison"]
        if liaison:
            summaries.append(f"{c['id']}: {liaison[-1]['text']}")
    if summaries:
        parts.append("Прошлые циклы:\n" + "\n".join(summaries))
    for item in store.owner_input(records, 6):
        if item["kind"] == "answer":
            parts.append(f"Ответ владельца на {item['ask']}: {item['text']}")
        else:
            parts.append("Комментарий владельца: " + item["text"])
    for p in store.pending_permits(records):
        parts.append(f"Ждёт разрешения {p['id']}: {p['topic']} (риск: {p.get('risk') or '—'})")
    for a in store.open_asks(records):
        parts.append(f"Вопрос владельцу уже открыт ({a['id']}): {a['text']}")
    text = "\n".join(parts)
    return text[-max_chars:] if len(text) > max_chars else text


def _prompt_for_role(role, ctx, thoughts):
    lines = ["Контекст:", ctx or "(пусто — первый цикл)"]
    if thoughts:
        lines.append("")
        lines.append("Мысли этого цикла:")
        for t in thoughts:
            lines.append(f"- {t['role']}: {t['text']}")
    return [{"role": "system", "content": role["system"]}, {"role": "user", "content": "\n".join(lines)}]


def run_cycle(root, call, model="", dry=False):
    """Один проход шести ролей. call(messages, role) -> текст ответа модели."""
    j = store.Journal(root)
    records = j.records()
    cycle_id = j.next_id("c", "cycle")
    ctx = build_context(records, read_facts(root))
    thoughts = []
    errors = []
    for role in ROLES:
        try:
            text = (call(_prompt_for_role(role, ctx, thoughts), role) or "").strip()
            rec = j.append({"kind": "thought", "cycle": cycle_id, "role": role["id"], "text": text})
        except Exception as e:  # одна упавшая роль не должна ронять цикл
            errors.append({"role": role["id"], "error": str(e)[:300]})
            rec = j.append({
                "kind": "thought", "cycle": cycle_id, "role": role["id"],
                "text": "", "error": str(e)[:300],
            })
        thoughts.append(rec)

    liaison = thoughts[-1].get("text", "")
    asks, permits = parse_liaison(liaison)
    ask_rec = None
    recent_asks = {a["text"].strip().lower() for a in store.by_kind(records, "ask")[-5:]}
    if asks and not store.open_asks(records) and asks[0]["text"].strip().lower() not in recent_asks:
        ask_rec = j.append({"kind": "ask", "id": j.next_id("a", "ask"), "cycle": cycle_id, **asks[0]})
    permit_recs = []
    known_topics = {p["topic"].lower() for p in store.pending_permits(records)}
    known_topics |= {p["topic"].lower() for p in store.by_kind(records, "permit")[-10:]}
    for p in permits:
        if p["topic"].lower() not in known_topics:
            permit_recs.append(j.append({"kind": "permit", "id": j.next_id("p", "permit"), "cycle": cycle_id, **p}))
            known_topics.add(p["topic"].lower())

    j.append({
        "kind": "cycle",
        "id": cycle_id,
        "model": model,
        "dry": dry,
        "status": "ok" if not errors else "partial",
        "errors": errors,
        "thoughts": len(thoughts),
        "ask": ask_rec["id"] if ask_rec else None,
        "permits": [p["id"] for p in permit_recs],
    })
    write_outbox(root)
    return {"cycle": cycle_id, "thoughts": thoughts, "ask": ask_rec, "permits": permit_recs, "errors": errors}


def answer(root, ask_id, text):
    j = store.Journal(root)
    records = j.records()
    if ask_id not in {a["id"] for a in store.open_asks(records)}:
        raise ValueError(f"открытого вопроса {ask_id} нет")
    if not text.strip():
        raise ValueError("пустой ответ")
    rec = j.append({"kind": "answer", "ask": ask_id, "text": text.strip()})
    write_outbox(root)
    return rec


def owner_note(root, text):
    j = store.Journal(root)
    if not text.strip():
        raise ValueError("пустая заметка")
    rec = j.append({"kind": "owner_note", "text": text.strip()})
    write_outbox(root)
    return rec


def decide_permit(root, permit_id, verdict, conditions=""):
    if verdict not in PERMIT_VERDICTS:
        raise ValueError(f"вердикт один из {PERMIT_VERDICTS}")
    j = store.Journal(root)
    records = j.records()
    if permit_id not in {p["id"] for p in store.pending_permits(records)}:
        raise ValueError(f"ожидающего разрешения {permit_id} нет")
    rec = j.append({
        "kind": "permit_decision",
        "permit": permit_id,
        "verdict": verdict,
        "conditions": conditions.strip(),
    })
    write_outbox(root)
    return rec


def status(root):
    j = store.Journal(root)
    records = j.records()
    cycles = store.by_kind(records, "cycle")
    return {
        "cycle": cycles[-1]["id"] if cycles else None,
        "cycles": len(cycles),
        "open_asks": store.open_asks(records),
        "pending_permits": store.pending_permits(records),
        "thoughts": len(store.by_kind(records, "thought")),
        "last_status": cycles[-1].get("status") if cycles else None,
        "last_errors": [e for e in (cycles[-1].get("errors") or [])] if cycles else [],
    }


def outbox_text(root):
    records = store.Journal(root).records()
    asks = store.open_asks(records)
    permits = store.pending_permits(records)
    lines = ["# agent-loop — что ждёт владельца", ""]
    if not asks and not permits:
        lines.append("Открытых вопросов и запросов разрешения нет.")
    for a in asks:
        lines.append(f"## ❓ {a['id']} (цикл {a['cycle']})")
        lines.append(a["text"])
        if a.get("why"):
            lines.append(f"зачем: {a['why']}")
        lines.append("")
    for p in permits:
        lines.append(f"## 🔓 {p['id']} (цикл {p['cycle']})")
        lines.append(p["topic"])
        lines.append(f"зачем: {p.get('why') or '—'} · риск: {p.get('risk') or '—'}")
        lines.append("")
    cycles = store.by_kind(records, "cycle")
    if cycles:
        last = cycles[-1]
        lines.append(f"_последний цикл: {last['id']} ({last.get('status', 'ok')}), всего циклов {len(cycles)}_")
    return "\n".join(lines) + "\n"


def write_outbox(root):
    path = os.path.join(root, "outbox.md")
    with open(path, "w", encoding="utf-8") as f:
        f.write(outbox_text(root))
    return path


def ask_by_id(records, ask_id):
    for a in store.by_kind(records, "ask"):
        if a.get("id") == ask_id:
            return a
    return None
