"""Build the text of a leaf packet for a local model.

Spec: docs/specs/local-leaves.md (§Пакет листа). The packet language is English (ASD-STE100). Python standard library
only. The output must be byte-exact: the dispatcher counts its tokens and the tests compare whole strings.
"""

RETURN_TEXT = ("For each file in the list of files, give its full new text in this form: a "
               "line `=== FILE: <path> ===`, then the full text of the file, then a line `=== END FILE ===`. Do not "
               "use code fences inside these blocks. Do not give a diff. After the last block, write a summary of max "
               "3 lines. Do not call tools: all data is in this packet.")
EGRESS_TEXT = "This packet contains only code and the task text. It contains no secrets and no personal data."
EXACT_TEXT = ("The contract gives these expressions as code. Use each one in the code exactly as it is written here. "
              "Do not write it in a different form.")
LEAF_KEYS = ("id", "card", "goal", "context", "files", "constraints", "gate", "acceptance", "max_answer_tokens",
             "timeout_min")


def _fence(text: str) -> str:
    """Return the number of backticks needed to fence `text` without ambiguity."""
    needed = 3
    for line in text.splitlines():
        stripped = line.lstrip(" ")
        if stripped.startswith("`"):
            run = len(stripped) - len(stripped.lstrip("`"))
            if run >= needed:
                needed = run + 1
    return "`" * needed


def fence(text: str, lang: str = "") -> str:
    """Return a fenced block that keeps `text` unchanged: fence + lang + "\\n" + body + fence.

    body is `text`, plus one "\\n" if `text` does not end with "\\n". fence is a run of backticks: 3, or 1 more than
    the longest run of backticks at the start of a line of `text` (after 0 to 3 spaces). Example: a text with the
    line "````" gets a fence of 5 backticks.
    """
    body = text if text.endswith("\n") else text + "\n"
    return f"{_fence(text)}{lang}\n{body}{_fence(text)}"


def log_tail(text: str, n: int = 200) -> str:
    """Return the last `n` lines of `text` joined with "\\n" (all lines if there are fewer). n < 1 -> ValueError."""
    if n < 1:
        raise ValueError("n must be >= 1")
    lines = text.split("\n")
    return "\n".join(lines[-n:])


def _require(leaf: dict, key: str) -> None:
    if key not in leaf:
        raise ValueError(f"missing key: {key}")


def build(leaf: dict, base_sha: str, attempt: int, retry: dict | None = None) -> str:
    """Return the packet text.

    `leaf` has the keys LEAF_KEYS. `context` is a list of {"title": str, "lang": str, "text": str}. `files`,
    `constraints` and `acceptance` are lists of str. Optional keys (spec v0.6): `tests` — list of str, the test files
    of the contract commit (Claude writes them, the gate runs them); `exact` — list of str, the contract formulas as
    code. A missing key -> ValueError("missing key: <key>") for the first missing key in LEAF_KEYS order.
    attempt < 1 -> ValueError. retry is not None and attempt == 1 -> ValueError.
    `retry` has the keys "reason", "diff", "log" (str; "diff" and "log" can be empty).

    The sections, in this order, are joined with "\\n\\n" and the text ends with "\\n":

        IDS: card=<card> leaf=<id> base_sha=<base_sha> attempt=<attempt>
        GOAL: <goal>
        CONTEXT:\\n1. <title>:\\n<fence(text, lang)>\\n2. <title>:\\n<fence(...)>        (items joined with "\\n")
        CONSTRAINTS:\\n1. Change only these files: `<f1>`, `<f2>`. Do not change other files.\\n2. <constraints[0]>...
        EXACT: <EXACT_TEXT>\\n1. <fence(exact[0])>\\n2. <fence(exact[1])>...         (only if `exact` is not empty)
        ACCEPTANCE: The command `<gate>` runs from the repository root and exits with code 0.\\n1. <acceptance[0]>...
        RETURN: <RETURN_TEXT>
        BUDGET: The answer has max <max_answer_tokens> tokens. The call has a time limit of <timeout_min> minutes.
        EGRESS: <EGRESS_TEXT>
        RETRY: Attempt <attempt - 1> failed: <reason>. Give the full new text of each file again. Fix the cause and
        keep the parts that worked.\\n1. Your change in attempt <attempt - 1>, as a diff against base_sha:\\n
        <fence(diff, "diff")>\\n2. The last lines of the log:\\n<fence(log_tail(log), "text")>   (only if retry is not None)

    A fence already ends with "```", so an item ends without "\\n". An empty `constraints` or `acceptance` list gives
    no numbered items after line 1 of that section (ACCEPTANCE then is one line). A non-empty `tests` adds the
    CONSTRAINTS item 2 "Do not write tests. The tests `<t1>`, `<t2>` are fixed and the gate runs them. Make them
    pass." — the items of `constraints` then start at 3.
    """
    for key in LEAF_KEYS:
        _require(leaf, key)
    if attempt < 1:
        raise ValueError("attempt must be >= 1")
    if retry is not None and attempt == 1:
        raise ValueError("retry is not allowed at attempt 1")

    sections = [
        f"IDS: card={leaf['card']} leaf={leaf['id']} base_sha={base_sha} attempt={attempt}",
        f"GOAL: {leaf['goal']}",
    ]

    context_lines = []
    for i, item in enumerate(leaf["context"], 1):
        context_lines.append(f"{i}. {item['title']}:\n{fence(item['text'], item['lang'])}")
    sections.append("CONTEXT:\n" + "\n".join(context_lines))

    files = leaf["files"]
    constraint_line = (f"1. Change only these files: {', '.join('`' + f + '`' for f in files)}. "
                       "Do not change other files.")
    constraint_items = [constraint_line]
    tests = leaf.get("tests") or []
    if tests:
        constraint_items.append(f"2. Do not write tests. The tests {', '.join('`' + t + '`' for t in tests)} are "
                                "fixed and the gate runs them. Make them pass.")
    first = len(constraint_items) + 1
    constraint_items += [f"{i}. {c}" for i, c in enumerate(leaf["constraints"], first)]
    sections.append("CONSTRAINTS:\n" + "\n".join(constraint_items))
    exact = leaf.get("exact") or []
    if exact:
        sections.append(f"EXACT: {EXACT_TEXT}\n" + "\n".join(f"{i}. {fence(code)}" for i, code in enumerate(exact, 1)))

    acceptance_line = (f"The command `{leaf['gate']}` runs from the repository root and exits with code 0.")
    acceptance_items = [acceptance_line] + [f"{i}. {a}" for i, a in enumerate(leaf["acceptance"], 1)]
    sections.append("ACCEPTANCE: " + "\n".join(acceptance_items))

    sections.append(f"RETURN: {RETURN_TEXT}")
    sections.append(f"BUDGET: The answer has max {leaf['max_answer_tokens']} tokens. The call has a time limit of "
                    f"{leaf['timeout_min']} minutes.")
    sections.append(f"EGRESS: {EGRESS_TEXT}")

    if retry is not None:
        retry_lines = [
            f"Attempt {attempt - 1} failed: {retry['reason']}. Give the full new text of each file again. Fix the "
            "cause and keep the parts that worked.",
            f"1. Your change in attempt {attempt - 1}, as a diff against base_sha:\n{fence(retry['diff'], 'diff')}",
            f"2. The last lines of the log:\n{fence(log_tail(retry['log']), 'text')}",
        ]
        sections.append("RETRY: " + "\n".join(retry_lines))

    return "\n\n".join(sections) + "\n"
