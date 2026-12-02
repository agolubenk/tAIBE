# -*- coding: utf-8 -*-
"""Decisions of Control for the release document: inbox file, apply, replay (SE-60 S60-2, `docs/specs/merge-train.md`
Ф2 «Решения Контроля — в журнале» and «Отказы» — «Две записи сразу»).

Contract for leaf L-B (`docs/specs/local-leaves.md`). The Nerve is the one writer of the document. A session that runs
`release_cli.py decide` only appends a request to the inbox file of the product. The Nerve pass takes the requests in
order, writes each to its journal as event `release.decision`, applies it to the decisions, writes the document, and
only then removes the taken bytes from the inbox (`done`). A crash between these steps applies a request again: apply
is idempotent for one request, and the journal key of a request is unique (Journal.emit keeps the first).

Request (one JSON line in the inbox):
{"id": str, "pr": int, "d": "hold"|"first"|"skip"|"resume", "why": str, "by": str, "at": "YYYY-MM-DDTHH:MM:SSZ"}

Decision in the document: {"<pr>": {"d": "hold"|"first"|"skip", "why": str (≤ 40 chars), "by": str, "at": str}}.
"resume" removes the decision of the PR. hold, first and skip stay after a new head (spec Ф2).

Every file access holds fcntl.flock(LOCK_EX) on the inbox file itself.
"""
import fcntl  # noqa: F401 — leaf L-B
import hashlib  # noqa: F401 — leaf L-B
import json  # noqa: F401 — leaf L-B
import os  # noqa: F401 — leaf L-B

INBOX = "release.in.jsonl"
DECISIONS = ("hold", "first", "skip", "resume")
WHY_IN = 200     # chars of a reason in a request and in the journal
WHY_DOC = 40     # chars of a reason in the document


def request(pr, d, why, by, at):
    """A valid request dict. ValueError if pr is not an int > 0 (bool is not an int here), d is not in DECISIONS, or
    why is empty after strip. why → why.strip()[:WHY_IN]; by → by.strip() or "?".
    id = f"{at}:{by}:{pr}:{d}:" + the first 8 hex chars of sha1 of why (utf-8).

    Example: request(565, "hold", " wait for #559 ", "r.zsc6", "2026-12-02T08:00:00Z")["why"] == "wait for #559".
    """
    raise NotImplementedError("leaf L-B")


def valid(rec):
    """True if rec is a dict with the keys of a request and request(rec["pr"], rec["d"], rec["why"], rec["by"],
    rec["at"]) gives the same dict as rec. A line from the inbox that is not valid is a bad line."""
    raise NotImplementedError("leaf L-B")


def append(pdir, req):
    """Append req as one JSON line (ensure_ascii=False) + "\\n" to os.path.join(pdir, INBOX) under the lock; create the
    file if it is missing; flush and os.fsync before the lock is released."""
    raise NotImplementedError("leaf L-B")


def take(pdir):
    """(requests, bad, size) from the inbox, under the lock, without a change to the file. size — bytes up to and with
    the last "\\n"; a last line without "\\n" is not read (a writer can be in the middle of it). requests — valid lines
    in file order; bad — the count of lines that are not valid JSON or not valid(). No file → ([], 0, 0)."""
    raise NotImplementedError("leaf L-B")


def done(pdir, size):
    """Remove the first size bytes of the inbox under the lock and keep the rest (lines appended after take).
    No file or size 0 → do nothing."""
    raise NotImplementedError("leaf L-B")


def apply(decisions, req):
    """Apply one request to decisions (a dict, changed in place). key = str(req["pr"]). "resume" → remove key if it
    is there. Else decisions[key] = {"d": req["d"], "why": req["why"][:WHY_DOC], "by": req["by"], "at": req["at"]}."""
    raise NotImplementedError("leaf L-B")


def replay(records):
    """Decisions from journal records (dicts, in journal order): apply each record with kind "release.decision" whose
    "pr", "d", "why", "by" and "at" make a valid request. Other records are skipped. Returns the decisions dict."""
    raise NotImplementedError("leaf L-B")
