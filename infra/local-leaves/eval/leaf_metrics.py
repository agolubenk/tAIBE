"""Aggregate every leaf attempt in the dispatcher state: author, gate, lenses, decision (owner order 03.12 19:23)."""
import glob
import json
import os

S = os.path.expanduser("~/.local/state/taibe/local-leaves")


def load(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


rows = []
for d in sorted(glob.glob(f"{S}/*/L*/a*")):
    key, lid, att = d.split("/")[-3:]
    a = (load(f"{d}/author.stage.json") or {}).get("result") or {}
    st = a.get("stats") or {}
    g = (load(f"{d}/gate.stage.json") or {}).get("result") or {}
    rv = load(f"{d}/review.json") or {}
    lens = {}
    for p in glob.glob(f"{d}/lens-*.stage.json"):
        name = os.path.basename(p)[5:-11]
        res = (load(p) or {}).get("result") or {}
        v = res.get("verdict")
        lens[name] = (v or {}).get("verdict") if isinstance(v, dict) else ("bad" if res else "-")
    diff = ""
    if os.path.exists(f"{d}/leaf.diff"):
        diff = open(f"{d}/leaf.diff", encoding="utf-8").read()
    added = sum(1 for ln in diff.splitlines() if ln.startswith("+") and not ln.startswith("+++"))
    rows.append({
        "leaf": f"{key} {lid} {att}", "author_s": a.get("wall_s"), "out_tok": st.get("eval_count"),
        "in_tok": st.get("prompt_eval_count"), "stop": st.get("done_reason"), "err": (a.get("error") or "")[:40],
        "gate": g.get("step", "-"), "added": added, "lens": lens,
        "decision": (rv.get("decision") or {}).get("step", "-"),
        "blocking": len((rv.get("decision") or {}).get("blocking") or []),
    })
for r in rows:
    print(f"{r['leaf']:14} author {r['author_s']}s out {r['out_tok']} in {r['in_tok']} stop={r['stop']} err={r['err']!r} "
          f"gate={r['gate']} +{r['added']} lens={r['lens']} decision={r['decision']} blocking={r['blocking']}")
