# -*- coding: utf-8 -*-
"""Release document: rows, order, version, file (SE-60 S60-2, `docs/specs/merge-train.md` Ф2).

Contract for leaf L-A (`docs/specs/local-leaves.md`). Pure functions; only load_doc and write_doc touch a file.

Input — the Nerve state of open PRs, `known = ctx.state["github"]["prs"]`: {"<number>": p}. Fields of p that the
document reads (gh_source.py, train.py and release_route.py write them):

| Field | Type | Meaning |
|---|---|---|
| head | str | full sha of the PR head |
| approved | list[str] | lens names with approve on head |
| changes_by | list[str] | lens names with changes on head |
| ready | bool | pr.quorum conditions hold on head (lenses, CI, mergeable, base) |
| quorum_at | str | ISO time when ready first became true on head |
| hold | str | why train.hold stopped pr.quorum: "rebase", "ждёт #N", "база X — не Y", "конфликт", "mergeable UNKNOWN" |
| rebase_head | str | head on which pr.rebase went: approves of this head are old |
| mergeable | str | MERGEABLE, CONFLICTING or UNKNOWN |
| after | bool | the PR body has a heading «После мёржа» |
| route | dict | {"head", "key", "via": "m" or "control", "why"} — release_route.route |

A missing field reads as empty. Decisions of Control: {"<number>": {"d": "hold"|"first"|"skip", "why", "by", "at"}}.

Document (release.json, compact JSON):
{"version": int, "mode": str, "order": [int], "rows": [row], "decisions": {...}}
"""
import json
import os

DOC = "release.json"
WHY_MAX = 60          # chars of a route reason in a row


def wait_of(p, ci, min_lenses):
    """Why PR p is not next to merge; "" if it is ready. The first rule that matches gives the result:

    1. p.get("ready") is True → "".
    2. p.get("rebase_head") == p.get("head") and the head is not empty → "rebase".
    3. p.get("hold") is a non-empty str → that str.
    4. ci is "pending" or "failure" → f"CI {ci}".
    5. fewer than min_lenses names in p.get("approved"), or p.get("changes_by") is not empty → "линзы".
    6. Else → "кворум" (for example, the approve of the author does not count).

    Example: wait_of({"approved": ["a", "b", "c"], "hold": "конфликт"}, "ok", 3) == "конфликт".
    """
    if p.get("ready") is True:
        return ""
    head = p.get("head")
    if head and p.get("rebase_head") == head:
        return "rebase"
    hold = p.get("hold")
    if isinstance(hold, str) and hold:
        return hold
    if ci in ("pending", "failure"):
        return f"CI {ci}"
    if len(p.get("approved") or []) < min_lenses or p.get("changes_by"):
        return "линзы"
    return "кворум"


def make_row(n, p, ci, min_lenses, key):
    """Row of PR n (int) as a dict. Keys in this order; leave out a key whose value is "", [], False or None:

    - "pr": n
    - "head": p["head"]
    - "lenses": p.get("approved") or []
    - "old": True if p.get("rebase_head") == p["head"]
    - "ci": ci
    - "merge": p.get("mergeable") or "UNKNOWN"
    - "wait": wait_of(p, ci, min_lenses)
    - "via", "why": only if "wait" is "". r = p.get("route") or {}. If r.get("head") == p["head"] and
      r.get("key") == key: "via" = r.get("via") or "m", "why" = (r.get("why") or "")[:WHY_MAX]. Else "via" = "m",
      "why" = "файлы не сверены".
    - "after": True if p.get("after")

    Example: make_row(5, {"head": "h", "ready": True, "approved": ["a"], "mergeable": "MERGEABLE",
    "route": {"head": "h", "key": "k", "via": "control", "why": ""}}, "ok", 1, "k") ==
    {"pr": 5, "head": "h", "lenses": ["a"], "ci": "ok", "merge": "MERGEABLE", "via": "control"}.
    """
    head = p["head"]
    wait = wait_of(p, ci, min_lenses)
    via = why = None
    if wait == "":
        r = p.get("route") or {}
        if r.get("head") == head and r.get("key") == key:
            via, why = r.get("via") or "m", (r.get("why") or "")[:WHY_MAX]
        else:
            via, why = "m", "файлы не сверены"
    pairs = (("pr", n), ("head", head), ("lenses", list(p.get("approved") or [])),
             ("old", p.get("rebase_head") == head), ("ci", ci), ("merge", p.get("mergeable") or "UNKNOWN"),
             ("wait", wait), ("via", via), ("why", why), ("after", bool(p.get("after"))))
    return {k: v for k, v in pairs if not _empty(v)}


