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
import fcntl
import hashlib
import json
import os

INBOX = "release.in.jsonl"
DECISIONS = ("hold", "first", "skip", "resume")
WHY_IN = 200     # chars of a reason in a request and in the journal
WHY_DOC = 40     # chars of a reason in the document
KEYS = ("id", "pr", "d", "why", "by", "at")


def request(pr, d, why, by, at):
    """A valid request dict. ValueError if pr is not an int > 0 (bool is not an int here), d is not in DECISIONS, or
    why is empty after strip. why → why.strip()[:WHY_IN]; by → by.strip() or "?".
    id = f"{at}:{by}:{pr}:{d}:" + the first 8 hex chars of sha1 of why (utf-8).

    Example: request(565, "hold", " wait for #559 ", "r.zsc6", "2026-12-02T08:00:00Z")["why"] == "wait for #559".
    """
    if not isinstance(pr, int) or isinstance(pr, bool) or pr <= 0:
        raise ValueError(f"pr: {pr!r}")
    if d not in DECISIONS:
        raise ValueError(f"d: {d!r}")
    if not isinstance(why, str) or not why.strip():
        raise ValueError("why: empty")
    if not isinstance(at, str):              # a time of another type would break the sort of the order
        raise ValueError(f"at: {at!r}")
    why = why.strip()[:WHY_IN]
    by = (by.strip() if isinstance(by, str) else "") or "?"
    digest = hashlib.sha1(why.encode("utf-8")).hexdigest()[:8]
    return {"id": f"{at}:{by}:{pr}:{d}:{digest}", "pr": pr, "d": d, "why": why, "by": by, "at": at}


def valid(rec):
    """True if rec is a dict with the keys of a request and request(rec["pr"], rec["d"], rec["why"], rec["by"],
    rec["at"]) gives the same dict as rec. A line from the inbox that is not valid is a bad line."""
    if not isinstance(rec, dict) or set(rec) != set(KEYS):
        return False
    try:
        return request(rec["pr"], rec["d"], rec["why"], rec["by"], rec["at"]) == rec
    except ValueError:
        return False


def append(pdir, req):
    """Append req as one JSON line (ensure_ascii=False) + "\\n" to os.path.join(pdir, INBOX) under the lock; create the
    file if it is missing; flush and os.fsync before the lock is released."""
    line = (json.dumps(req, ensure_ascii=False) + "\n").encode("utf-8")
    fd = os.open(os.path.join(pdir, INBOX), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        _write_all(fd, line)
        os.fsync(fd)
    finally:
        os.close(fd)                         # closing the descriptor releases the lock


def take(pdir):
    """(requests, bad, size) from the inbox, under the lock, without a change to the file. size — bytes up to and with
    the last "\\n"; a last line without "\\n" is not read (a writer can be in the middle of it). requests — valid lines
    in file order; bad — the count of lines that are not valid JSON or not valid(). No file → ([], 0, 0)."""
    data = _locked_read(os.path.join(pdir, INBOX))
    if data is None:
        return [], 0, 0
    size = data.rfind(b"\n") + 1
    requests, bad = [], 0
    for raw in data[:size].split(b"\n")[:-1]:
        try:
            rec = json.loads(raw.decode("utf-8"))
        except ValueError:                   # JSONDecodeError and UnicodeDecodeError
            bad += 1
            continue
        if valid(rec):
            requests.append(rec)
        else:
            bad += 1
    return requests, bad, size


def done(pdir, size):
    """Remove the first size bytes of the inbox under the lock and keep the rest (lines appended after take).
    No file or size 0 → do nothing."""
    if not size:
        return
    try:
        fd = os.open(os.path.join(pdir, INBOX), os.O_RDWR)
    except FileNotFoundError:
        return
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        rest = _read_all(fd)[size:]
        # The rest first, then the cut: a crash between them repeats taken lines (apply is idempotent), it does not
        # lose lines appended after take.
        os.lseek(fd, 0, os.SEEK_SET)
        _write_all(fd, rest)
        os.ftruncate(fd, len(rest))
        os.fsync(fd)
    finally:
        os.close(fd)


def apply(decisions, req):
    """Apply one request to decisions (a dict, changed in place). key = str(req["pr"]). "resume" → remove key if it
    is there. Else decisions[key] = {"d": req["d"], "why": req["why"][:WHY_DOC], "by": req["by"], "at": req["at"]}."""
    key = str(req["pr"])
    if req["d"] == "resume":
        decisions.pop(key, None)
    else:
        decisions[key] = {"d": req["d"], "why": req["why"][:WHY_DOC], "by": req["by"], "at": req["at"]}


def replay(records):
    """Decisions from journal records (dicts, in journal order): apply each record with kind "release.decision" whose
    "pr", "d", "why", "by" and "at" make a valid request. Other records are skipped. Returns the decisions dict."""
    decisions = {}
    for rec in records:
        if not isinstance(rec, dict) or rec.get("kind") != "release.decision":
            continue
        try:
            req = request(rec.get("pr"), rec.get("d"), rec.get("why"), rec.get("by"), rec.get("at"))
        except ValueError:
            continue
        apply(decisions, req)
    return decisions


def _read_all(fd):
    """All bytes of the file from offset 0."""
    os.lseek(fd, 0, os.SEEK_SET)
    chunks = []
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            return b"".join(chunks)
        chunks.append(chunk)


def _write_all(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def _locked_read(path):
    """The bytes of path read under the lock, or None if there is no file."""
    try:
        fd = os.open(path, os.O_RDONLY)
    except FileNotFoundError:
        return None
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        return _read_all(fd)
    finally:
        os.close(fd)
