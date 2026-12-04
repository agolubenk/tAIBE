"""TB-23 S23-3 (TB-169): run the R-074 rules over the repository, with a switch file and a baseline.

Contract for leaf L2 (`docs/specs/local-leaves.md`, v0.6). Tests: `infra/checks/test_r074.py`. Rules: `r074_rules.py`.

- Switch file `infra/checks/r074-rules.json`: {"<rule>": true | false}. A rule with the value false does not run (its
  hits() is not called). A missing file, a bad file, a missing rule or another value -> the rule runs.
- Baseline `infra/checks/r074-baseline.json`: {"version": 1, "fingerprints": ["<16 hex>", ...]} — the hits that were
  in the code when the check was switched on. They do not go to the report; a new hit does. A missing or bad file ->
  an empty baseline. `python3 -I infra/checks/r074.py --write-baseline` writes it from the current code.
- Findings have the level "warning": the first week a PR does not fail (`run.py` fails only on "error"); the move to
  "error" is a PR with three lenses.
"""
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common
import r074_rules

CHECK = "r074"
SWITCH = "infra/checks/r074-rules.json"
BASELINE = "infra/checks/r074-baseline.json"
LEVEL = "warning"


def fingerprint(rule, path, line_text):
    """sha256 of f"{rule}\0{path}\0{norm}" (utf-8), the first 16 hex chars; norm = " ".join(line_text.split()).
    The line number is not in it: a hit keeps its fingerprint when lines above it change."""
    norm = " ".join(line_text.split())
    return hashlib.sha256(f"{rule}\0{path}\0{norm}".encode("utf-8")).hexdigest()[:16]


def load_switch(root):
    """The list of rules that run, in the order of r074_rules.RULES: each rule except one whose value in the JSON
    object of os.path.join(root, SWITCH) is exactly False. OSError, ValueError or a JSON value that is not a dict ->
    all rules."""
    try:
        with open(os.path.join(root, SWITCH), encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return list(r074_rules.RULES)
    if not isinstance(data, dict):
        return list(r074_rules.RULES)
    return [r for r in r074_rules.RULES if data.get(r) is not False]


def load_baseline(root):
    """The set of fingerprints from os.path.join(root, BASELINE): the list under "fingerprints". OSError, ValueError,
    a JSON value that is not a dict, or "fingerprints" that is not a list -> set()."""
    try:
        with open(os.path.join(root, BASELINE), encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return set()
    if not isinstance(data, dict):
        return set()
    fps = data.get("fingerprints")
    if not isinstance(fps, list):
        return set()
    return set(fps)


def scan(root, files, read_text, rules):
    """All hits as a list of (rule, path, line, message, fingerprint), in the order of `files`, then of `rules`, then
    of the hits. Only (rule, path) with r074_rules.in_scope(rule, path). text = read_text(root, path); None (binary or
    huge file) -> skip the file. The fingerprint takes the text of the hit line: text.split("\\n")[line - 1]."""
    out = []
    for path in files:
        text = read_text(root, path)
        if text is None:
            continue
        lines = text.split("\n")
        for rule in rules:
            if not r074_rules.in_scope(rule, path):
                continue
            for line, message in r074_rules.hits(rule, text):
                out.append((rule, path, line, message,
                            fingerprint(rule, path, lines[line - 1])))
    return out


def run(root, files, read_text):
    """The findings for `run.py`: common.Finding(CHECK, LEVEL, path, line, f"{rule}: {message}") for each hit of
    scan(root, files, read_text, load_switch(root)) whose fingerprint is not in load_baseline(root)."""
    hits = scan(root, files, read_text, load_switch(root))
    baseline = load_baseline(root)
    return [common.Finding(CHECK, LEVEL, path, line, f"{rule}: {message}")
            for rule, path, line, message, _fp in hits if _fp not in baseline]


def write_baseline(root, files, read_text):
    """Write the baseline of all hits of the rules that run (the current baseline is not read): JSON
    {"version": 1, "fingerprints": <sorted list without repeats>} with indent=1, then "\\n", to
    os.path.join(root, BASELINE); create its folder if it is missing (os.makedirs(..., exist_ok=True)). Return the
    number of fingerprints."""
    fps = {fp for _, _, _, _, fp in scan(root, files, read_text, load_switch(root))}
    ordered = sorted(fps)
    folder = os.path.dirname(os.path.join(root, BASELINE))
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(root, BASELINE), "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"version": 1, "fingerprints": ordered}, indent=1) + "\n")
    return len(ordered)


def main(argv=None):
    """`--write-baseline`: write_baseline over common.git_files(common.ROOT) with common.read_text, print
    f"r074 baseline: {n} fingerprints", return 0. No argument: print each finding of run(...) as
    f"{f.level} {f.where()} {f.message}" and return 0 (a warning never fails). Another argument: print the usage
    "usage: r074.py [--write-baseline]" to stderr and return 2."""
    args = sys.argv[1:] if argv is None else argv
    if args == ["--write-baseline"]:
        n = write_baseline(common.ROOT, common.git_files(common.ROOT), common.read_text)
        print(f"r074 baseline: {n} fingerprints")
        return 0
    if not args:
        for f in run(common.ROOT, common.git_files(common.ROOT), common.read_text):
            print(f"{f.level} {f.where()} {f.message}")
        return 0
    print("usage: r074.py [--write-baseline]", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
