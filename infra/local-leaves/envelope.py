"""Parse the answer of a local model: the full new text of each file, the paths, the check against allowed files.

Spec: docs/specs/local-leaves.md (§Пакет листа, §Отказы). Python standard library only.

The answer format (packet.RETURN_TEXT): for each file a line "=== FILE: <path> ===", the full text of the file, a line
"=== END FILE ===". The model gives whole files, not a diff: in the pilot 02.12 a diff from the model did not apply or
did not come at all, whole files passed the gate at the first try. The dispatcher makes the diff with git.
"""

import ast

START = "=== FILE: "
END = "=== END FILE ==="
GATE_PY = (3, 12)   # syntax of the gate image: sandbox.DEFAULT_IMAGE taibe-leaf-gate:py3.12 (python:3.12-slim)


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


def same_text(a: str, b: str) -> bool:
    """The same file text: line endings and the trailing newline do not matter (git show against the model answer)."""
    return a.replace("\r\n", "\n").rstrip("\n") == b.replace("\r\n", "\n").rstrip("\n")


def drop_unchanged_tests(files: dict, tests: list, base: dict) -> dict:
    """A copy of `files` without the test files the answer repeats exactly as at base (OPS-112 N4).

    The model may echo a fixed test file unchanged (the tests are in the packet); that is not a change of the tests
    (precheck item 1) and does not spend the attempt. `base` is {path: text at base} of the test files.
    """
    return {p: t for p, t in files.items() if not (p in tests and p in base and same_text(t, base[p]))}


def _compile_reason(path: str, e: SyntaxError) -> str:
    """OPS-112 N3: a SyntaxError without a line (a null byte on 3.12+) has no "line <n>" in the reason."""
    where = f" line {e.lineno}" if e.lineno is not None else ""
    return f"{path} does not compile: {type(e).__name__}{where}: {e.msg}"


def syntax_error(text: str, path: str, feature_version=GATE_PY) -> str:
    """The first compile error of a .py text as "<path> does not compile: …", or "" (OPS-112 N1, N2).

    The syntax is checked against the gate's Python (`feature_version`, GATE_PY), not the host's: the dispatcher runs
    on the Mac's 3.14 and the gate is python:3.12-slim, so syntax newer than 3.12 must fail here, not at the gate.
    The built-in compile() then catches what only the compiler sees (a return outside a function); the code is not run.
    MemoryError and RecursionError of either call (a pathological text from the model) -> "<path> is nested too deep".
    """
    try:
        ast.parse(text, filename=path, mode="exec", feature_version=feature_version)
    except SyntaxError as e:
        return _compile_reason(path, e)
    except (MemoryError, RecursionError):
        return f"{path} is nested too deep"
    try:
        compile(text, path, "exec", dont_inherit=True)
    except SyntaxError as e:
        return _compile_reason(path, e)
    except ValueError as e:
        return f"{path} does not compile: ValueError: {e}"
    except (MemoryError, RecursionError):
        return f"{path} is nested too deep"
    return ""


def precheck(files: dict, leaf_files: list, tests: list) -> str:
    """Checks of the answer before the gate (spec v0.6, item 3). Return the reason of the first failed check, or "".

    `files` is the result of extract_files (an unchanged copy of a test file is dropped before this call,
    `drop_unchanged_tests`). The checks, in this order (the first that fails gives the result):

    1. A path of `tests` is in `files` -> "the answer changes the test file <path>: the tests are fixed, give only the
       code files". The test files are in the contract commit: Claude writes them, the model does not change them.
    2. A path of `leaf_files` is not in `files` -> "the answer has no block for <path>: give the full text of each
       file in the list".
    3. A ".py" file of `files` does not compile with the syntax of the gate's Python 3.12 (built-in compile(), the code
       is not run) -> "<path> does not compile: <ErrorName> line <n>: <message>"; a SyntaxError without a line (a
       null byte on 3.12+) -> "<path> does not compile: SyntaxError: <message>"; a ValueError of compile() ->
       "<path> does not compile: ValueError: <message>"; MemoryError or RecursionError -> "<path> is nested too
       deep" (`syntax_error`).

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
        why = syntax_error(text, path)
        if why:
            return why
    return ""
