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
import hashlib  # noqa: F401 — leaf L2: fingerprint() uses hashlib.sha256
import json  # noqa: F401 — leaf L2: the switch file and the baseline are JSON
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common  # noqa: E402,F401 — leaf L2: run() returns common.Finding
import r074_rules  # noqa: E402,F401 — leaf L2: in_scope() and hits()

CHECK = "r074"
SWITCH = "infra/checks/r074-rules.json"
BASELINE = "infra/checks/r074-baseline.json"
LEVEL = "warning"


def fingerprint(rule, path, line_text):
    """sha256 of f"{rule}\\0{path}\\0{norm}" (utf-8), the first 16 hex chars; norm = " ".join(line_text.split()).
    The line number is not in it: a hit keeps its fingerprint when lines above it change."""
    raise NotImplementedError


def load_switch(root):
    """The list of rules that run, in the order of r074_rules.RULES: each rule except one whose value in the JSON
    object of os.path.join(root, SWITCH) is exactly False. OSError, ValueError or a JSON value that is not a dict ->
    all rules."""
    raise NotImplementedError


def load_baseline(root):
    """The set of fingerprints from os.path.join(root, BASELINE): the list under "fingerprints". OSError, ValueError,
    a JSON value that is not a dict, or "fingerprints" that is not a list -> set()."""
    raise NotImplementedError


def scan(root, files, read_text, rules):
    """All hits as a list of (rule, path, line, message, fingerprint), in the order of `files`, then of `rules`, then
    of the hits. Only (rule, path) with r074_rules.in_scope(rule, path). text = read_text(root, path); None (binary or
    huge file) -> skip the file. The fingerprint takes the text of the hit line: text.split("\\n")[line - 1]."""
    raise NotImplementedError


def run(root, files, read_text):
    """The findings for `run.py`: common.Finding(CHECK, LEVEL, path, line, f"{rule}: {message}") for each hit of
    scan(root, files, read_text, load_switch(root)) whose fingerprint is not in load_baseline(root)."""
    raise NotImplementedError


def write_baseline(root, files, read_text):
    """Write the baseline of all hits of the rules that run (the current baseline is not read): JSON
    {"version": 1, "fingerprints": <sorted list without repeats>} with indent=1, then "\\n", to
    os.path.join(root, BASELINE); create its folder if it is missing (os.makedirs(..., exist_ok=True)). Return the
    number of fingerprints."""
    raise NotImplementedError


def main(argv=None):
    """`--write-baseline`: write_baseline over common.git_files(common.ROOT) with common.read_text, print
    f"r074 baseline: {n} fingerprints", return 0. No argument: print each finding of run(...) as
    f"{f.level} {f.where()} {f.message}" and return 0 (a warning never fails). Another argument: print the usage
    "usage: r074.py [--write-baseline]" to stderr and return 2."""
    raise NotImplementedError


if __name__ == "__main__":
    sys.exit(main())
