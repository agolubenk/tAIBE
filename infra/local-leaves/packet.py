"""Build the text of a leaf packet for a local model.

Spec: docs/specs/local-leaves.md (§Пакет листа). The packet language is English (ASD-STE100). Python standard library
only. The output must be byte-exact: the dispatcher counts its tokens and the tests compare whole strings.
"""

RETURN_TEXT = ("For each file in the list of files that you change or create, give its full new text in this form: a "
               "line `=== FILE: <path> ===`, then the full text of the file, then a line `=== END FILE ===`. Do not "
               "use code fences inside these blocks. Do not give a diff. After the last block, write a summary of max "
               "3 lines. Do not call tools: all data is in this packet.")
EGRESS_TEXT = "This packet contains only code and the task text. It contains no secrets and no personal data."
LEAF_KEYS = ("id", "card", "goal", "context", "files", "constraints", "gate", "acceptance", "max_answer_tokens",
             "timeout_min")


def fence(text: str, lang: str = "") -> str:
    """Return a fenced block that keeps `text` unchanged: fence + lang + "\\n" + body + fence.

    body is `text`, plus one "\\n" if `text` does not end with "\\n". fence is a run of backticks: 3, or 1 more than
    the longest run of backticks at the start of a line of `text` (after 0 to 3 spaces). Example: a text with the
    line "````" gets a fence of 5 backticks.
    """
    raise NotImplementedError


def log_tail(text: str, n: int = 200) -> str:
    """Return the last `n` lines of `text` joined with "\\n" (all lines if there are fewer). n < 1 -> ValueError."""
    raise NotImplementedError


def build(leaf: dict, base_sha: str, attempt: int, retry: dict | None = None) -> str:
    """Return the packet text.

    `leaf` has the keys LEAF_KEYS. `context` is a list of {"title": str, "lang": str, "text": str}. `files`,
    `constraints` and `acceptance` are lists of str. A missing key -> ValueError("missing key: <key>") for the first
    missing key in LEAF_KEYS order. attempt < 1 -> ValueError. retry is not None and attempt == 1 -> ValueError.
    `retry` has the keys "reason", "diff", "log" (str; "diff" and "log" can be empty).

    The sections, in this order, are joined with "\\n\\n" and the text ends with "\\n":

        IDS: card=<card> leaf=<id> base_sha=<base_sha> attempt=<attempt>
        GOAL: <goal>
        CONTEXT:\\n1. <title>:\\n<fence(text, lang)>\\n2. <title>:\\n<fence(...)>        (items joined with "\\n")
        CONSTRAINTS:\\n1. Change only these files: `<f1>`, `<f2>`. Do not change other files.\\n2. <constraints[0]>...
        ACCEPTANCE: The command `<gate>` runs from the repository root and exits with code 0.\\n1. <acceptance[0]>...
        RETURN: <RETURN_TEXT>
        BUDGET: The answer has max <max_answer_tokens> tokens. The call has a time limit of <timeout_min> minutes.
        EGRESS: <EGRESS_TEXT>
        RETRY: Attempt <attempt - 1> failed: <reason>. Give the full new text of each file again. Fix the cause and
        keep the parts that worked.\\n1. Your change in attempt <attempt - 1>, as a diff against base_sha:\\n
        <fence(diff, "diff")>\\n2. The last lines of the log:\\n<fence(log_tail(log), "text")>   (only if retry is not None)

    A fence already ends with "```", so an item ends without "\\n". An empty `constraints` or `acceptance` list gives
    no numbered items after line 1 of that section (ACCEPTANCE then is one line).
    """
    raise NotImplementedError
