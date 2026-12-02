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
"""
import re

ID_RE = re.compile(r"^L[0-9]+$")
TOP_KEYS = ("key", "branch", "model", "leaves")
LEAF_KEYS = ("id", "card", "goal", "context", "files", "constraints", "gate", "acceptance")
LIMITS = {"max_answer_tokens": (1, 32000), "timeout_min": (1, 60)}


class TreeError(ValueError):
    """The tree file cannot be used. The message lists all errors, joined with "; "."""


def validate(tree: dict) -> list[str]:
    """Return a list of error strings; an empty list means the tree is valid. Check all of these:

    1. Each key of TOP_KEYS is present: "missing key: <key>". "leaves" is a non-empty list: "no leaves".
    2. Each leaf has each key of LEAF_KEYS: "<id or #index>: missing key: <key>".
    3. "id" matches ID_RE: "<id>: bad id". Ids are unique: "<id>: duplicate id".
    4. "card", "goal" and "gate" are non-empty strings: "<id>: empty <key>".
    5. "files" is a non-empty list of strings; no path starts with "/" or has a ".." part:
       "<id>: no files" or "<id>: unsafe path: <path>".
    6. "constraints" and "acceptance" are lists of strings: "<id>: <key> is not a list of strings".
    7. Each "context" item is a dict with a string "title" and exactly one of "path" (str), "text" (str) and
       "skeleton" (the value True, and common["skeleton"] is a non-empty string): "<id>: bad context item <index>".
    8. "after" (optional, default []) lists only known ids and not the leaf itself: "<id>: unknown after <x>",
       "<id>: after itself".
    9. After the merge with "defaults", each key of LIMITS is an int in its range: "<id>: <key> out of range".
       A missing key is no error (the dispatcher uses its own default).
    10. No cycle in "after": "cycle: <a> -> <b> -> <a>" (one error for the first cycle found).
    Stop at check 1 if "leaves" is not a non-empty list.
    """
    raise NotImplementedError


def order(tree: dict) -> list[str]:
    """Return all leaf ids in an order where each leaf comes after all ids in its "after".

    Among leaves that are free at the same time, keep the order of the file. The tree is valid (validate() is empty).
    """
    raise NotImplementedError


def leaf(tree: dict, leaf_id: str) -> dict:
    """Return a new dict: "defaults" merged with the leaf (leaf values win) and "after" set to [] if absent.

    "constraints" is a new list: common["constraints"] (if any) first, then the leaf constraints.
    Unknown leaf_id -> KeyError(leaf_id).
    """
    raise NotImplementedError


def parse(text: str) -> dict:
    """Return the tree from JSON text (the dispatcher reads it with `git show <branch>:<path>`).

    Bad JSON -> TreeError("bad json: <message of json error>"). Errors of validate() -> TreeError("; ".join(errors)).
    """
    raise NotImplementedError


def load(path: str) -> dict:
    """Read the file (UTF-8) and return parse(text)."""
    raise NotImplementedError
