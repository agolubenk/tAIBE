"""Mutation score of the contract tests (the gate) on the accepted leaf code (owner order 03.12 19:23).

Usage: python3 -I leaf_mutants.py <repo> <out dir>
For each leaf: export the leaf commit (git archive) into <out>/<leaf>/tree, mutate only the lines the leaf added
(leaf.diff of the accepted attempt), run the gate command per mutant (timeout 30 s), record killed / survived.
Operators: compare flip, and/or swap, drop `not`, int constant +1, True/False swap, non-empty str -> "",
return value -> None. A survivor is a candidate gap of the tests or an equivalent mutant: read it before a verdict.
"""
import ast
import copy
import json
import os
import re
import subprocess
import sys
import tarfile
import io

REPO, OUT = sys.argv[1], sys.argv[2]
STATE = os.path.expanduser("~/.local/state/taibe/local-leaves")
LEAVES = [  # leaf, commit, file, gate test, accepted attempt
    ("SE-115-L1", "1de6293c6", "eval/nerve/relay_beat.py", "eval/nerve/test_relay_beat.py", "SE-115/L1/a1"),
    ("TB-169-L1", "3ddad5769", "infra/checks/r074_rules.py", "infra/checks/test_r074_rules.py", "TB-169/L1/a1"),
    ("TB-169-L2", "53e7b05ff", "infra/checks/r074.py", "infra/checks/test_r074.py", "TB-169/L2/a2"),
    ("TB-170-L1", "d493bc008", "eval/tools/findings_core.py", "eval/tools/test_findings_core.py", "TB-170/L1/a1"),
    ("TB-172-L1", "1c01b30e7", "eval/nerve/review_button.py", "eval/nerve/test_review_button.py", "TB-172/L1/a1"),
]
SWAP = {ast.Eq: ast.NotEq, ast.NotEq: ast.Eq, ast.Lt: ast.GtE, ast.GtE: ast.Lt, ast.Gt: ast.LtE, ast.LtE: ast.Gt,
        ast.In: ast.NotIn, ast.NotIn: ast.In, ast.Is: ast.IsNot, ast.IsNot: ast.Is}


def added_lines(diff_text, path):
    """New-file line numbers of the + lines of `path` in a unified diff."""
    lines, cur, inside = set(), 0, False
    for ln in diff_text.splitlines():
        if ln.startswith("+++ "):
            inside = ln[4:].endswith(path)
            continue
        if not inside:
            continue
        m = re.match(r"@@ -\d+(?:,\d+)? \+(\d+)", ln)
        if m:
            cur = int(m.group(1))
            continue
        if ln.startswith("+"):
            lines.add(cur)
            cur += 1
        elif ln.startswith("-"):
            continue
        else:
            cur += 1
    return lines


def sites(tree, lines):
    """(node index in ast.walk order, kind, line) of each mutation site on an added line."""
    out = []
    for i, node in enumerate(ast.walk(tree)):
        ln = getattr(node, "lineno", None)
        if ln not in lines:
            continue
        if isinstance(node, ast.Compare):
            out += [(i, ("cmp", j), ln) for j, op in enumerate(node.ops) if type(op) in SWAP]
        elif isinstance(node, ast.BoolOp):
            out.append((i, ("bool",), ln))
        elif isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            out.append((i, ("not",), ln))
        elif isinstance(node, ast.Constant) and type(node.value) is int:
            out.append((i, ("int",), ln))
        elif isinstance(node, ast.Constant) and type(node.value) is bool:
            out.append((i, ("boolc",), ln))
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value and len(node.value) < 80:
            out.append((i, ("str",), ln))
        elif isinstance(node, ast.Return) and node.value is not None and not (
                isinstance(node.value, ast.Constant) and node.value.value is None):
            out.append((i, ("ret",), ln))
    return out


def mutate(tree, idx, kind):
    t = copy.deepcopy(tree)
    node = list(ast.walk(t))[idx]
    k = kind[0]
    if k == "cmp":
        node.ops[kind[1]] = SWAP[type(node.ops[kind[1]])]()
    elif k == "bool":
        node.op = ast.Or() if isinstance(node.op, ast.And) else ast.And()
    elif k == "not":
        return t, node  # replaced by its operand below
    elif k == "int":
        node.value = node.value + 1
    elif k == "boolc":
        node.value = not node.value
    elif k == "str":
        node.value = ""
    elif k == "ret":
        node.value = ast.Constant(None)
    return t, None


class DropNot(ast.NodeTransformer):
    def __init__(self, target):
        self.target = target

    def visit_UnaryOp(self, node):
        self.generic_visit(node)
        return node.operand if node is self.target else node


def run_gate(root, test):
    try:
        # -B: no .pyc. Two mutants of the same size written in the same second would load the stale bytecode.
        p = subprocess.run([sys.executable, "-I", "-B", test], cwd=root, capture_output=True, text=True, timeout=30)
        return p.returncode
    except subprocess.TimeoutExpired:
        return "timeout"


def main():
    summary = []
    for leaf, commit, path, test, att in LEAVES:
        root = os.path.join(OUT, leaf, "tree")
        os.makedirs(root, exist_ok=True)
        tar = subprocess.run(["git", "-C", REPO, "archive", commit], capture_output=True, check=True).stdout
        with tarfile.open(fileobj=io.BytesIO(tar)) as tf:
            tf.extractall(root, filter="data")
        src_path = os.path.join(root, path)
        original = open(src_path, encoding="utf-8").read()
        base_rc = run_gate(root, test)
        diff = open(os.path.join(STATE, att, "leaf.diff"), encoding="utf-8").read()
        lines = added_lines(diff, path)
        tree = ast.parse(original)
        found = sites(tree, lines)
        rows = []
        for n, (idx, kind, ln) in enumerate(found):
            t, target = mutate(tree, idx, kind)
            if kind[0] == "not":
                target = list(ast.walk(t))[idx]
                t = DropNot(target).visit(t)
            ast.fix_missing_locations(t)
            try:
                code = ast.unparse(t)
            except Exception as e:  # noqa: BLE001
                rows.append({"n": n, "kind": kind[0], "line": ln, "rc": f"unparse {e}"})
                continue
            with open(src_path, "w", encoding="utf-8") as fh:
                fh.write(code)
            rc = run_gate(root, test)
            rows.append({"n": n, "kind": kind[0], "line": ln, "rc": rc,
                         "src": original.splitlines()[ln - 1].strip()[:160]})
        with open(src_path, "w", encoding="utf-8") as fh:
            fh.write(original)
        killed = sum(1 for r in rows if r["rc"] not in (0,))
        survived = [r for r in rows if r["rc"] == 0]
        summary.append({"leaf": leaf, "base_rc": base_rc, "added_lines": len(lines), "mutants": len(rows),
                        "killed": killed, "survived": len(survived)})
        with open(os.path.join(OUT, leaf, "mutants.json"), "w", encoding="utf-8") as fh:
            json.dump(rows, fh, ensure_ascii=False, indent=1)
        print(json.dumps(summary[-1]), flush=True)
        for r in survived:
            print(f"   SURVIVED #{r['n']} {r['kind']} L{r['line']}: {r['src']}", flush=True)
    with open(os.path.join(OUT, "summary.json"), "w", encoding="utf-8") as fh:
        json.dump(summary, fh, indent=1)


if __name__ == "__main__":
    main()
