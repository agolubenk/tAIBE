#!/usr/bin/env python3
"""Leaf dispatcher: the group of local models of ai.hrhrm-v2.com writes the code of leaves, Claude accepts it.

Spec: docs/specs/local-leaves.md. Card: OPS-99. Code, not a model, wakes and polls (Dev4dev principle 7).

    python3 -I infra/local-leaves/dispatch.py whoami
    python3 -I infra/local-leaves/dispatch.py add <branch>:<tree path>     # register a tree for serve
    python3 -I infra/local-leaves/dispatch.py serve                        # non-stop: all registered trees
    python3 -I infra/local-leaves/dispatch.py run <branch>:<tree path> [--max-leaves N]   # only when serve is off
    python3 -I infra/local-leaves/dispatch.py accept <branch>:<tree path> <leaf> [--edited]
    python3 -I infra/local-leaves/dispatch.py reject|claude-done <branch>:<tree path> <leaf>
    python3 -I infra/local-leaves/dispatch.py status | report <branch>:<tree path>

One leaf: the author model writes whole files -> the gate runs in docker without network -> 2 lenses review the diff
(correctness, tests; one model, not the author model) -> confirmed findings go back to the author (max 3 attempts)
-> Claude accepts.
One model at a time on the GPU of the service (`owui.serial_call`). A tree is read from its branch (`git show`); a
leaf is accepted with a commit on the branch, so a tree needs no worktree. State: `treestate.py`.

Failures (spec §Отказы): a failure of the infrastructure (INFRA: the service, docker, git) spends no attempt and keeps
the finished stages of the attempt; another error before the send pauses the leaf and tells Claude; an error after the
send is a run_error of the attempt. An error on one tree does not stop the other trees.
"""
import argparse
import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import egress  # noqa: E402
import envelope  # noqa: E402
import limits  # noqa: E402
import owui  # noqa: E402
import packet  # noqa: E402
import report  # noqa: E402
import review  # noqa: E402
import sandbox  # noqa: E402
import state  # noqa: E402
import treestate  # noqa: E402
from treestate import Run, ensure_dir, git  # noqa: E402,F401

TOKEN_LIMIT = 26000          # spec §Критерии листа 1: min(40k, C/4), C = 105k measured 02.12
IDLE_WAIT_S = 15 * 60        # a model of another client: wait for its keep-alive, do not unload it
IDLE_SLEEP_S = 60            # serve: no ready leaf in any tree
DEFAULTS = {"max_answer_tokens": 12000, "timeout_min": 15}
AUTHOR_SYSTEM = ("You are a code worker. You get one task packet. Do only the task in the packet. Use only the files and "
                 "facts in the packet. Give the answer in the RETURN format of the packet. Do not call tools.")
INFRA = (owui.Busy, owui.ServiceError, sandbox.SandboxError)
CAFFEINATE = ["caffeinate", "-i", "-w"]


class Busy(owui.Busy):
    """The GPU of the service is used by another client: try the leaf later, no attempt is spent."""


class GateFailed(RuntimeError):
    """The leaf passed the gate on its attempt base but fails it on the head it would be committed to."""


