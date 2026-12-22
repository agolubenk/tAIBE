"""Load and check a tree file: the leaves of one root card, their order and their packet data.

Spec: docs/specs/local-leaves.md (§Поток, §Критерии листа). Python standard library only.

A tree file is JSON:

    {"key": "OPS-99", "branch": "feature/OPS-99-tree", "model": "<model id>",
     "defaults": {"max_answer_tokens": 12000, "timeout_min": 15},
     "common": {"constraints": ["..."], "skeleton": "<text of a test skeleton>"},
     "leaves": [{"id": "L1", "card": "OPS-100", "goal": "...", "after": [],
                 "context": [{"title": "...", "path": "infra/x.py"}, {"title": "...", "text": "...", "lang": "text"},
                 {"title": "...", "skeleton": true}],
                 "files": ["infra/x.py"], "constraints": ["..."], "gate": "python3 -I infra/test_x.py",
                 "acceptance": ["..."], "max_answer_tokens": 8000}]}

"defaults" and "common" are optional. A leaf value wins over a default. "lang" in a context item is optional.
A context item {"skeleton": true} stands for the text common["skeleton"].

Optional leaf keys of spec v0.6 (docs/specs/local-leaves.md, §Критерии листа):
- "tests": ["infra/test_x.py"] — the test files that Claude wrote in the contract commit. They are not in "files",
  the dispatcher gives their text in the packet, and an answer that changes them goes back to the model.
- "exact": ["age = int((now - hb) // 60)"] — the contract formulas as code; the packet gives them in section EXACT.
"""
import json
import re

ID_RE = re.compile(r"^L[0-9]+$")
TOP_KEYS = ("key", "branch", "model", "leaves")
LEAF_KEYS = ("id", "card", "goal", "context", "files", "constraints", "gate", "acceptance")
LIMITS = {"max_answer_tokens": (1, 32000), "timeout_min": (1, 60)}


class TreeError(ValueError):
    """The tree file cannot be used. The message lists all errors, joined with "; "."""


def _is_str_list(value) -> bool:
    return isinstance(value, list) and all(isinstance(x, str) for x in value)


def _valid_context_item(item, common_skeleton) -> bool:
    if not isinstance(item, dict):
        return False
    if not isinstance(item.get("title"), str):
        return False
    has_path = isinstance(item.get("path"), str)
    has_text = isinstance(item.get("text"), str)
    if item.get("skeleton") is True:
        return isinstance(common_skeleton, str) and common_skeleton != ""
    return (1 if has_path else 0) + (1 if has_text else 0) == 1


def _v06_errors(label, leaf) -> list:
    """Errors of the optional keys "tests" and "exact" (spec v0.6)."""
    errors = []
    for key in ("tests", "exact"):
        value = leaf.get(key, [])
        if not _is_str_list(value) or "" in value:
            errors.append("%s: %s is not a list of non-empty strings" % (label, key))
    tests = leaf.get("tests", [])
    if _is_str_list(tests):
        files = leaf.get("files") if _is_str_list(leaf.get("files")) else []
        for path in tests:
            if path.startswith("/") or ".." in path.split("/"):
                errors.append("%s: unsafe path: %s" % (label, path))
            if path in files:
                errors.append("%s: test file in files: %s" % (label, path))
    return errors


def _leaf_errors(index, leaf, ids, common_skeleton, defaults) -> list:
    """Return the validate() errors for a single leaf."""
    label = leaf.get("id") if isinstance(leaf.get("id"), str) else "#%d" % index
    errors = []

    for key in LEAF_KEYS:
        if key not in leaf:
            errors.append("%s: missing key: %s" % (label, key))

    lid = leaf.get("id")
    if lid is not None:
        if not ID_RE.match(lid):
            errors.append("%s: bad id" % lid)
        if ids.count(lid) > 1:
            errors.append("%s: duplicate id" % lid)

    for key in ("card", "goal", "gate"):
        if not isinstance(leaf.get(key), str) or leaf.get(key) == "":
            errors.append("%s: empty %s" % (label, key))

    files = leaf.get("files")
    if not _is_str_list(files) or not files:
        errors.append("%s: no files" % label)
    else:
        for path in files:
            if path.startswith("/") or ".." in path.split("/"):
                errors.append("%s: unsafe path: %s" % (label, path))

    for key in ("constraints", "acceptance"):
        if not _is_str_list(leaf.get(key)):
            errors.append("%s: %s is not a list of strings" % (label, key))

    errors.extend(_v06_errors(label, leaf))

    context = leaf.get("context")
    if not isinstance(context, list):
        errors.append("%s: bad context item 0" % label)
    else:
        for cindex, item in enumerate(context):
            if not _valid_context_item(item, common_skeleton):
                errors.append("%s: bad context item %d" % (label, cindex))

    after = leaf.get("after", [])
    known = set(ids)
    if not isinstance(after, list):
        errors.append("%s: unknown after %s" % (label, after))
    else:
        for a in after:
            if a not in known:
                errors.append("%s: unknown after %s" % (label, a))
            elif a == lid:
                errors.append("%s: after itself" % label)

    merged = dict(defaults)
    merged.update(leaf)
    for key, (lo, hi) in LIMITS.items():
        value = merged.get(key)
        if value is not None and (not isinstance(value, int) or isinstance(value, bool)
                or value < lo or value > hi):
            errors.append("%s: %s out of range" % (label, key))

    return errors


