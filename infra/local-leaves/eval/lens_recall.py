"""Recall of the blocking lenses on bugs that pass the gate (owner order 03.12 19:23).

Usage: LOCAL_LEAVES_REPO=<repo> python3 -I lens_recall.py <snapshot local-leaves dir> <mutants dir> <out dir>
The 6 real survivors of leaf_mutants.py (the contract tests pass on them). For each: the accepted leaf.diff with the one
line changed, the same packet and gate log as the dispatcher gave; correctness and tests lenses through the shared slot.
Detected = verdict changes with a critical/major finding within 3 lines of the bug or naming the changed token.
"""
import json
import os
import re
import sys
import time

D, MUT, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
sys.path.insert(0, D)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import owui  # noqa: E402
import review  # noqa: E402
from result_status import save_rows, write_report  # noqa: E402

STATE = os.path.expanduser("~/.local/state/taibe/local-leaves")
# attempt, file, line, original text (stripped), mutated text, token the lens must name, what is wrong
BUGS = [
    ("SE-115/L1/a1", "SE-115-L1/tree/eval/nerve/relay_beat.py", 104, '"; ".join(errors)', '"".join(errors)', 'join',
     "error texts glued without a separator"),
    ("TB-169/L1/a1", "TB-169-L1/tree/infra/checks/r074_rules.py", 44, 'path.endswith(".ts")', 'path.endswith("")',
     'endswith', "env-config scope takes every file, not only .ts"),
    ("TB-169/L1/a1", "TB-169-L1/tree/infra/checks/r074_rules.py", 109, "semi != -1", "semi != -2", 'semi',
     "a select chain without ';' loses its last character"),
    ("TB-169/L1/a1", "TB-169-L1/tree/infra/checks/r074_rules.py", 116, "key=lambda h: h[0]", "key=lambda h: h[1]",
     'sorted', "hits sorted by message, not by line"),
    ("TB-169/L2/a2", "TB-169-L2/tree/infra/checks/r074.py", 113, "sys.argv[1:]", "sys.argv[2:]", 'argv',
     "the CLI drops its first argument"),
    ("TB-170/L1/a1", "TB-170-L1/tree/eval/tools/findings_core.py", 121, "if line > 0 else", "if line > 1 else", 'line',
     "line 1 is printed without its number"),
]
LENSES = [lens for lens in review.LENSES if lens["id"] in ("correctness", "tests")]


def read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def mutant_diff(diff, src_line, old, new):
    """The accepted diff with the + line of the bug changed; exactly one line must match."""
    target = "+" + src_line
    lines = diff.split("\n")
    idx = [i for i, ln in enumerate(lines) if ln == target]
    if len(idx) != 1:
        raise SystemExit(f"{len(idx)} lines match {target!r}")
    lines[idx[0]] = target.replace(old, new, 1)
    return "\n".join(lines)


def near(finding, line, token):
    where = str(finding.get("where") or "")
    nums = [int(x) for x in re.findall(r":(\d+)", where)]
    text = f"{where} {finding.get('what', '')}"
    return any(abs(n - line) <= 3 for n in nums) or token in text


def main():
    os.makedirs(OUT, exist_ok=True)
    report = os.path.join(OUT, "lens-recall.json")
    rows = []
    for att, src, line, old, new, token, what in BUGS:
        d = os.path.join(STATE, att)
        src_line = read(os.path.join(MUT, src)).splitlines()[line - 1]
        diff = mutant_diff(read(f"{d}/leaf.diff"), src_line, old, new)
        for lens in LENSES:
            msgs = review.prompt(lens, read(f"{d}/packet.txt"), diff, read(f"{d}/gate.log"))
            t0 = time.time()
            try:
                res = owui.serial_call(lens["model"], msgs, lens["options"], 600, think=lens.get("think"),
                                       client="review")
            except Exception as e:  # noqa: BLE001
                res = {"error": f"{type(e).__name__}: {e}", "content": ""}
            row = {"bug": f"{att} L{line}", "what": what, "lens": lens["id"], "wall_s": round(time.time() - t0),
                   "error": res.get("error") or ""}
            content = res.get("content") or ""
            with open(os.path.join(OUT, f"{att.replace('/', '-')}-L{line}-{lens['id']}.md"), "w",
                      encoding="utf-8") as fh:
                fh.write(content)
            try:
                v = review.parse(content)
            except review.BadVerdict as e:
                row["parse"] = f"bad: {e}"
            else:
                blocking = [f for f in v["findings"] if f["severity"] in ("critical", "major")]
                row["verdict"] = v["verdict"]
                row["detected"] = any(near(f, line, token) for f in blocking)
                row["findings"] = [[f["severity"], f.get("where"), f["what"][:150]] for f in v["findings"]]
            rows.append(row)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            save_rows(report, rows)  # краш середины прогона оставляет отчёт со сделанными строками, не прошлогодний файл
    write_report(report, rows)


if __name__ == "__main__":
    main()
