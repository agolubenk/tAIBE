"""The answer limit of the author and the leaf marks of a contract file (OPS-114, improvement 4).

Improvement 4 of `docs/ai/local-leaves-eval-2026-12-03.md`: the author model returns whole files, so its answer limit
follows the size of the leaf files (LIMIT_FACTOR x their tokens, at least LIMIT_MIN, at most the ceiling of the leaf).
A reasoning loop then stops early: on 03.12 leaf TB-169 L2 spent 132 s and 12 000 tokens on one sentence about a mark.
A contract file marks each import that only the leaf code uses with `# noqa: F401 — leaf <id>`. The dispatcher, not
the model, removes the mark at acceptance, if the import is now used. Pure functions: no network, no files.
"""
import ast
import re

LIMIT_FACTOR = 4         # whole files come back: the answer is about the size of the files plus the new code
LIMIT_MIN = 4000         # a small contract file still gets room for its code
LIMIT_MAX = 12000        # the old fixed limit (spec v0.6), now the ceiling
MARK = "# noqa: F401 — leaf"


def answer_limit(file_tokens: int, ceiling: int = LIMIT_MAX) -> int:
    """The num_predict of the author call for leaf files of `file_tokens` tokens.

    LIMIT_FACTOR x file_tokens, at least LIMIT_MIN, at most LIMIT_MAX, and never more than `ceiling` (the
    max_answer_tokens of the leaf or of the tree defaults). A ceiling below LIMIT_MIN wins over LIMIT_MIN.
    answer_limit(500) -> 4000; answer_limit(2000) -> 8000; answer_limit(5000) -> 12000; answer_limit(2000, 6000) -> 6000.
    """
    return min(ceiling, LIMIT_MAX, max(LIMIT_MIN, LIMIT_FACTOR * file_tokens))


def bound_names(node) -> list:
    """The names that one `ast.Import` or `ast.ImportFrom` node binds, in source order.

    `import os` -> ["os"]; `import os.path` -> ["os"]; `import numpy as np` -> ["np"];
    `from a.b import c, d as e` -> ["c", "e"]; `from x import *` -> [].
    """
    if isinstance(node, ast.Import):
        return [alias.name.split(".")[0] if alias.asname is None else alias.asname
                for alias in node.names]
    if isinstance(node, ast.ImportFrom):
        if any(alias.name == "*" for alias in node.names):
            return []
        return [alias.name if alias.asname is None else alias.asname for alias in node.names]
    return []


def used_names(tree) -> set:
    """The names that the module `tree` uses outside its import statements.

    Each `ast.Name` id counts (any context). Each string item of a list or a tuple assigned to `__all__` at module
    level counts too, as for pyflakes. The names in import statements do not count.
    """
    names = {child.id for child in ast.walk(tree) if isinstance(child, ast.Name)}
    for stmt in tree.body:  # module level only
        if not isinstance(stmt, ast.Assign) or not isinstance(stmt.value, (ast.List, ast.Tuple)):
            continue
        if any(getattr(target, "id", None) == "__all__" for target in stmt.targets):
            names.update(item.value for item in stmt.value.elts
                         if isinstance(item, ast.Constant) and isinstance(item.value, str))
    return names


def strip_marks(text: str) -> str:
    """The text of a Python file without the leaf marks of the imports that the file now uses.

    For each import statement whose first line contains MARK: if every name that it binds is in used_names, remove
    the mark from that line: from the spaces before MARK to the end of the line. If one of its names is not used,
    keep the mark: lint then shows the unused import to Claude. `from x import *` keeps its mark. Other lines do not
    change; the line endings and the final newline stay. A text that does not parse comes back unchanged.
    """
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):
        return text
    used = used_names(tree)
    lines = text.splitlines(keepends=True)
    for node in ast.walk(tree):
        if not isinstance(node, (ast.Import, ast.ImportFrom)):
            continue
        if MARK not in lines[node.lineno - 1]:
            continue
        names = bound_names(node)  # [] for `from x import *`: the mark stays
        if names and all(name in used for name in names):
            line = lines[node.lineno - 1]
            ending = re.search(r"\r?\n$", line)
            stripped = line[:line.index(MARK)]
            stripped = re.sub(r"\s+$", "", stripped)
            lines[node.lineno - 1] = stripped + (ending.group(0) if ending else "")
    return "".join(lines)
