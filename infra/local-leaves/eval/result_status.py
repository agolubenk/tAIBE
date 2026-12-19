"""Helpers for deciding whether a model-evaluation run has complete results."""

import json
import sys


def incomplete_rows(rows: list[dict]) -> list[dict]:
    """Return rows that contain a call error or an unparsable model response."""
    return [row for row in rows if row.get("error") or row.get("parse")]


def require_complete(rows: list[dict]) -> None:
    """Fail closed when any case cannot contribute a valid verdict."""
    incomplete = incomplete_rows(rows)
    if incomplete:
        print(
            f"INCOMPLETE: {len(incomplete)}/{len(rows)} cases have call errors or invalid verdicts; "
            "do not score this run.",
            file=sys.stderr,
        )
        raise SystemExit(2)


def write_report(path: str, rows: list[dict]) -> None:
    """Persist all completed cases before failing an incomplete run."""
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(rows, fh, ensure_ascii=False, indent=1)
    require_complete(rows)