class Awake:
    """`caffeinate -i` while one attempt runs (OPS-105 N2): the Mac may sleep between leaves."""

    def __init__(self):
        self.proc = None

    def __enter__(self):
        exe = shutil.which(CAFFEINATE[0]) if CAFFEINATE else None
        if exe:
            try:
                self.proc = subprocess.Popen([exe, *CAFFEINATE[1:], str(os.getpid())],
                                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except OSError:
                self.proc = None
        return self

    def __exit__(self, *exc):
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()


def resolve(run: Run, leaf: dict, base: str) -> dict:
    """The leaf for packet.build: context items get their text (file at base, or the common skeleton). Each test file
    of the leaf (spec v0.6) that is not a context item is added at the end; a test file missing at base pauses it."""
    common = run.tree.get("common", {})
    ctx = []
    for item in leaf["context"]:
        if "path" in item:
            text = git("show", f"{base}:{item['path']}")
        elif item.get("skeleton"):
            text = common["skeleton"]
        else:
            text = item["text"]
        ctx.append({"title": item["title"], "lang": item.get("lang", ""), "text": text})
    for path in [t for t in leaf.get("tests", []) if t not in {i.get("path") for i in leaf["context"]}]:
        ctx.append({"title": f"The tests that the gate runs (fixed): {path}",
                    "lang": "python" if path.endswith(".py") else "", "text": git("show", f"{base}:{path}")})
    return {**DEFAULTS, **leaf, "context": ctx}


def files_tokens(leaf: dict, base: str) -> tuple:
    """(the estimated tokens of the leaf files at base, True if each leaf file is at base). A new file counts 0."""
    rows = [ln.split() for ln in git("ls-tree", "-l", base, "--", *leaf["files"]).splitlines()]
    return limits.chars_tokens(sum(int(r[3]) for r in rows if r[3].isdigit())), len(rows) == len(leaf["files"])


def answer_room(leaf: dict, base: str) -> str:
    """Why the files of the leaf do not fit in the answer limit (whole files come back), or ""."""
    return limits.room_error(files_tokens(leaf, base)[0],
                             int(leaf.get("max_answer_tokens", DEFAULTS["max_answer_tokens"])))


def call(run: Run, model: str, messages: list, options: dict, timeout_s: int, title: str, out_dir: str,
         name: str, think=True) -> dict:
    """One model call: wait for a free GPU, stream, unload, keep the files and a chat in the service.

    The author runs with think=False: with reasoning on, Tiel-Coder wrote all the code inside the reasoning and spent
    the whole answer limit there (pilot 02.12: 15 of 15 attempts, ~40 KB of reasoning, no answer). "cut" in the
    result: the input filled the window (prompt_eval_count >= num_ctx - num_predict), Ollama may have cut it.
    """
    res = owui.serial_call(model, messages, options, timeout_s, think=think, max_wait_s=IDLE_WAIT_S,
                           log=lambda m: print(m, flush=True), client="dispatcher")
    if res["error"] == "preempted":         # chats kept taking the GPU: try the leaf later, no attempt spent
        raise Busy(f"{model}: preempted by chats {res['preempted']} times")
    res["cut"] = (res["stats"].get("prompt_eval_count") or 0) >= options["num_ctx"] - options["num_predict"]
    with open(os.path.join(out_dir, f"{name}.md"), "w", encoding="utf-8") as fh:
        fh.write(res["content"])
    if res["thinking"]:
        with open(os.path.join(out_dir, f"{name}.thinking.md"), "w", encoding="utf-8") as fh:
            fh.write(res["thinking"])
    try:
        owui.save_chat(run.folder(), title, model, messages[-1]["content"], res["content"] or f"[{res['error']}]",
                       res["stats"])
    except owui.ServiceError as e:          # visibility only: the leaf goes on
        print(f"chat not saved: {e}", file=sys.stderr)
    return res


def confirm(verdicts: dict, export: str, module_dir: str, base: str = "") -> None:
    """Run the probe of each critical or major finding in the sandbox; set "confirmed" and "probe_out" in place.

    OPS-149: a probe must separate the code of the leaf from the code before the diff (`base`). A probe that prints
    DEFECT on the base tree too checks its own wrong fixture (a path that is never in scope, a query that is not the
    schema's), not the leaf; it is not a confirmation. The base export is made only when a probe confirms on the leaf.
    """
    n, clean = 0, None
    try:
        for lens_id, v in verdicts.items():
            for f in (v or {}).get("findings", []):
                if f["severity"] == "minor":
                    continue
                if not f.get("probe"):
                    f["confirmed"] = False
                    continue
                n += 1
                f["confirmed"], f["probe_out"] = sandbox.probe(export, f["probe"], module_dir, f"{lens_id}-{n}")
                if not f["confirmed"] or not base:
                    continue
                if clean is None:
                    clean = tempfile.mkdtemp(prefix="ll-clean-")
                    sandbox.export(treestate.REPO, base, clean)
                on_base, base_out = sandbox.probe(clean, f["probe"], module_dir, f"{lens_id}-{n}")
                if on_base:
                    f["confirmed"] = False
                    f["probe_out"] = (f["probe_out"] + "\n[not confirmed: DEFECT on the code before the diff too]")
                    f["base_out"] = base_out
    finally:
        if clean:
            shutil.rmtree(clean, ignore_errors=True)


def lens_verdict(run: Run, lid: str, lens: dict, msgs: list, out_dir: str):
    """Two tries of one lens. None = no data (no usable verdict, or the input was cut)."""
    opts = lens["options"]
    if limits.est_tokens(msgs[-1]["content"]) > opts["num_ctx"] - opts["num_predict"] - 2048:
        print(f"{lid} lens {lens['id']}: the input does not fit num_ctx {opts['num_ctx']}", file=sys.stderr)
        return None
    for _ in range(2):
        res = call(run, lens["model"], msgs, opts, 600, f"{run.tree['key']} {lid} lens {lens['id']}", out_dir,
                   f"lens-{lens['id']}", think=lens["think"])
        if res["error"] or res["cut"]:
            print(f"{lid} lens {lens['id']}: {res['error'] or 'the input was cut'}", file=sys.stderr)
            continue
        try:
            return review.parse(res["content"])
        except review.BadVerdict:
            continue
    return None


def lenses(run: Run, lid: str, text: str, diff: str, gate_log: str, out_dir: str, key: str, base: str) -> dict:
    """Run the lenses (review.LENSES) one by one. A lens with a saved verdict for this packet is not called again.

    The lens prompt holds the gate log: the output of code that nobody has read yet. If egress.scan finds data in it,
    no lens is called (the leaf goes to Claude as no_quorum with the reason).
    """
    verdicts, why = {}, ""
    for lens in review.LENSES:
        msgs = review.prompt(lens, text, diff, gate_log)
        found = egress.scan(msgs[-1]["content"])
        if found:
            why = f"egress in the lens prompt: {', '.join(found[:5])}"
            verdicts = {lens["id"]: None for lens in review.LENSES}
            break
        saved = treestate.stage_get(out_dir, f"lens-{lens['id']}", key)
        if saved is not None:
            verdicts[lens["id"]] = saved["verdict"]
            continue
        if any(s in m["content"] for s in run.stops(lens["model"]) for m in msgs):
            verdicts[lens["id"]] = None
        else:
            verdicts[lens["id"]] = lens_verdict(run, lid, lens, msgs, out_dir)
        treestate.stage_put(out_dir, f"lens-{lens['id']}", key, {"verdict": verdicts[lens["id"]]})
    confirm(verdicts, os.path.join(out_dir, "export"), os.path.dirname(run.by_id[lid]["files"][0]), base)
    decision = review.decide(verdicts)
    if why:
        decision["why"] = why
    with open(os.path.join(out_dir, "review.json"), "w", encoding="utf-8") as fh:
        json.dump({"verdicts": verdicts, "decision": decision}, fh, ensure_ascii=False, indent=1)
    return decision


def notify(run: Run, lid: str, rec: dict, what: str, d: str) -> None:
    """Tell the notify role of the tree that a leaf needs Claude (gate_ok, back_to_claude, paused)."""
    if not run.tree.get("notify"):
        return
    ref = f"{run.branch}:{run.tree_path} {lid}"
    todo = (f"Accept: dispatch.py accept {ref} (or reject)." if rec["state"] == "gate_ok" else
            f"Do it yourself, then: dispatch.py claude-done {ref}.")
    emit(run, f"Leaf {run.tree['key']} {lid} ({run.by_id[lid]['card']}): {rec['state']} ({what}). "
              f"Files: {d}. {todo}")


def hold(run: Run, lid: str, rec: dict, entry: dict, d: str) -> str:
    """Pause a leaf before the send (egress, stop sequence, budget, a packet that cannot be built) and tell Claude."""
    run.st["log"].append(entry)
    new = state.step(rec, "pause")
    run.set(lid, new)
    print(json.dumps(entry, ensure_ascii=False), flush=True)
    notify(run, lid, new, f"not sent: {entry['why']}", d)
    return "paused"


def process(run: Run, lid: str) -> str:
    """One attempt of one leaf, from the packet to the decision. Return the new state of the leaf."""
    leaf, rec = run.by_id[lid], run.rec(lid)
    n, base = rec["attempts"] + 1, run.head()
    retry = run.st["retry"].get(lid) if n > 1 else None
    if n > 1 and not retry:
        retry = {"reason": rec.get("last_error") or "unknown", "diff": "", "log": ""}
    d = run.attempt_dir(lid, n)
    entry = {"leaf": lid, "attempt": n, "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    try:
        text = packet.build(resolve(run, leaf, base), base, n, retry)
        room = answer_room(leaf, base)
    except INFRA:
        raise
    except Exception as e:                  # the same error comes each round: do not loop on it
        return hold(run, lid, rec, {**entry, "step": "not_sent", "why": f"packet: {e}"[:300]}, d)
    with open(os.path.join(d, "packet.txt"), "w", encoding="utf-8") as fh:
        fh.write(text)
    tokens = limits.est_tokens(text)
    found, stops = egress.scan(text), [s for s in run.stops(run.tree["model"]) if s in text]
    entry["tokens_est"] = tokens
    if found or stops or tokens > TOKEN_LIMIT or room:
        why = (f"egress: {', '.join(found[:5])}" if found else f"stop sequence of the model: {stops}" if stops else
               f"budget: ~{tokens} tokens > {TOKEN_LIMIT}" if tokens > TOKEN_LIMIT else room)
        return hold(run, lid, rec, {**entry, "step": "not_sent", "why": why}, d)
    run.st["inflight"][lid] = {"attempt": n, "at": time.time(), "rec": rec}
    run.set(lid, state.step(state.step(rec, "send"), "start"))
    try:
        with Awake():
            new, entry = attempt(run, lid, leaf, text, tokens, base, d, n, entry)
    except INFRA:                           # the service, docker or git: no attempt spent, the stages stay
        run.st["inflight"].pop(lid, None)
        run.set(lid, rec)
        raise
    except Exception as e:                  # a defect of the dispatcher or a strange answer: the attempt counts
        new = state.step(run.rec(lid), "run_error")
        run.st["retry"][lid] = {"reason": f"the dispatcher failed: {type(e).__name__}", "diff": "", "log": ""}
        entry = {**entry, "step": "run_error", "why": f"{type(e).__name__}: {e}"[:300]}
    run.st["inflight"].pop(lid, None)
    run.st["restarts"].pop(lid, None)
    run.st["log"].append(entry)
    run.set(lid, new)
    if new["state"] != "gate_ok":           # ~100 MB per attempt (resources B2): keep only what Claude accepts
        shutil.rmtree(os.path.join(d, "export"), ignore_errors=True)
    print(json.dumps(entry, ensure_ascii=False), flush=True)
    if new["state"] in ("gate_ok", "back_to_claude"):
        notify(run, lid, new, entry.get("review") or entry["step"], d)
    return new["state"]


def author_limit(run: Run, lid: str, leaf: dict, base: str) -> int:
    """`num_predict` of the author (OPS-114 improvement 4): `limits.leaf_limit` over the log of the leaf. A leaf file
    that is not at base gives no size: the leaf gets the ceiling at once, as after a cut answer."""
    cut = any(e.get("leaf") == lid and e.get("done_reason") == "length" for e in run.st["log"])
    tokens, all_at_base = files_tokens(leaf, base)
    ceiling = int(leaf.get("max_answer_tokens", DEFAULTS["max_answer_tokens"]))
    return limits.leaf_limit(tokens, ceiling, cut or not all_at_base)


def attempt(run: Run, lid: str, leaf: dict, text: str, tokens: int, base: str, d: str, n: int, entry: dict):
    """The author call (or its saved answer for this packet) and the judgement. Return (new record, log entry)."""
    key = hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
    got = treestate.stage_get(d, "author", key)
    if got is None:
        limit = author_limit(run, lid, leaf, base)
        ctx = min(65536, max(16384, -(-(tokens + limit + 2048) // 4096) * 4096))
        res = call(run, run.tree["model"], [{"role": "system", "content": AUTHOR_SYSTEM},
                                            {"role": "user", "content": text}],
                   {"num_ctx": ctx, "num_predict": limit, "temperature": 0.2},
                   60 * int(leaf.get("timeout_min", DEFAULTS["timeout_min"])), f"{run.tree['key']} {lid} a{n} author",
                   d, "author", think=False)
        error = res["error"] or ("the input was cut: prompt_eval_count %s >= num_ctx %s - num_predict %s" % (
            res["stats"].get("prompt_eval_count"), ctx, limit) if res["cut"] else None)
        got = {"content": res["content"], "error": error, "wall_s": res["wall_s"],
               "stats": {k: res["stats"].get(k) for k in ("prompt_eval_count", "eval_count", "done_reason",
                                                           "load_duration", "prompt_eval_duration")}}
        if not error:
            treestate.stage_put(d, "author", key, got)
    entry.update(wall_s=got["wall_s"], **got["stats"])
    rec = run.rec(lid)
    if got["error"]:
        run.st["retry"][lid] = {"reason": f"the call failed: {got['error']}", "diff": "", "log": ""}
        return state.step(rec, "run_error"), {**entry, "step": "run_error", "why": got["error"]}
    return judge(run, lid, state.step(rec, "answer"), got["content"], base, d, text, entry, key)


def judge(run: Run, lid: str, rec: dict, content: str, base: str, d: str, text: str, entry: dict, key: str):
    """Files -> allowed list -> precheck (tests, presence, compile) -> docker gate -> lenses. Return (record, entry)."""
    leaf = run.by_id[lid]
    tests = leaf.get("tests", [])
    try:
        files = envelope.extract_files(content)
        # OPS-112 N4: a test file echoed unchanged (as at base) is not a change of the tests — dropped, not rejected
        files = envelope.drop_unchanged_tests(files, tests, {p: git("show", f"{base}:{p}") for p in tests})
        extra = envelope.outside(list(files), leaf["files"] + tests)   # a test file: precheck
    except envelope.BadAnswer as e:
        run.st["retry"][lid] = {"reason": str(e), "diff": "", "log": ""}
        return state.step(rec, "bad_diff"), {**entry, "step": "bad_diff", "why": str(e)}
    if extra:
        return state.step(rec, "extra_file"), {**entry, "step": "extra_file", "extra": extra}
    why = envelope.precheck(files, leaf["files"], tests)
    if why:                                 # spec v0.6 item 3: seconds, not a docker gate
        run.st["retry"][lid] = {"reason": why, "diff": "", "log": ""}
        return state.step(rec, "bad_diff"), {**entry, "step": "precheck", "why": why}
    res = treestate.stage_get(d, "gate", key)
    if res is None or not os.path.isdir(os.path.join(d, "export")):
        res = sandbox.check_files(treestate.REPO, base, files, leaf["files"], leaf["gate"], d)
        treestate.stage_put(d, "gate", key, res)
    entry.update(step=res["step"], gate_rc=res.get("gate_rc"))
    if res["step"] == "extra_file":
        return state.step(rec, "extra_file"), {**entry, "extra": res.get("extra")}
    diff = res["diff"]
    if res["step"] == "gate_fail":
        run.st["retry"][lid] = {"reason": "the gate failed", "diff": diff, "log": res["log"]}
        return state.step(rec, "gate_fail"), entry
    dec = lenses(run, lid, text, diff, res["log"], d, key, base)
    entry.update(review=dec["step"], blocking=len(dec["blocking"]), notes=len(dec["notes"]))
    if dec.get("why"):
        entry["why"] = dec["why"]
    if dec["step"] == "changes":
        run.st["retry"][lid] = {"reason": "the review found defects", "diff": diff,
                                "log": review.findings_text(dec["blocking"])}
        return state.step(rec, "gate_fail"), {**entry, "step": "review_changes"}
    run.st["retry"].pop(lid, None)
    run.st["gate_ok"][lid] = {"dir": d, "base": base, "review": dec["step"]}
    return state.step(rec, "gate_ok"), entry


def emit(run: Run, text: str) -> None:
    args = ["python3", "-I", os.path.join(treestate.REPO, "eval", "nerve", "nerve.py"), "emit", run.tree["notify"],
            text, "--kind", "leaf.returned"] + (["--product", run.tree["product"]] if run.tree.get("product") else [])
    r = subprocess.run(args, capture_output=True, text=True)
    if r.returncode != 0:
        print(f"nerve emit failed: {r.stderr.strip()[:200]}", file=sys.stderr)


def cmd_mark(a) -> int:
    """accept, reject, claude-done: the whole read-check-write under the tree lock (serve may run meanwhile)."""
    run = Run(a.tree)
    with run.locked():
        run.reload()
        rec = run.rec(a.leaf)
        if a.cmd == "accept":
            if rec["state"] != "gate_ok":
                print(f"{a.leaf}: state {rec['state']}, accept needs gate_ok", file=sys.stderr)
                return 2
            if f"branch refs/heads/{run.branch}" in git("worktree", "list", "--porcelain"):
                print(f"{run.branch} is checked out in a worktree: a commit there would lose the files of the leaf. "
                      f"Commit {run.st['gate_ok'][a.leaf]['dir']}/export yourself, then claude-done.", file=sys.stderr)
                return 2
            info = run.st["gate_ok"][a.leaf]

            def combined(new_tree):
                with tempfile.TemporaryDirectory() as tmp:
                    sandbox.export(treestate.REPO, new_tree, tmp)
                    rc, log = sandbox.gate(tmp, run.by_id[a.leaf]["gate"])
                with open(os.path.join(info["dir"], "regate.log"), "w", encoding="utf-8") as fh:
                    fh.write(log)
                if rc != 0:
                    raise GateFailed(f"gate on the new head failed (rc {rc}): {log.strip()[-300:]}")

            check = combined if a.edited or info.get("base") != run.head() else None
            try:
                print(f"committed {run.commit(a.leaf, a.edited, check)[:9]} on {run.branch}")
            except (GateFailed, sandbox.SandboxError) as e:
                print(f"{a.leaf}: {e}; gate_ok stays, head {run.head()[:9]} unchanged", file=sys.stderr)
                return 2
            rec = state.step(rec, "accept", edited=a.edited)
        elif a.cmd == "reject":
            rec = state.step(rec, "reject")
        else:                                   # Claude did the leaf himself (or committed a gate_ok leaf)
            if rec["state"] not in ("back_to_claude", "paused", "gate_ok"):
                print(f"{a.leaf}: state {rec['state']}, claude-done is only for back_to_claude, paused or gate_ok",
                      file=sys.stderr)
                return 2
            rec = {**rec, "state": "accepted", "edited": True, "history": rec["history"] + [[rec["state"],
                                                                                              "claude_done"]]}
        run.set(a.leaf, rec)
        if rec["state"] == "accepted":
            run.st["recs"] = state.resume_dependents(run.leaves, run.st["recs"], a.leaf)
            run.save()
        if a.cmd in ("accept", "reject") and a.leaf in run.st["gate_ok"]:
            shutil.rmtree(os.path.join(run.st["gate_ok"][a.leaf]["dir"], "export"), ignore_errors=True)
    print(f"{a.leaf}: {report.outcome(rec)}")
    return 0


def one_round(refs: list, max_leaves=None) -> int:
    """Send at most one attempt per tree, round-robin. Return the number of attempts sent.

    INFRA goes up (the next tree would meet the same service). Any other error stays with its tree.
    """
    sent = 0
    for ref in refs:
        try:
            run = Run(ref)
            run.recover()
            lid = state.next_ready(run.leaves, run.st["recs"])
            if lid and (max_leaves is None or sent < max_leaves):
                process(run, lid)
                sent += 1
        except INFRA:
            raise
        except Exception as e:  # a defect on one tree must not stop the others or crash-loop serve
            print(f"{ref}: {type(e).__name__}: {e}"[:400], file=sys.stderr)
    return sent


def sender_lock():
    """The lock of the one process that sends leaves (serve or a manual run), or None if another one holds it.

    Run.recover() treats every inflight record as a crash, so two senders would send the same leaf twice (PR #573, P5).
    """
    ensure_dir(treestate.STATE_ROOT)
    lock = open(os.path.join(treestate.STATE_ROOT, "serve.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        lock.close()
        return None
    return lock


def cmd_run(a) -> int:
    lock = sender_lock()
    if lock is None:
        print("serve is running and sends the leaves: use status or report", file=sys.stderr)
        return 3
    with lock:
        try:
            while one_round([a.tree], a.max_leaves):
                if a.max_leaves is not None:
                    break
        except owui.Busy as e:
            print(f"busy, try later: {e}")
            return 4
    run = Run(a.tree)
    print(report.render(run.leaves, run.st["recs"]), end="")
    return 0


def any_ready(refs: list) -> bool:
    """True if some tree has a leaf to send (or an inflight record to recover): only then serve needs docker."""
    for ref in refs:
        try:
            run = Run(ref)
            if run.st["inflight"] or state.next_ready(run.leaves, run.st["recs"]):
                return True
        except Exception as e:  # a broken tree is reported again by one_round
            print(f"{ref}: {type(e).__name__}: {e}"[:400], file=sys.stderr)
    return False


def cmd_serve(a) -> int:
    lock = sender_lock()
    if lock is None:
        print("serve or a manual run is already running", file=sys.stderr)
        return 3
    status = os.path.join(treestate.STATE_ROOT, "serve.status.json")
    while True:
        sent = 0
        refs = treestate.registry()
        if not any_ready(refs):
            note = "idle: no ready leaf"
        elif not sandbox.docker_ok():
            note = "docker does not answer"
        else:
            try:
                sandbox.ensure_image()
                sent = one_round(refs)
                note = f"sent {sent}"
            except INFRA as e:
                note = f"{type(e).__name__}: {e}"[:300]
        with open(status, "w", encoding="utf-8") as fh:
            json.dump({"at": time.strftime("%Y-%m-%dT%H:%M:%S"), "pid": os.getpid(), "note": note,
                       "slot": owui.slot_holder()}, fh, ensure_ascii=False)
        if a.once:
            return 0
        if not sent:
            time.sleep(IDLE_SLEEP_S)


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("whoami")
    sub.add_parser("status")
    sub.add_parser("serve").add_argument("--once", action="store_true")
    sub.add_parser("add").add_argument("tree")
    sub.add_parser("report").add_argument("tree")
    r = sub.add_parser("run")
    r.add_argument("tree")
    r.add_argument("--max-leaves", type=int)
    for name in ("accept", "reject", "claude-done"):
        m = sub.add_parser(name)
        m.add_argument("tree")
        m.add_argument("leaf")
        if name == "accept":
            m.add_argument("--edited", action="store_true")
    a = p.parse_args(argv)
    if a.cmd == "whoami":
        print(json.dumps(owui.whoami(), ensure_ascii=False, indent=1))
    elif a.cmd == "status":
        for ref in treestate.registry():
            run = Run(ref)
            print(f"{ref}\n{report.render(run.leaves, run.st['recs'])}")
        path = os.path.join(treestate.STATE_ROOT, "serve.status.json")
        print(open(path, encoding="utf-8").read() if os.path.exists(path) else "serve: no status yet")
    elif a.cmd == "add":
        run = Run(a.tree)                                    # the tree must load and pass validate()
        refs = treestate.registry()
        for ref in refs:
            if ref == a.tree:
                continue
            try:
                other = Run(ref)
            except Exception:  # a broken registry entry does not block this add
                continue
            if other.tree["key"] == run.tree["key"]:
                print(f"{a.tree}: key {run.tree['key']} is already registered by {ref}; one tree key, one state — "
                      f"use another key", file=sys.stderr)
                return 2
        if a.tree not in refs:
            refs.append(a.tree)
            ensure_dir(treestate.STATE_ROOT)
            with open(os.path.join(treestate.STATE_ROOT, "registry.json"), "w", encoding="utf-8") as fh:
                json.dump(refs, fh, indent=1)
        print(f"registered: {a.tree}")
    elif a.cmd == "report":
        run = Run(a.tree)
        print(report.render(run.leaves, run.st["recs"]), end="")
    elif a.cmd == "run":
        return cmd_run(a)
    elif a.cmd == "serve":
        return cmd_serve(a)
    else:
        return cmd_mark(a)
    return 0


if __name__ == "__main__":
    sys.exit(main())
