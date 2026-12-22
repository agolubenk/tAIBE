"""Effective recall: do the lens findings on the 6 gate-passing bugs survive the docker probe (DEFECT)? (03.12)

Usage: LOCAL_LEAVES_REPO=<repo> python3 -I probe_recall.py <snapshot local-leaves dir> <mutants dir> <recall dir> <work dir>
For each bug: copy the accepted tree (mutants dir), apply the one-line bug, parse the saved lens answers of
lens_recall.py, run dispatch.confirm over the bug tree, then review.decide. Also the probes on the clean tree: a
probe that prints DEFECT on correct code is a false block.
"""
import json
import os
import shutil
import sys

D, MUT, REC, WORK = sys.argv[1:5]
sys.path.insert(0, D)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dispatch  # noqa: E402
import review  # noqa: E402
import sandbox  # noqa: E402
from lens_recall import BUGS, read  # noqa: E402


def verdicts_for(att, line):
    out = {}
    for lens in ("correctness", "tests"):
        p = os.path.join(REC, f"{att.replace('/', '-')}-L{line}-{lens}.md")
        try:
            out[lens] = review.parse(read(p))
        except review.BadVerdict:
            out[lens] = None
    return out


def tree_with(src, line, old, new, dest):
    leaf_root = src.split("/tree/")[0]
    shutil.copytree(os.path.join(MUT, leaf_root, "tree"), dest)
    rel = src.split("/tree/", 1)[1]
    path = os.path.join(dest, rel)
    lines = read(path).split("\n")
    if new is not None:
        assert old in lines[line - 1], (src, line)
        lines[line - 1] = lines[line - 1].replace(old, new, 1)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines))
    return os.path.dirname(rel)


def defect_in_handler(code):
    """True if an except handler of the probe can print DEFECT: then a crash of the probe reads as a defect."""
    import ast
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return True
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler):
            for sub in ast.walk(node):
                if isinstance(sub, ast.Constant) and sub.value == "DEFECT":
                    return True
    return False


def fixed_probe(dest, code, module_dir, name, timeout_s=120):
    """sandbox.probe with 2 changes: /w and the module dir on sys.path; DEFECT in an except handler is refused."""
    if defect_in_handler(code):
        return False, "[refused: DEFECT in an except handler]"
    pdir = os.path.join(dest, ".probes")
    os.makedirs(pdir, exist_ok=True)
    header = f"import sys\nsys.path[:0] = ['/w', {('/w/' + module_dir).rstrip('/')!r}]\n"
    with open(os.path.join(pdir, f"{name}.py"), "w", encoding="utf-8") as fh:
        fh.write(header + code + "\n")
    args = ["--network", "none", "--memory", "512m", "--cpus", "1", "--pids-limit", "64",
            "--read-only", "--tmpfs", "/tmp", "--user", "65534:65534", "--security-opt", "no-new-privileges",
            "-e", "PYTHONDONTWRITEBYTECODE=1", "-e", "HOME=/tmp", "-v", f"{os.path.abspath(dest)}:/w:ro", "-w", "/w",
            sandbox.IMAGE]
    rc, out, err = sandbox.contained(args, ["python3", "-I", f".probes/{name}.py"], timeout_s)
    tail = "\n".join((out + err).splitlines()[-5:])
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    return bool(lines) and lines[-1] == "DEFECT", tail


def main():
    if len(sys.argv) > 5 and sys.argv[5] == "fixed":
        sandbox.probe = fixed_probe
    os.makedirs(WORK, exist_ok=True)
    rows = []
    for att, src, line, old, new, _token, what in BUGS:
        for kind, mut in (("bug", new), ("clean", None)):
            dest = os.path.join(WORK, f"{att.replace('/', '-')}-L{line}-{kind}")
            module_dir = tree_with(src, line, old, mut, dest)
            v = verdicts_for(att, line)
            dispatch.confirm(v, dest, module_dir)
            dec = review.decide(v, quorum=2)
            probes = [[k, f["severity"], f.get("confirmed"), (f.get("probe_out") or "")[-120:]]
                      for k, vv in v.items() if vv for f in vv["findings"] if f["severity"] != "minor"]
            row = {"bug": f"{att} L{line}", "what": what, "tree": kind, "decision": dec["step"], "probes": probes}
            rows.append(row)
            print(json.dumps(row, ensure_ascii=False), flush=True)
    with open(os.path.join(WORK, "probe-recall.json"), "w", encoding="utf-8") as fh:
        json.dump(rows, fh, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