def pick(known, decisions, min_lenses):
    """Numbers (str keys of known) that get a row, sorted by int value. A PR gets a row if p.get("ready") is True, or
    it has at least min_lenses names in "approved" and no "changes_by", or its number is a key of decisions."""
    return sorted((num for num, p in known.items()
                   if p.get("ready") is True or num in decisions
                   or (len(p.get("approved") or []) >= min_lenses and not p.get("changes_by"))), key=int)


def order(rows, decisions, known):
    """Merge order — a list of PR numbers (int). Only rows with no "wait" key and no "hold" decision. Sort key:
    (0 if the decision is "first", 2 if it is "skip", else 1; then decision "at" for "first", else
    known[str(pr)].get("quorum_at") or "~"; then pr)."""
    def sort_key(pr):
        d = decisions.get(str(pr)) or {}
        kind = d.get("d")
        rank = 0 if kind == "first" else 2 if kind == "skip" else 1
        when = d.get("at") if kind == "first" else (known.get(str(pr)) or {}).get("quorum_at")
        return rank, when or "~", pr

    prs = [r["pr"] for r in rows if "wait" not in r
           and not ("deploy" in r and "head" not in r)
           and (decisions.get(str(r["pr"])) or {}).get("d") != "hold"]
    return sorted(prs, key=sort_key)


def build(known, decisions, mode, ci_of, min_lenses, key, deploy=None):
    """The document without "version": {"mode": mode, "order": order(...), "rows": [...], "decisions": {...}}.
    Rows — make_row for each number from pick, in that order, with ci = ci_of(p). Decisions — only for numbers in
    known (a closed PR drops its decision). Do not change known or decisions.

    deploy — {номер str: {"text", "outcome"}} итога деплоя (S60-3): строка влитого PR остаётся в документе
    («deploy» = текст итога) до конца отслеживания; в порядок мёржа она не входит."""
    rows = [make_row(int(num), known[num], ci_of(known[num]), min_lenses, key)
            for num in pick(known, decisions, min_lenses)]
    for num, info in sorted((deploy or {}).items(), key=lambda kv: int(kv[0])):
        n, text = int(num), (info or {}).get("text") or ""
        found = [r for r in rows if r["pr"] == n]
        if found:
            if text:
                found[0]["deploy"] = text
            continue
        rows.append({"pr": n, "deploy": text})  # даже пустой текст: строка не входит в порядок мёржа
    kept = {num: dict(d) for num, d in decisions.items() if num in known}
    return {"mode": mode, "order": order(rows, kept, known), "rows": rows, "decisions": kept}


def changed(old, new):
    """True if the documents differ in any key except "version". old None → True."""
    if old is None:
        return True
    return _without_version(old) != _without_version(new)


def next_version(old_version, now_epoch):
    """New version after a change: max(old_version + 1, now_epoch). old_version None → now_epoch. Both int.
    The epoch start keeps the version growing after the file is lost and built again."""
    return now_epoch if old_version is None else max(old_version + 1, now_epoch)


def load_doc(path):
    """The document from path, or None if the file is missing, is not valid JSON, is not a dict, or "version" is not
    an int (bool is not an int here), or "rows" or "order" is not a list, or "decisions" is not a dict."""
    try:
        with open(path, encoding="utf-8") as fh:
            doc = json.load(fh)
    except (OSError, ValueError):            # ValueError covers JSONDecodeError and UnicodeDecodeError
        return None
    if not isinstance(doc, dict):
        return None
    version = doc.get("version")
    if not isinstance(version, int) or isinstance(version, bool):
        return None
    if not isinstance(doc.get("rows"), list) or not isinstance(doc.get("order"), list):
        return None
    if not isinstance(doc.get("decisions"), dict):
        return None
    return doc


def write_doc(path, doc):
    """Atomic write: JSON (ensure_ascii=False, separators=(",", ":")) and "\\n" into f"{path}.tmp{os.getpid()}", then
    os.replace to path."""
    tmp = f"{path}.tmp{os.getpid()}"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, separators=(",", ":"))
            fh.write("\n")
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _empty(value):
    """A row key with this value is left out: "", [], False or None (0 is kept)."""
    return value is None or value is False or value == "" or value == []


def _without_version(doc):
    return {k: v for k, v in doc.items() if k != "version"}
