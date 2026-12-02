#!/usr/bin/env python3
"""Leaf dispatcher: send the leaves of a tree to the local models of ai.hrhrm-v2.com, check the diffs, hand them to Claude.

Spec: docs/specs/local-leaves.md. Card: OPS-99. Code, not a model, wakes and polls (Dev4dev principle 7).

    python3 -I infra/local-leaves/dispatch.py whoami
    python3 -I infra/local-leaves/dispatch.py run <tree.json> [--max-leaves N] [--notify ROLE] [--product SLUG]
    python3 -I infra/local-leaves/dispatch.py reconcile <tree.json>
    python3 -I infra/local-leaves/dispatch.py take <tree.json> <leaf> <worktree>
    python3 -I infra/local-leaves/dispatch.py accept <tree.json> <leaf> [--edited]
    python3 -I infra/local-leaves/dispatch.py reject|claude-done <tree.json> <leaf>
    python3 -I infra/local-leaves/dispatch.py report <tree.json>

Runtime state (never committed): ~/.local/state/taibe/local-leaves/<tree key>/ — state.json and one folder per
attempt (packet.txt, answer.md, leaf.diff, gate.log, export/). One leaf at a time: the service has one GPU.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import egress  # noqa: E402
import envelope  # noqa: E402
import owui  # noqa: E402
import packet  # noqa: E402
import report  # noqa: E402
import sandbox  # noqa: E402
import state  # noqa: E402
import tree as treemod  # noqa: E402

STATE_ROOT = os.path.expanduser(os.environ.get("LOCAL_LEAVES_STATE", "~/.local/state/taibe/local-leaves"))
TOKEN_LIMIT = 26000          # spec §Критерии листа 1: min(40k, C/4), C = 105k measured 02.12
CHARS_PER_TOKEN = 3          # measured on AC-0 packets (code + English): ~2.98 chars per token
POLL_S = 20
DEFAULTS = {"max_answer_tokens": 12000, "timeout_min": 15}
REASONING = re.compile(r"<think>.*?</think>", re.S)   # the service usually moves reasoning out of the content


def git(repo, *args) -> str:
    r = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"git {' '.join(args)}: {r.stderr.strip()[:300]}")
    return r.stdout


class Run:
    """State of one tree: the records of the leaves, automations, folder and the attempt log."""

    def __init__(self, tree_path: str):
        self.tree = treemod.load(tree_path)
        self.repo = git(os.path.dirname(os.path.abspath(tree_path)), "rev-parse", "--show-toplevel").strip()
        self.leaves = [treemod.leaf(self.tree, i) for i in treemod.order(self.tree)]
        self.by_id = {lf["id"]: lf for lf in self.leaves}
        self.dir = os.path.join(STATE_ROOT, self.tree["key"])
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        self.path = os.path.join(self.dir, "state.json")
        self.st = {"recs": {}, "automations": {}, "inflight": {}, "retry": {}, "log": [], "folder": None}
        if os.path.exists(self.path):
            with open(self.path, encoding="utf-8") as fh:
                self.st.update(json.load(fh))

    def save(self) -> None:
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self.st, fh, ensure_ascii=False, indent=1)
        os.replace(tmp, self.path)

    def rec(self, lid: str) -> dict:
        return self.st["recs"].get(lid) or state.new()

    def set(self, lid: str, rec: dict) -> None:
        self.st["recs"][lid] = rec
        if rec["state"] == "back_to_claude":
            self.st["recs"] = state.pause_dependents(self.leaves, self.st["recs"], lid)
        self.save()

    def base(self) -> str:
        return git(self.repo, "rev-parse", f"refs/heads/{self.tree['branch']}").strip()

    def stops(self) -> list:
        if not hasattr(self, "_stops"):
            self._stops = owui.model_stops(self.tree["model"])
        return self._stops

    def folder(self) -> str:
        if not self.st["folder"]:
            self.st["folder"] = owui.create_folder(f"{self.tree['key']} листья", {"source": "taibe-local-leaves",
                                                                                   "card": self.tree["key"]})
            self.save()
        return self.st["folder"]


def resolve(run: Run, leaf: dict, base: str) -> dict:
    """The leaf for packet.build: context items get their text (file at base, or the common skeleton)."""
    common = run.tree.get("common", {})
    ctx = []
    for item in leaf["context"]:
        if "path" in item:
            text = git(run.repo, "show", f"{base}:{item['path']}")
        elif item.get("skeleton"):
            text = common["skeleton"]
        else:
            text = item["text"]
        ctx.append({"title": item["title"], "lang": item.get("lang", ""), "text": text})
    return {**DEFAULTS, **leaf, "context": ctx}


def attempt_dir(run: Run, lid: str, n: int) -> str:
    d = os.path.join(run.dir, lid, f"a{n}")
    os.makedirs(d, mode=0o700, exist_ok=True)
    return d


def send(run: Run, lid: str) -> bool:
    """Build, filter and send one attempt. Return False if the leaf is paused instead (egress or budget)."""
    leaf, rec = run.by_id[lid], run.rec(lid)
    n, base = rec["attempts"] + 1, run.base()
    retry = run.st["retry"].get(lid) if n > 1 else None
    if n > 1 and not retry:
        retry = {"reason": rec.get("last_error") or "unknown", "diff": "", "log": ""}
    text = packet.build(resolve(run, leaf, base), base, n, retry)
    d = attempt_dir(run, lid, n)
    with open(os.path.join(d, "packet.txt"), "w", encoding="utf-8") as fh:
        fh.write(text)
    found = egress.scan(text)
    tokens = len(text) // CHARS_PER_TOKEN
    stops = [s for s in run.stops() if s in text]
    if found or stops or tokens > TOKEN_LIMIT:
        why = (f"egress: {', '.join(found[:5])}" if found else
               f"stop sequence of the model in the packet: {stops}" if stops else
               f"budget: ~{tokens} tokens > {TOKEN_LIMIT}")
        run.st["log"].append({"leaf": lid, "attempt": n, "step": "not_sent", "why": why})
        run.set(lid, state.step(rec, "pause"))
        print(f"{lid}: not sent ({why}); the leaf is paused for Claude", flush=True)
        return False
    name = f"{run.tree['key']} {lid} {leaf['files'][0].rsplit('/', 1)[-1]}"
    aid = owui.upsert_automation(run.st["automations"].get(lid), name, run.folder(), run.tree["model"], text,
                                 {"card": leaf["card"], "leaf": lid, "base_sha": base, "attempt": n})
    run.st["automations"][lid] = aid
    n0 = len(owui.runs(aid))
    run.set(lid, state.step(rec, "send"))
    owui.run(aid)
    run.st["inflight"][lid] = {"n0": n0, "sent_at": time.time(), "base": base, "attempt": n, "tokens": tokens}
    run.set(lid, state.step(run.rec(lid), "start"))
    print(f"{lid}: attempt {n} sent (~{tokens} tokens, base {base[:9]})", flush=True)
    return True


def finish(run: Run, lid: str, wait: bool, notify=None, product=None) -> str:
    """Take the answer of the sent attempt: poll (wait=True) or look once. Return the new state of the leaf."""
    leaf, fl = run.by_id[lid], run.st["inflight"][lid]
    aid = run.st["automations"][lid]
    deadline = fl["sent_at"] + 60 * int(leaf.get("timeout_min", DEFAULTS["timeout_min"])) + 60
    rec_run = None
    while True:
        rs = owui.runs(aid)
        if len(rs) > fl["n0"]:
            rec_run = rs[-1]
            break
        if not wait or time.time() > deadline:
            break
        time.sleep(POLL_S)
    if rec_run is None and time.time() <= deadline:
        return run.rec(lid)["state"]                   # still running (reconcile without wait)
    entry = {"leaf": lid, "attempt": fl["attempt"], "wall_s": round(time.time() - fl["sent_at"]),
             "tokens_est": fl["tokens"]}
    rec = run.rec(lid)
    if rec_run is None or rec_run.get("status") != "success":
        why = f"run error: {(rec_run or {}).get('error') or 'no answer in time'}"
        rec = state.step(rec, "run_error")
        run.st["retry"][lid] = {"reason": why, "diff": "", "log": ""}
        entry.update(step="run_error", why=why)
    else:
        rec, entry = judge(run, lid, rec, rec_run["chat_id"], fl, entry)
    run.st["inflight"].pop(lid, None)
    run.st["log"].append(entry)
    run.set(lid, rec)
    print(f"{lid}: {json.dumps(entry, ensure_ascii=False)}", flush=True)
    if rec["state"] in ("gate_ok", "back_to_claude") and notify:
        emit(run, notify, product, f"Leaf {run.tree['key']} {lid} ({leaf['card']}): {rec['state']}. "
                                   f"Review: dispatch.py take {run.tree['key']} {lid}; state {run.dir}.")
    return rec["state"]


def judge(run: Run, lid: str, rec: dict, chat_id: str, fl: dict, entry: dict):
    """Parse and check one answer. Return (new record, log entry)."""
    leaf = run.by_id[lid]
    d = attempt_dir(run, lid, fl["attempt"])
    content, usage = owui.chat_answer(chat_id)
    with open(os.path.join(d, "answer.md"), "w", encoding="utf-8") as fh:
        fh.write(content)
    entry.update(chat=chat_id, prompt_tok=usage.get("prompt_eval_count"), eval_tok=usage.get("eval_count"),
                 model_s=round((usage.get("total_duration") or 0) / 1e9))
    rec = state.step(rec, "answer")
    try:
        diff = envelope.extract_diff(REASONING.sub("", content))
        extra = envelope.outside(envelope.diff_paths(diff), leaf["files"])
    except envelope.BadDiff as e:
        run.st["retry"][lid] = {"reason": str(e), "diff": "", "log": ""}
        return state.step(rec, "bad_diff"), {**entry, "step": "bad_diff", "why": str(e)}
    if extra:
        return state.step(rec, "extra_file"), {**entry, "step": "extra_file", "extra": extra}
    res = sandbox.check(run.repo, fl["base"], diff, leaf["files"], leaf["gate"], d)
    entry.update(step=res["step"], apply=res.get("apply"), extra=res.get("extra"), gate_rc=res.get("gate_rc"))
    if res["step"] == "bad_diff":
        run.st["retry"][lid] = {"reason": res["reason"], "diff": diff, "log": ""}
    elif res["step"] == "gate_fail":
        run.st["retry"][lid] = {"reason": "the gate failed", "diff": diff, "log": res["log"]}
    else:
        run.st["retry"].pop(lid, None)
    if res["step"] == "gate_ok":
        run.st.setdefault("accepted_from", {})[lid] = {"export": os.path.join(d, "export"), "base": fl["base"]}
    return state.step(rec, res["step"]), entry


def emit(run: Run, role: str, product, text: str) -> None:
    args = ["python3", "-I", os.path.join(run.repo, "eval", "nerve", "nerve.py"), "emit", role, text,
            "--kind", "leaf.returned"] + (["--product", product] if product else [])
    r = subprocess.run(args, capture_output=True, text=True)
    if r.returncode != 0:
        print(f"nerve emit failed: {r.stderr.strip()[:200]}", file=sys.stderr)


def cmd_run(a) -> int:
    if not sandbox.docker_ok():
        print("docker does not answer: the gate cannot run, nothing is sent", file=sys.stderr)
        return 2
    run, sent = Run(a.tree), 0
    for lid, fl in list(run.st["inflight"].items()):       # a crash left a leaf in flight: finish it first
        print(f"{lid}: in flight since {time.ctime(fl['sent_at'])}, waiting for its answer", flush=True)
        finish(run, lid, True, a.notify, a.product)
    while a.max_leaves is None or sent < a.max_leaves:
        lid = state.next_ready(run.leaves, run.st["recs"])
        if lid is None:
            break
        if send(run, lid):
            finish(run, lid, True, a.notify, a.product)
            if run.rec(lid)["state"] != "ready":
                sent += 1
    print(report.render(run.leaves, run.st["recs"]), end="")
    return 0


def cmd_reconcile(a) -> int:
    run = Run(a.tree)
    for lid in list(run.st["inflight"]):
        print(f"{lid}: {finish(run, lid, False)}")
    return 0


def cmd_take(a) -> int:
    run = Run(a.tree)
    src = run.st.get("accepted_from", {}).get(a.leaf)
    if run.rec(a.leaf)["state"] != "gate_ok" or not src:
        print(f"{a.leaf}: state {run.rec(a.leaf)['state']}, nothing to take", file=sys.stderr)
        return 2
    head = git(a.worktree, "rev-parse", "HEAD").strip()
    if head != src["base"]:
        print(f"note: the worktree head {head[:9]} is not the leaf base {src['base'][:9]}", file=sys.stderr)
    for p in sandbox.take(src["export"], run.by_id[a.leaf]["files"], a.worktree):
        print(p)
    return 0


def cmd_mark(a) -> int:
    run = Run(a.tree)
    rec = run.rec(a.leaf)
    if a.cmd == "accept":
        rec = state.step(rec, "accept", edited=a.edited)
    elif a.cmd == "reject":
        rec = state.step(rec, "reject")
    else:                                                  # claude-done: Claude did a back_to_claude leaf himself
        if rec["state"] not in ("back_to_claude", "paused"):
            print(f"{a.leaf}: state {rec['state']}, claude-done is only for back_to_claude or paused", file=sys.stderr)
            return 2
        rec = {**rec, "state": "accepted", "edited": True, "history": rec["history"] + [[rec["state"], "claude_done"]]}
    run.set(a.leaf, rec)
    if rec["state"] == "accepted":
        run.st["recs"] = state.resume_dependents(run.leaves, run.st["recs"], a.leaf)
        run.save()
    print(f"{a.leaf}: {report.outcome(rec)}")
    return 0


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("whoami")
    r = sub.add_parser("run")
    r.add_argument("tree")
    r.add_argument("--max-leaves", type=int)
    r.add_argument("--notify")
    r.add_argument("--product", default=os.environ.get("TAIBE_PRODUCT"))
    sub.add_parser("reconcile").add_argument("tree")
    sub.add_parser("report").add_argument("tree")
    t = sub.add_parser("take")
    for x in ("tree", "leaf", "worktree"):
        t.add_argument(x)
    for name in ("accept", "reject", "claude-done"):
        m = sub.add_parser(name)
        m.add_argument("tree")
        m.add_argument("leaf")
        if name == "accept":
            m.add_argument("--edited", action="store_true")
    a = p.parse_args(argv)
    if a.cmd == "whoami":
        print(json.dumps(owui.whoami(), ensure_ascii=False, indent=1))
        return 0
    if a.cmd == "report":
        run = Run(a.tree)
        print(report.render(run.leaves, run.st["recs"]), end="")
        return 0
    return {"run": cmd_run, "reconcile": cmd_reconcile, "take": cmd_take}.get(a.cmd, cmd_mark)(a)


if __name__ == "__main__":
    sys.exit(main())
