# -*- coding: utf-8 -*-
"""Nerve source «release»: the release document of a product after each GitHub pass (SE-60 S60-2,
`docs/specs/merge-train.md` Ф2). nerve.py runs it after «github» for the default product (POLLS) and for each other
active product (PRODUCT_POLLS). The document is a cache: GitHub, PR comments and the Nerve journal are the truth.

Contract for leaf L-C (`docs/specs/local-leaves.md`). Until L-C is accepted, poll_release does nothing.
"""
import os  # noqa: F401 — leaf L-C

import gh_source  # noqa: F401 — leaf L-C: gh_source._quorum_checks
import quorum  # noqa: F401 — leaf L-C: quorum.ci_state
import release_doc  # noqa: F401 — leaf L-C
import release_inbox  # noqa: F401 — leaf L-C
import release_route  # noqa: F401 — leaf L-C
from journal import DIGEST, read_from  # noqa: F401 — leaf L-C


def ci_of(ctx, p):
    """CI state of the head for a row: quorum.ci_state(gh_source._quorum_checks(ctx, p)) — ok, pending, failure or
    none (no checks for 30 min, SE-126)."""
    raise NotImplementedError("leaf L-C")


def mode_text(mm):
    """Mode for the document from release_route.merge_mode: mm["mode"], plus f" ({mm['note']})" if the note is not
    empty. Example: "owner_item (нет github.merge)"."""
    raise NotImplementedError("leaf L-C")


def poll_release(ctx):
    """One pass. pdir = ctx.state_dir; path = os.path.join(pdir, release_doc.DOC). Steps, in this order:

    1. old = release_doc.load_doc(path). decisions = dict(old["decisions"]) if old else
       release_inbox.replay(read_from(os.path.join(pdir, "journal.jsonl"), 0)[0]).
    2. reqs, bad, size = release_inbox.take(pdir). For each req: ctx.emit(f"release:decision:{req['id']}",
       "release.decision", DIGEST, [], f"#{req['pr']} {req['d']} ({req['by']}): {req['why']}", "release",
       pr=req["pr"], d=req["d"], why=req["why"], by=req["by"], at=req["at"]); then release_inbox.apply(decisions, req).
       The recipient list is empty: the event is a record, it wakes nobody.
    3. known = ctx.state.get("github", {}).get("prs", {}). For each number n, p with p.get("ready") is True:
       release_route.route(ctx, int(n), p). An exception → add f"#{n}: {e}" to fails and go on.
    4. mm = release_route.merge_mode(ctx.cfg). doc = release_doc.build(known, decisions, mode_text(mm),
       lambda p: ci_of(ctx, p), ctx.cfg["github"]["min_lenses"], mm["key"]).
    5. If release_doc.changed(old, doc): doc["version"] = release_doc.next_version(old["version"] if old else None,
       int(ctx.now.timestamp())); release_doc.write_doc(path, doc).
    6. release_inbox.done(pdir, size) — only after step 5.
    7. If bad > 0: add f"inbox: {bad} bad lines" to fails. If fails is not empty: raise RuntimeError with
       "; ".join(fails) — the pass records the source error, the document is already written.

    Skeleton: returns None at once (the Nerve runs without the document until L-C is accepted).
    """
    return None
