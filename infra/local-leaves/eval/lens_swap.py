"""Correctness lens with other models: recall on 6 gate-passing bugs, false blocks on 5 clean leaves (03.12).

Usage: LOCAL_LEAVES_REPO=<repo> python3 -I lens_swap.py <snapshot local-leaves dir> <mutants dir> <out dir>
Variants: the correctness focus on gpt-oss:20b (think low, the options of the tests lens) and on qwen3.8:27b-q4_K_M;
and the tests lens unchanged (control for the clean set). Same packet, diff and gate log as lens_recall.py.
"""
import json
import os
import sys
import time

D, MUT, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
sys.path.insert(0, D)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import owui  # noqa: E402
import review  # noqa: E402
from lens_recall import BUGS, mutant_diff, read  # noqa: E402
from result_status import save_rows, write_report  # noqa: E402

STATE = os.path.expanduser("~/.local/state/taibe/local-leaves")
CLEAN = ["SE-115/L1/a1", "TB-169/L1/a1", "TB-169/L2/a2", "TB-170/L1/a1", "TB-172/L1/a1"]
BY_ID = {lens["id"]: lens for lens in review.LENSES}
TESTS = BY_ID["tests"]
VARIANTS = [
    ("corr-gptoss", {**BY_ID["correctness"], "model": TESTS["model"], "think": TESTS["think"],
                     "options": TESTS["options"]}),
    ("corr-qwen38", {**BY_ID["correctness"], "model": "qwen3.8:27b-q4_K_M", "think": False,
                     "options": BY_ID["correctness"]["options"]}),
]


def cases():
    for att, src, line, old, new, _token, what in BUGS:
        src_line = read(os.path.join(MUT, src)).splitlines()[line - 1]
        yield f"bug {att} L{line}", att, mutant_diff(read(f"{STATE}/{att}/leaf.diff"), src_line, old, new), what
    for att in CLEAN:
        yield f"clean {att}", att, read(f"{STATE}/{att}/leaf.diff"), ""


def main():
    os.makedirs(OUT, exist_ok=True)
    report = os.path.join(OUT, "lens-swap.json")
    rows = []
    for vid, lens in VARIANTS:          # one model at a time: no reload between calls
        for name, att, diff, what in cases():
            msgs = review.prompt(lens, read(f"{STATE}/{att}/packet.txt"), diff, read(f"{STATE}/{att}/gate.log"))
            t0 = time.time()
            try:
                res = owui.serial_call(lens["model"], msgs, lens["options"], 600, think=lens.get("think"),
                                       client="review")
            except Exception as e:  # noqa: BLE001
                res = {"error": f"{type(e).__name__}: {e}", "content": ""}
            row = {"variant": vid, "case": name, "what": what, "wall_s": round(time.time() - t0),
                   "error": res.get("error") or ""}
            content = res.get("content") or ""
            with open(os.path.join(OUT, f"{vid}-{name.replace('/', '-').replace(' ', '-')}.md"), "w",
                      encoding="utf-8") as fh:
                fh.write(content)
            try:
                v = review.parse(content)
            except review.BadVerdict as e:
                row["parse"] = f"bad: {str(e)[:80]}"
            else:
                row["verdict"] = v["verdict"]
                row["findings"] = [[f["severity"], f.get("where"), f["what"][:160]] for f in v["findings"]]
            rows.append(row)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            save_rows(report, rows)  # краш середины прогона оставляет отчёт со сделанными строками, не прошлогодний файл
    write_report(report, rows)


if __name__ == "__main__":
    main()
