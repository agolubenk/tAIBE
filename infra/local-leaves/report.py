"""Outcome of each leaf and the summary of a tree: the metric of the pilot (spec §Приёмка AC-4, §Отказы).

Pure functions. Python standard library only. A record is the dict of state.new()/state.step():
{"state": str, "attempts": int, "last_error": str | None, "edited": bool, "history": list}.
"""

CLEAN_SHARE_MIN = 0.5


def outcome(rec: dict) -> str:
    """Return the outcome string of one leaf.

    | state           | outcome                                                   |
    |-----------------|-----------------------------------------------------------|
    | accepted        | "accepted@<attempts>", plus "+edit" if rec["edited"]     |
    | back_to_claude  | "back_to_claude:<last_error>"                             |
    | any other state | "open:<state>"                                            |
    """
    raise NotImplementedError


def summary(leaves: list[dict], recs: dict) -> dict:
    """Return the counts for the leaves of a tree. A leaf without a record is open (state "ready").

    Keys: "total", "accepted", "accepted_clean" (accepted and not edited), "first_try" (accepted_clean and
    attempts == 1), "back_to_claude", "open", "clean_share" (accepted_clean / total, 0.0 if total is 0) and
    "ac4_leaves_ok" (clean_share >= CLEAN_SHARE_MIN).
    """
    raise NotImplementedError


def render(leaves: list[dict], recs: dict) -> str:
    """Return a Markdown report that ends with "\\n".

    1. The table header "| Leaf | Card | Outcome |" and "|---|---|---|".
    2. One row per leaf in list order: "| <id> | <card> | <outcome> |" (card from the leaf dict, "-" if absent).
    3. An empty line, then "Clean share: <p>% (<accepted_clean> of <total>). AC-4 leaves: <yes|no>." where <p> is
       clean_share * 100 rounded to an int.
    """
    raise NotImplementedError
