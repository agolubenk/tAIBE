"""Parse the answer of a local model: the full new text of each file, the paths, the check against allowed files.

Spec: docs/specs/local-leaves.md (§Пакет листа, §Отказы). Python standard library only.

The answer format (packet.RETURN_TEXT): for each file a line "=== FILE: <path> ===", the full text of the file, a line
"=== END FILE ===". The model gives whole files, not a diff: in the pilot 02.12 a diff from the model did not apply or
did not come at all, whole files passed the gate at the first try. The dispatcher makes the diff with git.
"""

START = "=== FILE: "
END = "=== END FILE ==="


class BadAnswer(ValueError):
    """The answer has no usable files. str(error) is the reason; the dispatcher puts it in the RETRY section."""


def extract_files(answer: str) -> dict:
    """Return {path: full text} for each file block of the answer, in the order of the answer.

    1. A start line is a line that starts with "=== FILE: " and ends with " ===" (trailing spaces allowed); the path
       is the text between them, stripped. An empty path -> BadAnswer("empty path").
    2. The body is the lines after the start line up to the next end line. An end line is exactly END, or
       "=== END FILE: <the same path> ===" (models write both forms); trailing spaces allowed.
    3. If the first line of the body starts with "```" and the last line of the body is "```", remove both lines.
    4. The text of a file is the body lines joined with "\\n", plus one "\\n" at the end (also for an empty body).
    5. No start line -> BadAnswer("no file block"). A start line without an END line -> BadAnswer("unclosed file
       block: <path>"). The same path twice -> BadAnswer("duplicate file: <path>").
    6. A path that starts with "/" or has a ".." part (split on "/") -> BadAnswer("unsafe path: <path>").
    """
    raise NotImplementedError


def outside(paths: list, allowed: list) -> list:
    """Return the sorted paths that are not in `allowed` (exact string match, no globs)."""
    raise NotImplementedError
