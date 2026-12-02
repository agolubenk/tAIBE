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
    if rec is None:
        return "open:ready"
    state = rec.get("state")
    if state == "accepted":
        text = "accepted@%d" % rec.get("attempts", 0)
        if rec.get("edited"):
            text += "+edit"
        return text
    if state == "back_to_claude":
        return "back_to_claude:%s" % rec.get("last_error")
    return "open:%s" % state


def _counts(leaves: list, recs: dict) -> dict:
    """Return the counts for the leaves of a tree. A leaf without a record is open (state "ready")."""
    total = len(leaves)
    accepted = 0
    accepted_clean = 0
    first_try = 0
    back_to_claude = 0
    open_ = 0
    for leaf in leaves:
        rec = recs.get(leaf.get("id"))
        if rec is None:
            open_ += 1
            continue
        state = rec.get("state")
        if state == "accepted":
            accepted += 1
            if not rec.get("edited"):
                accepted_clean += 1
                if rec.get("attempts") == 1:
                    first_try += 1
        elif state == "back_to_claude":
            back_to_claude += 1
        else:
            open_ += 1
    clean_share = accepted_clean / total if total else 0.0
    return {
        "total": total,
        "accepted": accepted,
        "accepted_clean": accepted_clean,
        "first_try": first_try,
        "back_to_claude": back_to_claude,
        "open": open_,
        "clean_share": clean_share,
        "ac4_leaves_ok": clean_share >= CLEAN_SHARE_MIN,
    }


def summary(leaves: list[dict], recs: dict) -> dict:
    """Return the counts for the leaves of a tree. A leaf without a record is open (state "ready").

    Keys: "total", "accepted", "accepted_clean" (accepted and not edited), "first_try" (accepted_clean and
    attempts == 1), "back_to_claude", "open", "clean_share" (accepted_clean / total, 0.0 if total is 0) and
    "ac4_leaves_ok" (clean_share >= CLEAN_SHARE_MIN).
    """
    return _counts(leaves, recs)


def render(leaves: list[dict], recs: dict) -> str:
    """Return a Markdown report that ends with "\\n".

    1. The table header "| Leaf | Card | Outcome |" and "|---|---|---|".
    2. One row per leaf in list order: "| <id> | <card> | <outcome> |" (card from the leaf dict, "-" if absent).
    3. An empty line, then "Clean share: <p>% (<accepted_clean> of <total>). AC-4 leaves: <yes|no>." where <p> is
       clean_share * 100 rounded to an int.
    """
    lines = ["| Leaf | Card | Outcome |", "|---|---|---|"]
    for leaf in leaves:
        card = leaf.get("card", "-")
        lines.append("| %s | %s | %s |" % (leaf.get("id"), card, outcome(recs.get(leaf.get("id")))))
    counts = summary(leaves, recs)
    lines.append("")
    lines.append(
        "Clean share: %d%% (%d of %d). AC-4 leaves: %s."
        % (
            round(counts["clean_share"] * 100),
            counts["accepted_clean"],
            counts["total"],
            "yes" if counts["ac4_leaves_ok"] else "no",
        )
    )
    return "\n".join(lines) + "\n"