def _find_cycle(by_id, start, done) -> list:
    """Depth-first search over all "after" edges from `start`; return the first cycle as [a, b, ..., a], or [].

    `done` collects the ids whose subtree has no cycle, so each id is searched once over all starts.
    """
    path, on_path = [], set()

    def visit(lid):
        path.append(lid)
        on_path.add(lid)
        after = by_id[lid].get("after", [])
        for nxt in after if isinstance(after, list) else []:
            if nxt not in by_id or nxt in done:
                continue
            if nxt in on_path:
                return path[path.index(nxt):] + [nxt]
            found = visit(nxt)
            if found:
                return found
        path.pop()
        on_path.discard(lid)
        done.add(lid)
        return []

    return [] if start in done else visit(start)


def validate(tree: dict) -> list:
    """Return a list of error strings; an empty list means the tree is valid."""
    errors = []

    for key in TOP_KEYS:
        if key not in tree:
            errors.append("missing key: %s" % key)
    if not isinstance(tree.get("leaves"), list) or not tree["leaves"]:
        errors.append("no leaves")
        return errors

    leaves = tree["leaves"]
    defaults = tree.get("defaults") or {}
    common = tree.get("common") or {}
    common_skeleton = common.get("skeleton")

    ids = [leaf.get("id") if isinstance(leaf.get("id"), str) else None for leaf in leaves]

    for index, leaf in enumerate(leaves):
        errors.extend(_leaf_errors(index, leaf, ids, common_skeleton, defaults))

    by_id = {}
    for leaf in leaves:
        lid = leaf.get("id")
        if isinstance(lid, str) and ID_RE.match(lid):
            by_id[lid] = leaf

    done = set()
    for lid in ids:
        if lid in by_id:
            cycle = _find_cycle(by_id, lid, done)
            if cycle:
                errors.append("cycle: %s" % " -> ".join(cycle))
                break

    return errors


def order(tree: dict) -> list:
    """Return all leaf ids in an order where each leaf comes after all ids in its "after"."""
    leaves = tree["leaves"]
    by_id = {leaf["id"]: leaf for leaf in leaves}
    indegree = {leaf["id"]: 0 for leaf in leaves}
    for leaf in leaves:
        after = leaf.get("after", [])
        if isinstance(after, list):
            for a in after:
                if a in by_id:
                    indegree[leaf["id"]] += 1

    result = []
    remaining = list(leaves)
    while remaining:
        free = sorted((leaf for leaf in remaining if indegree[leaf["id"]] == 0),
                      key=lambda leaf: leaves.index(leaf))
        if not free:
            free = sorted(remaining, key=lambda leaf: leaves.index(leaf))
        chosen = free[0]
        result.append(chosen["id"])
        remaining.remove(chosen)
        for leaf in remaining:
            after = leaf.get("after", [])
            if isinstance(after, list) and chosen["id"] in after:
                indegree[leaf["id"]] -= 1

    return result


def leaf(tree: dict, leaf_id: str) -> dict:
    """Return a new dict: "defaults" merged with the leaf (leaf values win) and "after" set to [] if absent.

    "constraints" is a new list: common["constraints"] (if any) first, then the leaf constraints.
    Unknown leaf_id -> KeyError(leaf_id).
    """
    source = None
    for candidate in tree["leaves"]:
        if candidate.get("id") == leaf_id:
            source = candidate
            break
    if source is None:
        raise KeyError(leaf_id)

    result = dict(tree.get("defaults") or {})
    result.update(source)
    if "after" not in source:
        result["after"] = []

    common_constraints = tree.get("common", {}).get("constraints")
    leaf_constraints = source.get("constraints")
    if isinstance(common_constraints, list) and isinstance(leaf_constraints, list):
        result["constraints"] = list(common_constraints) + list(leaf_constraints)
    elif isinstance(common_constraints, list):
        result["constraints"] = list(common_constraints)
    elif isinstance(leaf_constraints, list):
        result["constraints"] = list(leaf_constraints)

    return result


def parse(text: str) -> dict:
    """Return the tree from JSON text (the dispatcher reads it with `git show <branch>:<path>`).

    Bad JSON -> TreeError("bad json: <message of json error>"). Errors of validate() -> TreeError("; ".join(errors)).
    """
    try:
        tree = json.loads(text)
    except json.JSONDecodeError as err:
        raise TreeError("bad json: %s" % err)
    if not isinstance(tree, dict):
        raise TreeError("not a JSON object")
    errors = validate(tree)
    if errors:
        raise TreeError("; ".join(errors))
    return tree


def load(path: str) -> dict:
    """Read the file (UTF-8) and return parse(text)."""
    with open(path, "r", encoding="utf-8") as handle:
        return parse(handle.read())
