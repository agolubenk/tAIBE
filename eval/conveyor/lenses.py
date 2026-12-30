"""Lens verdicts for the conveyor: whose comments count and how many lenses a PR needs (SE-249, SE-251).

The parser and the tally are the Nerve's (`eval/nerve/quorum.py`), the numbers come from `instances/<product>.json`:
the merge train and the rework loop must not have a second opinion about what a verdict is.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

NERVE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "nerve")
if NERVE not in sys.path:
    sys.path.append(NERVE)   # в конец: модули Нерва не подменяют stdlib
import quorum  # noqa: E402


def _instance(root, product):
    try:
        with open(Path(root) / "instances" / ("%s.json" % product), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def trusted_authors(cfg):
    """GitHub logins whose comments count as lens verdicts: `rework.trusted_authors`, else the repo owner (the
    team's sessions write under the owner's account). Comments of anyone else are ignored."""
    listed = {str(a).lower() for a in ((cfg.get("rework") or {}).get("trusted_authors") or []) if a}
    if listed:
        return listed
    owner = str(cfg.get("repo") or "").split("/", 1)[0].lower()
    return {owner} if owner else set()


def instance_roles(root, product):
    """(github.lens_roles, team.roles) of the product from instances/ — the same lens signatures the Nerve reads."""
    data = _instance(root, product)
    return (data.get("github") or {}).get("lens_roles") or [], tuple((data.get("team") or {}).get("roles") or ())


def merge_rules(cfg, root):
    """{"lens_roles", "team_roles", "min_lenses", "authors"} for the merge quorum, or None when any of them is unknown:
    without the rules nothing merges."""
    product = cfg.get("product") or "taibe"
    lens_roles, team_roles = instance_roles(root, product)
    minimum = (_instance(root, product).get("github") or {}).get("min_lenses")
    authors = trusted_authors(cfg)
    if not lens_roles or not team_roles or not authors or type(minimum) is not int or minimum < 1:
        return None
    return {"lens_roles": lens_roles, "team_roles": team_roles, "min_lenses": minimum, "authors": authors}


def quorum_gap(view, head, rules):
    """Why the lenses do not let this head merge, or None. `view` is `gh pr view --json body,comments`.

    Only comments of trusted authors count, never the PR body: its author writes it. An approve of the PR's own
    author role does not count (SE-121), and neither does a verdict on another head.
    """
    comments = view.get("comments")
    if not isinstance(comments, list):
        return "комментарии PR не прочитаны"
    said = []
    for c in comments:
        if str(((c.get("author") or {}).get("login")) or "").lower() in rules["authors"]:
            said.append(quorum.parse_verdict(c.get("body"), rules["lens_roles"], rules["team_roles"]))
    author = quorum.body_author(view.get("body"), rules["team_roles"])
    approved, changes = quorum.tally(quorum.last_on_head(said, head), author)
    if changes:
        return "changes на голове %s: %s" % (head[:9], ", ".join(changes))
    if len(approved) < rules["min_lenses"]:
        return "нет кворума на голове %s: %d из %d (%s)" % (
            head[:9], len(approved), rules["min_lenses"], ", ".join(approved) or "линз нет")
    return None
