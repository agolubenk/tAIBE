"""A/B: does a leaf pass without the EXACT section of the packet (owner order 03.12 19:23)?

Usage: LOCAL_LEAVES_REPO=<repo> python3 -I ab_exact.py <snapshot local-leaves dir> <out dir> [rounds]
For each of the 5 v0.6 leaves and each round: variant A = the packet as sent (control), variant B = the same packet
without the EXACT section. Same author model and options as dispatch.attempt; the gate runs in the docker sandbox
(sandbox.check_files), because the model code is not trusted on the host. One attempt each, no retry.
"""
import json
import os
import re
import sys
import time

D, OUT = sys.argv[1], sys.argv[2]
ROUNDS = int(sys.argv[3]) if len(sys.argv) > 3 else 1
sys.path.insert(0, D)
import dispatch  # noqa: E402
import envelope  # noqa: E402
import owui  # noqa: E402
import sandbox  # noqa: E402
import treestate  # noqa: E402

STATE = os.path.expanduser("~/.local/state/taibe/local-leaves")
MODEL = "hf.co/peculiar-ragdoll/Tiel-Coder-35B-A3B-GGUF:UD-IQ3_S"  # trees/*.json "model"
LEAVES = [  # attempt dir with the first packet, files, gate
    ("SE-115/L1/a1", ["eval/nerve/relay_beat.py"], "python3 -I eval/nerve/test_relay_beat.py"),
    ("TB-169/L1/a1", ["infra/checks/r074_rules.py"], "python3 -I infra/checks/test_r074_rules.py"),
    ("TB-169/L2/a1", ["infra/checks/r074.py"], "python3 -I infra/checks/test_r074.py"),
    ("TB-170/L1/a1", ["eval/tools/findings_core.py"], "python3 -I eval/tools/test_findings_core.py"),
    ("TB-172/L1/a1", ["eval/nerve/review_button.py"], "python3 -I eval/nerve/test_review_button.py"),
]


def strip_exact(text):
    """The packet without the EXACT section: from the line 'EXACT:' to the next section line."""
    out = re.sub(r"\nEXACT:.*?(?=\n(?:ACCEPTANCE|RETURN|BUDGET|EGRESS):)", "\n", text, flags=re.S)
    if out == text:
        raise SystemExit("no EXACT section")
    return out


def one(text, base, files, gate, workdir):
    os.makedirs(workdir, exist_ok=True)
    tokens = dispatch.est_tokens(text)
    limit = 12000
    ctx = min(65536, max(16384, -(-(tokens + limit + 2048) // 4096) * 4096))
    t0 = time.time()
    res = owui.serial_call(MODEL, [{"role": "system", "content": dispatch.AUTHOR_SYSTEM},
                                   {"role": "user", "content": text}],
                           {"num_ctx": ctx, "num_predict": limit, "temperature": 0.2}, 900, think=False,
                           client="dispatcher")
    row = {"author_s": round(time.time() - t0), "out_tok": (res.get("stats") or {}).get("eval_count"),
           "stop": (res.get("stats") or {}).get("done_reason"), "error": res.get("error") or ""}
    with open(os.path.join(workdir, "author.md"), "w", encoding="utf-8") as fh:
        fh.write(res.get("content") or "")
    if row["error"]:
        return {**row, "step": "run_error"}
    try:
        got = envelope.extract_files(res["content"])
    except envelope.BadAnswer as e:
        return {**row, "step": "bad_diff", "why": str(e)[:120]}
    why = envelope.precheck(got, files, [])
    if why:
        return {**row, "step": "precheck", "why": why[:120]}
    g = sandbox.check_files(treestate.REPO, base, got, files, gate, workdir)
    return {**row, "step": g["step"], "gate_rc": g.get("gate_rc"),
            "added": sum(1 for ln in (g.get("diff") or "").splitlines() if ln.startswith("+") and not ln.startswith("+++"))}


def main():
    rows = []
    for r in range(ROUNDS):
        for att, files, gate in LEAVES:
            packet = open(os.path.join(STATE, att, "packet.txt"), encoding="utf-8").read()
            base = re.search(r"base_sha=([0-9a-f]{40})", packet).group(1)
            for variant, text in (("A-exact", packet), ("B-no-exact", strip_exact(packet))):
                wd = os.path.join(OUT, f"{att.replace('/', '-')}-{variant}-r{r}")
                row = {"leaf": att, "variant": variant, "round": r, **one(text, base, files, gate, wd)}
                rows.append(row)
                print(json.dumps(row, ensure_ascii=False), flush=True)
    with open(os.path.join(OUT, "ab-exact.json"), "w", encoding="utf-8") as fh:
        json.dump(rows, fh, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
