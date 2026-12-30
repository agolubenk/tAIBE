"""Lens verdicts for the conveyor: whose comments count and how many lenses a PR needs (SE-249, SE-251, SE-253).

Signatures and roles are the Nerve's (`eval/nerve/quorum.py`), the numbers come from `instances/<product>.json`. The
rework loop reads verdicts with the Nerve's parser. The merge train acts without a person, so it is stricter
(`strict_verdict`): only an exact line approves, and an unclear one stops the PR.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

NERVE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "nerve")
if NERVE not in sys.path:
    sys.path.append(NERVE)   # в конец: модули Нерва не подменяют stdlib
import products  # noqa: E402
import quorum  # noqa: E402

MARKS = " \t*_#`"
ROLE_RE = re.compile(r"(?<!\w)(?:роль|role)\s+(\d{1,2})(?!\w)", re.I)
AUTHOR_RE = re.compile(r"(?<!\w)(?:роль|role)\s+(\d{1,2})\s*[—–-]\s*(?:со-?|co-?)?(?:автор|author)", re.I)
# «Роль N» или «<название> (роль N)»: в названии только буквы, пробел, запятая, дефис и «».
APPROVE_RE = re.compile(r"(?:(?P<label>(?:[^\W\d_]|[ «»,-]){1,60})\((?:роль|role)\s+(?P<n>\d{1,2})\)"
                        r"|(?:роль|role)\s+(?P<bare>\d{1,2}))[\s*_]*(?::|\s[—–-])[\s*_]*"
                        r"approve[\s*_]+на[\s*_`]+(?P<sha>[0-9a-f]{40})[\s*_`.]*", re.I)
_STOP = r"changes|reject(?:ed)?|отмен\w*|отозв\w*|отзыв\w*|снима\w*|снят\w*|withdr\w*|revok\w*|retract\w*"
# Граница слова — и подчёркивание: CHANGES_REQUESTED, request_changes.
STOP_RE = re.compile(r"(?<![^\W_])(?:%s)(?![^\W_])" % _STOP, re.I)
WORD_RE = re.compile(r"(?<![^\W_])(?:approved?|accept(?:ed)?|%s)(?![^\W_])" % _STOP, re.I)
NOT_RE = re.compile(r"(?<!\w)(?:не|нет|без|если|когда|пока|после|до|кроме|роль|not|no|if|when|after|until|unless|role)"
                    r"(?!\w)", re.I)
TAG_RE = re.compile(r"<!--.*?(?:-->|\Z)|<[a-z/][^>]*>", re.I | re.S)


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


def _role(number, team_roles):
    """Base team role by its number: a second session (backend-2) is the same lens as the first."""
    n = int(number)
    return products.base_role(team_roles[n - 1]) if 1 <= n <= len(team_roles) else None


def _own_lines(body):
    """What the commenter wrote, line by line: without quotes, code blocks, HTML tags and markup at the ends."""
    fence = False
    for raw in TAG_RE.sub(" ", body or "").splitlines():
        line = raw.strip()
        if line.startswith(("```", "~~~")):
            fence = not fence
        elif not fence and not line.startswith(">") and line.strip(MARKS):
            yield line.strip(MARKS)


def _signers(line, rules):
    """Lenses named in the line: every team role by its number, else one lens by its name."""
    roles = {_role(n, rules["team_roles"]) for n in ROLE_RE.findall(line)} - {None}
    if roles:
        return roles
    word = WORD_RE.search(line)
    label = (line[:word.start()] if word else line).strip(MARKS + ":—–-")
    if not quorum.is_lens_author(label, rules["lens_roles"], rules["team_roles"]):
        return set()
    return {quorum._quorum_role(quorum._lens_key(label, rules["lens_roles"], rules["team_roles"]))}


def strict_verdict(body, rules):
    """(lenses, "approve" | "stop", SHA or None) of a comment, or None when it is not a verdict.

    approve — the first line is exactly «<lens> (роль N): approve на <40-digit SHA>»: one team role, no negation or
    condition in the lens name, nothing after the SHA. stop — any other signed comment with changes or a withdrawal in
    any of its own lines, with or without a SHA, or with a verdict word next to the role in the first line: a guess
    about such a comment must never permit a merge.
    """
    first = next((x.strip() for x in (body or "").splitlines() if x.strip()), "").strip(" \t*_#")
    exact = APPROVE_RE.fullmatch(first)
    if exact:
        label = exact.group("label") or ""
        role = _role(exact.group("n") or exact.group("bare"), rules["team_roles"])
        if role and not any(r.search(label) for r in (WORD_RE, NOT_RE, quorum.NOT_LENS_RE)):
            return {role}, "approve", exact.group("sha").lower()
    lines = list(_own_lines(body))
    if not lines or quorum.NOT_LENS_RE.search(lines[0]):
        return None   # ответ автора и сводка — не голос
    signers = _signers(lines[0], rules)
    unclear = WORD_RE.search(lines[0]) and ROLE_RE.search(lines[0])
    if signers and (unclear or any(STOP_RE.search(x) for x in lines)):
        return signers, "stop", None
    return None


def quorum_gap(view, head, rules):
    """Why the lenses do not let this head merge, or None. `view` is `gh pr view --json body,comments`.

    Only comments of trusted authors count, never the PR body: its author writes it. The key is the team role, so a role
    is one approve whatever it calls its lens. A stop holds, also from an older head, until the same role approves this
    head. Approves of the author and co-author roles named in the PR body do not count (SE-121).
    """
    comments = view.get("comments")
    if not isinstance(comments, list):
        return "комментарии PR не прочитаны"
    last = {}
    for c in comments:
        if str(((c.get("author") or {}).get("login")) or "").lower() not in rules["authors"]:
            continue
        said = strict_verdict(c.get("body"), rules)
        if said is None or (said[1] == "approve" and (said[2] != head.lower() or c.get("isMinimized"))):
            continue
        last.update(dict.fromkeys(said[0], said[1]))
    stops = sorted(k for k, v in last.items() if v == "stop")
    if stops:
        return "changes, отзыв или неясный вердикт без нового approve на %s: %s" % (head[:9], ", ".join(stops))
    authors = {_role(n, rules["team_roles"]) for n in AUTHOR_RE.findall(view.get("body") or "")}
    approved = sorted(set(last) - authors)
    if len(approved) < rules["min_lenses"]:
        return "нет кворума на голове %s: %d из %d (%s)" % (
            head[:9], len(approved), rules["min_lenses"], ", ".join(approved) or "линз нет")
    return None
