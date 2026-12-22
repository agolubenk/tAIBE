"""States of one leaf and of a tree of leaves.

Spec: docs/specs/local-leaves.md (§Модель, «Переходы листа»). Pure functions: no file, no network, no clock.
Python standard library only. A function never changes its arguments: it returns new dicts.
"""

MAX_ATTEMPTS = 3
STATES = ("ready", "sent", "running", "returned", "gate_ok", "accepted", "back_to_claude", "paused")
RETRY_EVENTS = ("run_error", "bad_diff", "gate_fail")


class InvalidTransition(ValueError):
    """The event is not allowed in the current state. Message: "<state> --<event>-->"."""


def new() -> dict:
    """Return {"state": "ready", "attempts": 0, "last_error": None, "edited": False, "history": []}."""
    return {"state": "ready", "attempts": 0, "last_error": None, "edited": False, "history": []}


def _copy(rec: dict, **changes) -> dict:
    out = dict(rec)
    out.update(changes)
    return out


def _retry(attempts: int) -> str:
    return "ready" if attempts < MAX_ATTEMPTS else "back_to_claude"


def _step(rec: dict, event: str, edited: bool = False) -> dict:
    state = rec["state"]
    attempts = rec["attempts"]

    if state == "ready" and event == "send":
        return _copy(rec, state="sent", attempts=attempts + 1)
    if state == "ready" and event == "pause":
        return _copy(rec, state="paused")
    if state == "paused" and event == "resume":
        return _copy(rec, state="ready")
    if state == "sent" and event == "start":
        return _copy(rec, state="running")
    if state in ("sent", "running") and event == "answer":
        return _copy(rec, state="returned")
    if state in ("sent", "running") and event == "run_error":
        return _copy(rec, state=_retry(attempts), last_error=event)
    if state == "returned" and event in ("bad_diff", "gate_fail"):
        return _copy(rec, state=_retry(attempts), last_error=event)
    if state == "returned" and event == "gate_ok":
        return _copy(rec, state="gate_ok")
    if state == "returned" and event == "extra_file":
        return _copy(rec, state="back_to_claude", last_error=event)
    if state == "gate_ok" and event == "accept":
        return _copy(rec, state="accepted", edited=edited)
    if state == "gate_ok" and event == "reject":
        return _copy(rec, state="back_to_claude", last_error=event)

    raise InvalidTransition(f"{state} --{event}-->")


def step(rec: dict, event: str, edited: bool = False) -> dict:
    """Return a new record after `event`. Append [old_state, event] to "history" (a new list).

    | from              | event      | to                       | other changes                  |
    |-------------------|------------|--------------------------|--------------------------------|
    | ready             | send       | sent                     | attempts + 1                   |
    | sent              | start      | running                  |                                |
    | sent, running     | answer     | returned                 |                                |
    | sent, running     | run_error  | retry (see below)        | last_error = event             |
    | returned          | bad_diff   | retry                    | last_error = event             |
    | returned          | gate_fail  | retry                    | last_error = event             |
    | returned          | gate_ok    | gate_ok                  |                                |
    | returned          | extra_file | back_to_claude           | last_error = "extra_file"      |
    | gate_ok           | accept     | accepted                 | edited = the `edited` argument |
    | gate_ok           | reject     | back_to_claude           | last_error = "reject"          |
    | ready             | pause      | paused                   |                                |
    | paused            | resume     | ready                    |                                |

    retry: "ready" if attempts < MAX_ATTEMPTS, else "back_to_claude".
    Any other (state, event) pair -> InvalidTransition(f"{state} --{event}-->").
    """
    old_state = rec["state"]
    history = list(rec["history"]) + [[old_state, event]]
    return _step(_copy(rec, history=history), event, edited=edited)


def next_ready(leaves: list[dict], recs: dict) -> str | None:
    """Return the id of the first leaf (in list order) that can be sent now, or None.

    `leaves` is a list of {"id": str, "after": [ids]}; `recs` maps an id to a record. A leaf without a record counts
    as new(). A leaf can be sent if its state is "ready" and the state of each id in its "after" is "accepted".
    """
    for leaf in leaves:
        rid = leaf["id"]
        rec = recs.get(rid, new())
        if rec["state"] == "ready" and all(recs.get(a, new())["state"] == "accepted" for a in leaf["after"]):
            return rid
    return None


def dependents(leaves: list[dict], leaf_id: str) -> list[str]:
    """Return the ids that depend on `leaf_id` directly or through other leaves, in list order, without leaf_id."""
    result: list[str] = []
    seen: set[str] = set()

    def visit(target: str) -> None:
        for leaf in leaves:
            lid = leaf["id"]
            if lid in seen or lid == leaf_id:
                continue
            if target in leaf["after"]:
                seen.add(lid)
                result.append(lid)
                visit(lid)

    visit(leaf_id)
    return result


def pause_dependents(leaves: list[dict], recs: dict, leaf_id: str) -> dict:
    """Return new recs: each dependent of leaf_id in state "ready" gets step(rec, "pause").

    A dependent without a record gets step(new(), "pause"). Records in other states do not change.
    """
    out = dict(recs)
    for dep in dependents(leaves, leaf_id):
        rec = out.get(dep, new())
        if rec["state"] == "ready":
            out[dep] = step(rec, "pause")
    return out


def resume_dependents(leaves: list[dict], recs: dict, leaf_id: str) -> dict:
    """Return new recs: each dependent of leaf_id in state "paused" gets step(rec, "resume"). Others do not change."""
    out = dict(recs)
    for dep in dependents(leaves, leaf_id):
        rec = out.get(dep, new())
        if rec["state"] == "paused":
            out[dep] = step(rec, "resume")
    return out
