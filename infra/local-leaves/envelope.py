"""Parse the answer of a local model: the full new text of each file, the paths, the check against allowed files.

Spec: docs/specs/local-leaves.md (§Пакет листа, §Отказы). Python standard library only.

The answer format (packet.RETURN_TEXT): for each file a line "=== FILE: <path> ===", the full text of the file, a line
"=== END FILE ===". The model gives whole files, not a diff: in the pilot 02.12 a diff from the model did not apply or
did not come at all, whole files passed the gate at the first try. The dispatcher makes the diff with git.
"""

import ast

START = "=== FILE: "
END = "=== END FILE ==="


class BadAnswer(ValueError):
    """The answer has no usable files. str(error) is the reason; the dispatcher puts it in the RETRY section."""


def _start_path(line: str):
    """Return the path if the line opens a file block ("" for an empty path), else None.

    A start line starts with "=== FILE: " and ends with " ===" (trailing spaces allowed); the path is the text
    between them, stripped.
    """
    line = line.rstrip()
    if line.startswith(START.rstrip()) and line.endswith(" ===") and len(line) >= len(START) + 3:
        return line[len(START.rstrip()):-len(" ===")].strip()
    return None


def _end_matches(line: str, path: str) -> bool:
    """Return True if the line closes the block of `path`.

    An end line is exactly END, or "=== END FILE: <the same path> ===" (trailing spaces allowed).
    """
    if line == END:
        return True
    prefix = "=== END FILE: "
    if line.startswith(prefix) and line.endswith(" ==="):
        return line[len(prefix):-len(" ===")].strip() == path
    return False


def _unsafe(path: str) -> bool:
    """Return True if the path starts with "/" or has a ".." part (split on "/")."""
    return path.startswith("/") or ".." in path.split("/")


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
    lines = answer.split("\n")
    paths: list[str] = []
    result: dict[str, str] = {}
    i = 0
    n = len(lines)
    while i < n:
        path = _start_path(lines[i])
        if path is not None:
            if not path:
                raise BadAnswer("empty path")
            if _unsafe(path):
                raise BadAnswer(f"unsafe path: {path}")
            if path in result:
                raise BadAnswer(f"duplicate file: {path}")
            i += 1
            body: list[str] = []
            while i < n and not _end_matches(lines[i].rstrip(), path):
                body.append(lines[i])
                i += 1
            if i >= n:
                raise BadAnswer(f"unclosed file block: {path}")
            if len(body) >= 2 and body[0].startswith("```") and body[-1].rstrip() == "```":
                body = body[1:-1]
            result[path] = "\n".join(body) + "\n"
            paths.append(path)
        i += 1
    if not paths:
        raise BadAnswer("no file block")
    return result


def outside(paths: list, allowed: list) -> list:
    """Return the sorted paths that are not in `allowed` (exact string match, no globs)."""
    allowed_set = set(allowed)
    return sorted(p for p in paths if p not in allowed_set)


def precheck(files: dict, leaf_files: list, tests: list) -> str:
    """Checks of the answer before the gate (spec v0.6, item 3). Return the reason of the first failed check, or "".

    `files` is the result of extract_files. The checks, in this order (the first that fails gives the result):

    1. A path of `tests` is in `files` -> "the answer changes the test file <path>: the tests are fixed, give only the
       code files". The test files are in the contract commit: Claude writes them, the model does not change them.
    2. A path of `leaf_files` is not in `files` -> "the answer has no block for <path>: give the full text of each
       file in the list".
    3. A ".py" file of `files` does not parse as Python 3.12 (`ast.parse` with `feature_version=(3, 12)`) or does
       not compile (built-in compile(), the code is not run) -> "<path> does not compile: <ErrorName> line <n>:
       <message>". The parse goes first: the dispatcher runs on a newer Python than the gate (3.12), so syntax that
       only a newer Python accepts must be refused before the gate. A SyntaxError without a line number (a null
       byte) gives "<path> does not compile: <ErrorName>: <message>" (no "line None"). A ValueError of compile()
       gives "<path> does not compile: ValueError: <message>".
    4. `ast.parse` or `compile` raises MemoryError or RecursionError (an expression nested too deep) ->
       "<path> is nested too deep".

    Example: precheck({"a.py": "x = (\\n"}, ["a.py"], []) == "a.py does not compile: SyntaxError line 1: '(' was
    never closed" (the message text is the text of the Python that runs the dispatcher).
    """
    for path in tests:
        if path in files:
            return f"the answer changes the test file {path}: the tests are fixed, give only the code files"
    for path in leaf_files:
        if path not in files:
            return f"the answer has no block for {path}: give the full text of each file in the list"
    for path, text in files.items():
        if not path.endswith(".py"):
            continue
        try:
            ast.parse(text, filename=path, feature_version=(3, 12))
            compile(text, path, "exec", dont_inherit=True)
        except (MemoryError, RecursionError):
            return f"{path} is nested too deep"
        except SyntaxError as e:
            if e.lineno is None:
                return f"{path} does not compile: {type(e).__name__}: {e.msg}"
            return f"{path} does not compile: {type(e).__name__} line {e.lineno}: {e.msg}"
        except ValueError as e:
            return f"{path} does not compile: ValueError: {e}"
    return ""
