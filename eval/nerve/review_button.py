"""TB-23 S23-6 (TB-172): review «по кнопке» — what the Nerve does with the label `review-requested` on a PR.

Contract for leaf L1 (`docs/specs/local-leaves.md`, v0.6). Tests: `eval/nerve/test_review_button.py`. Spec:
`docs/specs/phase-c-stage2.md` §3 S23-6. Pure functions: no gh call, no file. `gh_source.py` (Claude) reads the
labels and the head repository of each open PR and does the actions of plan(): start the review chain on the Mac,
remove the label of a fork PR with FORK_COMMENT, report a stale or unknown PR to the coordinator.

A PR is a dict from the PR list of gh_source with these keys (all optional; a missing key is "unknown"):
"number" (int), "labels" (list of {"name": str}), "isCrossRepository" (bool), "headRepository" ({"name": str}),
"headRepositoryOwner" ({"login": str}).

The label is on while the run goes: the Mac removes it at the end. The marks {str(number): started} remember the PRs
whose run started, so that one press gives one run.
"""

LABEL = "review-requested"
FORK_COMMENT = "Ревью по кнопке — только для PR из репозитория: метка снята, прогона нет."
RUN_MAX_S = 7200        # a run that keeps the label longer than 2 h is stale: report it, do not start it again
ACTIONS = ("none", "unknown", "fork", "busy", "stale", "start")


def has_label(pr):
    """True if one item of pr.get("labels") is a dict whose "name" == LABEL. No list or a bad item -> no match for
    that item; never an error."""
    labels = pr.get("labels")
    if not isinstance(labels, list):
        return False
    for item in labels:
        if isinstance(item, dict) and item.get("name") == LABEL:
            return True
    return False


def head_repo(pr):
    """The full name "<owner>/<name>" of the head repository: pr["headRepositoryOwner"]["login"] + "/" +
    pr["headRepository"]["name"]. Return None if a key is missing, a value is not a dict, or a name is not a
    non-empty str."""
    owner = pr.get("headRepositoryOwner")
    repo = pr.get("headRepository")
    if not isinstance(owner, dict) or not isinstance(repo, dict):
        return None
    login = owner.get("login")
    name = repo.get("name")
    if not isinstance(login, str) or not login:
        return None
    if not isinstance(name, str) or not name:
        return None
    return login + "/" + name


def same_repo(pr, repo):
    """True, False, or None (unknown). `repo` is "<owner>/<name>" of the base repository.

    1. pr.get("isCrossRepository") is True -> False.
    2. isCrossRepository is not exactly False (missing, None, another value) -> None.
    3. head_repo(pr) is None -> None.
    4. head_repo(pr).lower() == repo.lower() -> True, else False.
    """
    if pr.get("isCrossRepository") is True:
        return False
    if pr.get("isCrossRepository") is not False:
        return None
    full = head_repo(pr)
    if full is None:
        return None
    return full.lower() == repo.lower()


def decide(pr, repo, marks, now):
    """The action for one PR, a value of ACTIONS. The first rule that applies gives it:

    1. Not has_label(pr) -> "none".
    2. pr.get("number") is not an int, or is a bool -> "unknown".
    3. same_repo(pr, repo) is None -> "unknown" (no run, the label stays: a bad read must not remove it).
    4. same_repo(pr, repo) is False -> "fork".
    5. str(number) in marks: now - marks[str(number)] > RUN_MAX_S -> "stale", else "busy".
    6. Otherwise -> "start".
    """
    if not has_label(pr):
        return "none"
    number = pr.get("number")
    if not isinstance(number, int) or isinstance(number, bool):
        return "unknown"
    same = same_repo(pr, repo)
    if same is None:
        return "unknown"
    if same is False:
        return "fork"
    key = str(number)
    if key in marks:
        return "stale" if now - marks[key] > RUN_MAX_S else "busy"
    return "start"


def plan(prs, repo, marks, now):
    """The actions of one pass over the open PRs. `marks` is not changed. Return a dict:

    - "start", "fork", "stale": the lists of the PR numbers with that action, in the order of `prs`.
    - "unknown": the list of the indexes in `prs` of the PRs with the action "unknown" (the number can be bad).
    - "marks": a new dict. It keeps the mark of each PR whose action is "busy", "stale" or "unknown" and whose
      str(pr.get("number")) is in `marks` (the label is still on, or the read was bad: no second run). It adds
      {str(number): int(now)} for each "start". A PR without the label, a closed PR (not in `prs`) and a fork lose
      their mark.
    """
    result = {"start": [], "fork": [], "stale": [], "unknown": [], "marks": {}}
    for index, pr in enumerate(prs):
        action = decide(pr, repo, marks, now)
        if action in ("start", "fork", "stale"):
            result[action].append(pr.get("number"))
        elif action == "unknown":
            result["unknown"].append(index)
        key = str(pr.get("number"))
        if action in ("busy", "stale", "unknown") and key in marks:
            result["marks"][key] = marks[key]
        elif action == "start":
            result["marks"][key] = int(now)
    return result
