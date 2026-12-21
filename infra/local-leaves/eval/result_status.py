"""Helpers for deciding whether a model-evaluation run has complete results."""

import json
import sys


# Must match the literals review.parse() can return (review.py, "verdict is not approve or changes"); drift fails
# closed — an unknown verdict marks its row incomplete and the run exits 2 instead of passing silently.
VALID_VERDICTS = ("approve", "changes")


def incomplete_rows(rows: list[dict]) -> list[dict]:
    """Return rows that cannot contribute a valid verdict: a non-dict row, a
    call error, an unparsable response, or a verdict outside VALID_VERDICTS."""
    return [
        row
        for row in rows
        if not isinstance(row, dict)
        or row.get("error")
        or row.get("parse")
        or row.get("verdict") not in VALID_VERDICTS
    ]


def require_complete(rows: list[dict]) -> None:
    """Fail closed when any case cannot contribute a valid verdict."""
    incomplete = incomplete_rows(rows)
    if not rows or incomplete:
        print(
            f"INCOMPLETE: {len(incomplete)}/{len(rows)} cases have call errors or invalid verdicts; "
            "do not score this run.",
            file=sys.stderr,
        )
        raise SystemExit(2)


def save_rows(path: str, rows: list[dict]) -> None:
    """Persist the rows accumulated so far; no gate, safe to call after every case mid-run."""
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(rows, fh, ensure_ascii=False, indent=1)


def write_report(path: str, rows: list[dict]) -> None:
    """Persist all completed cases before failing an incomplete run."""
    save_rows(path, rows)
    require_complete(rows)
