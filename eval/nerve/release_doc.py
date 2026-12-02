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
import json  # noqa: F401 — leaf L-A
import os  # noqa: F401 — leaf L-A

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
    raise NotImplementedError("leaf L-A")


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
    raise NotImplementedError("leaf L-A")


def pick(known, decisions, min_lenses):
    """Numbers (str keys of known) that get a row, sorted by int value. A PR gets a row if p.get("ready") is True, or
    it has at least min_lenses names in "approved" and no "changes_by", or its number is a key of decisions."""
    raise NotImplementedError("leaf L-A")


def order(rows, decisions, known):
    """Merge order — a list of PR numbers (int). Only rows with no "wait" key and no "hold" decision. Sort key:
    (0 if the decision is "first", 2 if it is "skip", else 1; then decision "at" for "first", else
    known[str(pr)].get("quorum_at") or "~"; then pr)."""
    raise NotImplementedError("leaf L-A")


def build(known, decisions, mode, ci_of, min_lenses, key):
    """The document without "version": {"mode": mode, "order": order(...), "rows": [...], "decisions": {...}}.
    Rows — make_row for each number from pick, in that order, with ci = ci_of(p). Decisions — only for numbers in
    known (a closed PR drops its decision). Do not change known or decisions."""
    raise NotImplementedError("leaf L-A")


def changed(old, new):
    """True if the documents differ in any key except "version". old None → True."""
    raise NotImplementedError("leaf L-A")


def next_version(old_version, now_epoch):
    """New version after a change: max(old_version + 1, now_epoch). old_version None → now_epoch. Both int.
    The epoch start keeps the version growing after the file is lost and built again."""
    raise NotImplementedError("leaf L-A")


def load_doc(path):
    """The document from path, or None if the file is missing, is not valid JSON, is not a dict, or "version" is not
    an int (bool is not an int here), or "rows" or "order" is not a list, or "decisions" is not a dict."""
    raise NotImplementedError("leaf L-A")


def write_doc(path, doc):
    """Atomic write: JSON (ensure_ascii=False, separators=(",", ":")) and "\\n" into f"{path}.tmp{os.getpid()}", then
    os.replace to path."""
    raise NotImplementedError("leaf L-A")

