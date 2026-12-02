"""Parse the answer of a local model: the one ```diff block, the paths it touches, the check against allowed files.

Spec: docs/specs/local-leaves.md (§Пакет листа, §Отказы). Python standard library only.
"""


class BadDiff(ValueError):
    """The answer has no usable diff. str(error) is the reason; the dispatcher puts it in the RETRY section."""


def extract_diff(answer: str) -> str:
    """Return the body of the only fenced block with the info string `diff`.

    The dispatcher removes the reasoning spans of the model before this call (dispatch.py, not this module).

    1. An opening fence is a line that is a run of 3 or more backticks and then "diff" (trailing spaces allowed),
       for example "```diff" or "````diff".
    2. The body is the lines after the opening fence up to the next line that is exactly the same run of backticks
       (trailing spaces allowed). The closing fence is not part of the body.
    3. No opening fence -> BadDiff("no diff block").
    4. Two or more blocks -> BadDiff("<n> diff blocks"), for example BadDiff("2 diff blocks").
    5. An opening fence without a closing fence -> BadDiff("unclosed diff block").
    6. A body without a non-space character -> BadDiff("empty diff block").
    7. The result ends with exactly one "\\n".
    """
    raise NotImplementedError


def diff_paths(diff: str) -> list[str]:
    """Return the sorted unique repository-relative paths that the diff creates, changes or deletes.

    1. A file header is a line that starts with "--- " and the next line starts with "+++ ".
    2. From both lines of a header, take the text after the 4-character prefix up to the first tab (if any), then
       strip spaces.
    3. "/dev/null" is not a path. Remove one leading "a/" or "b/".
    4. No file header -> BadDiff("no file header").
    5. A path that starts with "/" or has a ".." part (split on "/") -> BadDiff("unsafe path: <path>").
    """
    raise NotImplementedError


def outside(paths: list[str], allowed: list[str]) -> list[str]:
    """Return the sorted paths that are not in `allowed` (exact string match, no globs)."""
    raise NotImplementedError
