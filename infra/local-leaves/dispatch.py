#!/usr/bin/env python3
"""Leaf dispatcher: the group of local models of ai.hrhrm-v2.com writes the code of leaves, Claude accepts it.

Spec: docs/specs/local-leaves.md. Card: OPS-99. Code, not a model, wakes and polls (Dev4dev principle 7).

    python3 -I infra/local-leaves/dispatch.py whoami
    python3 -I infra/local-leaves/dispatch.py add <branch>:<tree path>     # register a tree for serve
    python3 -I infra/local-leaves/dispatch.py serve                        # non-stop: all registered trees
    python3 -I infra/local-leaves/dispatch.py run <branch>:<tree path> [--max-leaves N]
    python3 -I infra/local-leaves/dispatch.py accept <branch>:<tree path> <leaf> [--edited]
    python3 -I infra/local-leaves/dispatch.py reject|claude-done <branch>:<tree path> <leaf>
    python3 -I infra/local-leaves/dispatch.py status | report <branch>:<tree path>

One leaf: the author model writes a diff -> the gate runs in docker without network -> 3 lens models review it (a
different model for each lens) -> blocking findings go back to the author (max 3 attempts) -> Claude accepts. One
model at a time on the GPU of the service: each call waits until no model is loaded and unloads its model at the end
(keep_alive 0). A tree is read from its branch (`git show`); a leaf is accepted with a commit on the branch, so a
tree needs no worktree. State (never committed): ~/.local/state/taibe/local-leaves/.
"""
import argparse
import fcntl
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import egress  # noqa: E402
import envelope  # noqa: E402
import owui  # noqa: E402
import packet  # noqa: E402
import report  # noqa: E402
import review  # noqa: E402
import sandbox  # noqa: E402
import state  # noqa: E402
import tree as treemod  # noqa: E402

STATE_ROOT = os.path.expanduser(os.environ.get("LOCAL_LEAVES_STATE", "~/.local/state/taibe/local-leaves"))
REPO = os.environ.get("LOCAL_LEAVES_REPO") or os.path.realpath(os.path.join(HERE, "..", ".."))
TOKEN_LIMIT = 26000          # spec §Критерии листа 1: min(40k, C/4), C = 105k measured 02.12
CHARS_PER_TOKEN = 3          # measured on AC-0 packets (code + English): ~2.98 chars per token
IDLE_WAIT_S = 15 * 60        # a model of another client: wait for its keep-alive, do not unload it
IDLE_SLEEP_S = 60            # serve: no ready leaf in any tree
DEFAULTS = {"max_answer_tokens": 12000, "timeout_min": 15}
AUTHOR_SYSTEM = ("You are a code worker. You get one task packet. Do only the task in the packet. Use only the files and "
                 "facts in the packet. Give the answer in the RETURN format of the packet. Do not call tools.")


class Busy(owui.Busy):
    """The GPU of the service is used by another client: try the leaf later, no attempt is spent."""


def git(*args, repo=None, env=None) -> str:
    r = subprocess.run(["git", "-C", repo or REPO, *args], capture_output=True, text=True, env=env)
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args[:3])}: {r.stderr.strip()[:300]}")
    return r.stdout


def ensure_dir(path: str) -> str:
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


class Run:
    """One tree: `<branch>:<path>` of the tree file, the leaf records and the attempt log."""

    def __init__(self, ref: str):
        self.branch, _, self.tree_path = ref.partition(":")
        self.tree = treemod.parse(git("show", f"refs/heads/{self.branch}:{self.tree_path}"))
        self.leaves = [treemod.leaf(self.tree, i) for i in treemod.order(self.tree)]
        self.by_id = {lf["id"]: lf for lf in self.leaves}
        self.dir = ensure_dir(os.path.join(STATE_ROOT, self.tree["key"]))
        self.path = os.path.join(self.dir, "state.json")
        self.st = {"recs": {}, "retry": {}, "log": [], "folder": None, "gate_ok": {}, "inflight": {}}
        if os.path.exists(self.path):
            with open(self.path, encoding="utf-8") as fh:
                self.st.update(json.load(fh))
        self._stops = {}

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

    def head(self) -> str:
        return git("rev-parse", f"refs/heads/{self.branch}").strip()

    def stops(self, model: str) -> list:
        if model not in self._stops:
            self._stops[model] = owui.model_stops(model)
        return self._stops[model]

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
            text = git("show", f"{base}:{item['path']}")
        elif item.get("skeleton"):
            text = common["skeleton"]
        else:
            text = item["text"]
        ctx.append({"title": item["title"], "lang": item.get("lang", ""), "text": text})
    return {**DEFAULTS, **leaf, "context": ctx}


def call(run: Run, model: str, messages: list, options: dict, timeout_s: int, title: str, out_dir: str,
         name: str, think=True) -> dict:
    """One model call: wait for a free GPU, stream, unload, keep the files and a chat in the service.

    The author runs with think=False: with reasoning on, Tiel-Coder wrote all the code inside the reasoning and spent
    the whole answer limit there (pilot 02.12: 15 of 15 attempts, ~40 KB of reasoning, no answer).
    """
    res = owui.serial_call(model, messages, options, timeout_s, think=think, max_wait_s=IDLE_WAIT_S,
                           log=lambda m: print(m, flush=True))
    if res["error"] == "preempted":         # chats kept taking the GPU: try the whole leaf later, no attempt spent
        raise Busy(f"{model}: preempted by chats {res['preempted']} times")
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


def confirm(verdicts: dict, export: str, module_dir: str) -> None:
    """Run the probe of each critical or major finding in the sandbox; set "confirmed" and "probe_out" in place."""
    n = 0
    for lens_id, v in verdicts.items():
        for f in (v or {}).get("findings", []):
            if f["severity"] == "minor":
                continue
            if not f.get("probe"):
                f["confirmed"] = False
                continue
            n += 1
            f["confirmed"], f["probe_out"] = sandbox.probe(export, f["probe"], module_dir, f"{lens_id}-{n}")


def lenses(run: Run, lid: str, text: str, diff: str, gate_log: str, out_dir: str) -> dict:
    """Run the 3 lens models one by one; one more try for a lens without a usable verdict."""
    verdicts = {}
    for lens in review.LENSES:
        msgs = review.prompt(lens, text, diff, gate_log)
        if any(s in m["content"] for s in run.stops(lens["model"]) for m in msgs):
            verdicts[lens["id"]] = None
            continue
        for _ in range(2):
            res = call(run, lens["model"], msgs, lens["options"], 600, f"{run.tree['key']} {lid} lens {lens['id']}",
                       out_dir, f"lens-{lens['id']}", think=lens["think"])
            if res["error"]:
                print(f"{lid} lens {lens['id']}: {res['error']}", file=sys.stderr)
            try:
                verdicts[lens["id"]] = review.parse(res["content"]) if not res["error"] else None
            except review.BadVerdict:
                verdicts[lens["id"]] = None
            if verdicts[lens["id"]]:
                break
    confirm(verdicts, os.path.join(out_dir, "export"), os.path.dirname(run.by_id[lid]["files"][0]))
    decision = review.decide(verdicts)
    with open(os.path.join(out_dir, "review.json"), "w", encoding="utf-8") as fh:
        json.dump({"verdicts": verdicts, "decision": decision}, fh, ensure_ascii=False, indent=1)
    return decision


def process(run: Run, lid: str) -> str:
    """One attempt of one leaf, from the packet to the decision. Return the new state of the leaf."""
    leaf, rec = run.by_id[lid], run.rec(lid)
    n, base = rec["attempts"] + 1, run.head()
    retry = run.st["retry"].get(lid) if n > 1 else None
    if n > 1 and not retry:
        retry = {"reason": rec.get("last_error") or "unknown", "diff": "", "log": ""}
    text = packet.build(resolve(run, leaf, base), base, n, retry)
    d = ensure_dir(os.path.join(run.dir, lid, f"a{n}"))
    with open(os.path.join(d, "packet.txt"), "w", encoding="utf-8") as fh:
        fh.write(text)
    tokens = len(text) // CHARS_PER_TOKEN
    found, stops = egress.scan(text), [s for s in run.stops(run.tree["model"]) if s in text]
    entry = {"leaf": lid, "attempt": n, "tokens_est": tokens, "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    if found or stops or tokens > TOKEN_LIMIT:
        entry.update(step="not_sent", why=(f"egress: {', '.join(found[:5])}" if found else
                                           f"stop sequence of the model: {stops}" if stops else
                                           f"budget: ~{tokens} tokens > {TOKEN_LIMIT}"))
        run.st["log"].append(entry)
        run.set(lid, state.step(rec, "pause"))
        return "paused"
    run.st["inflight"][lid] = {"attempt": n, "at": time.time()}
    run.set(lid, state.step(state.step(rec, "send"), "start"))
    try:
        rec, entry = attempt(run, lid, leaf, text, tokens, base, d, n, entry)
    except owui.Busy:                       # chats or other clients hold the service: the attempt does not count
        run.st["inflight"].pop(lid, None)
        run.set(lid, rec)
        raise
    run.st["inflight"].pop(lid, None)
    run.st["log"].append(entry)
    run.set(lid, rec)
    print(json.dumps(entry, ensure_ascii=False), flush=True)
    if rec["state"] in ("gate_ok", "back_to_claude") and run.tree.get("notify"):
        emit(run, f"Leaf {run.tree['key']} {lid} ({leaf['card']}): {rec['state']} ({entry['step']}). "
                  f"Files: {run.dir}/{lid}/a{n}. Accept: dispatch.py accept {run.branch}:{run.tree_path} {lid}.")
    return rec["state"]


def attempt(run: Run, lid: str, leaf: dict, text: str, tokens: int, base: str, d: str, n: int, entry: dict):
    """The author call and the judgement of its answer. Return (new record, log entry)."""
    ctx = min(65536, max(16384, -(-(tokens + int(leaf.get("max_answer_tokens", 12000)) + 2048) // 4096) * 4096))
    res = call(run, run.tree["model"], [{"role": "system", "content": AUTHOR_SYSTEM}, {"role": "user", "content": text}],
               {"num_ctx": ctx, "num_predict": int(leaf.get("max_answer_tokens", 12000)), "temperature": 0.2},
               60 * int(leaf.get("timeout_min", 15)), f"{run.tree['key']} {lid} a{n} author", d, "author", think=False)
    entry.update(wall_s=res["wall_s"], **{k: res["stats"].get(k) for k in ("prompt_eval_count", "eval_count",
                                                                             "done_reason")})
    rec = run.rec(lid)
    if res["error"]:
        run.st["retry"][lid] = {"reason": f"the call failed: {res['error']}", "diff": "", "log": ""}
        return state.step(rec, "run_error"), {**entry, "step": "run_error", "why": res["error"]}
    return judge(run, lid, state.step(rec, "answer"), res["content"], base, d, text, entry)


def judge(run: Run, lid: str, rec: dict, content: str, base: str, d: str, text: str, entry: dict):
    """Files -> allowed list -> gate in docker -> lenses. Return (new record, log entry)."""
    leaf = run.by_id[lid]
    try:
        files = envelope.extract_files(content)
        extra = envelope.outside(list(files), leaf["files"])
    except envelope.BadAnswer as e:
        run.st["retry"][lid] = {"reason": str(e), "diff": "", "log": ""}
        return state.step(rec, "bad_diff"), {**entry, "step": "bad_diff", "why": str(e)}
    if extra:
        return state.step(rec, "extra_file"), {**entry, "step": "extra_file", "extra": extra}
    res = sandbox.check_files(REPO, base, files, leaf["files"], leaf["gate"], d)
    entry.update(step=res["step"], gate_rc=res.get("gate_rc"))
    if res["step"] == "extra_file":
        return state.step(rec, "extra_file"), {**entry, "extra": res.get("extra")}
    diff = res["diff"]
    if res["step"] == "gate_fail":
        run.st["retry"][lid] = {"reason": "the gate failed", "diff": diff, "log": res["log"]}
        return state.step(rec, "gate_fail"), entry
    dec = lenses(run, lid, text, diff, res["log"], d)
    entry.update(review=dec["step"], blocking=len(dec["blocking"]), notes=len(dec["notes"]))
    if dec["step"] == "changes":
        run.st["retry"][lid] = {"reason": "the review found defects", "diff": diff,
                                "log": review.findings_text(dec["blocking"])}
        return state.step(rec, "gate_fail"), {**entry, "step": "review_changes"}
    run.st["retry"].pop(lid, None)
    run.st["gate_ok"][lid] = {"dir": d, "base": base, "review": dec["step"]}
    return state.step(rec, "gate_ok"), entry


def emit(run: Run, text: str) -> None:
    args = ["python3", "-I", os.path.join(REPO, "eval", "nerve", "nerve.py"), "emit", run.tree["notify"], text,
            "--kind", "leaf.returned"] + (["--product", run.tree["product"]] if run.tree.get("product") else [])
    r = subprocess.run(args, capture_output=True, text=True)
    if r.returncode != 0:
        print(f"nerve emit failed: {r.stderr.strip()[:200]}", file=sys.stderr)


def commit_leaf(run: Run, lid: str, edited: bool) -> str:
    """Commit the checked files of a gate_ok leaf on the tree branch without a worktree (temporary index)."""
    info = run.st["gate_ok"][lid]
    leaf, export = run.by_id[lid], os.path.join(info["dir"], "export")
    subprocess.run(["git", "-C", export, "add", "-A", "--", *leaf["files"]], check=True)   # Claude may edit export
    patch = subprocess.run(["git", "-C", export, "diff", "--cached", "--binary", "HEAD", "--", *leaf["files"]],
                           capture_output=True, text=True, check=True).stdout
    head = run.head()
    with tempfile.TemporaryDirectory() as tmp:
        env = {**os.environ, "GIT_INDEX_FILE": os.path.join(tmp, "index")}
        git("read-tree", head, env=env)
        pfile = os.path.join(tmp, "leaf.patch")
        with open(pfile, "w", encoding="utf-8") as fh:
            fh.write(patch)
        git("apply", "--cached", pfile, env=env)
        new_tree = git("write-tree", env=env).strip()
    model = run.tree["model"].rsplit("/", 1)[-1]
    msg = (f"feat(local-leaves): {run.tree['key']} {lid} ({leaf['card']}) — лист локальной модели"
           f"{', правка Claude' if edited else ''}\n\n{leaf['goal']}\n\nCo-Authored-By: {model} <local@ai.hrhrm-v2.com>\n")
    commit = git("commit-tree", new_tree, "-p", head, "-m", msg).strip()
    git("update-ref", f"refs/heads/{run.branch}", commit, head)
    return commit


def cmd_mark(a) -> int:
    run = Run(a.tree)
    rec = run.rec(a.leaf)
    if a.cmd == "accept":
        if rec["state"] != "gate_ok":
            print(f"{a.leaf}: state {rec['state']}, accept needs gate_ok", file=sys.stderr)
            return 2
        checked_out = f"branch refs/heads/{run.branch}" in git("worktree", "list", "--porcelain")
        sha = "" if checked_out else commit_leaf(run, a.leaf, a.edited)
        rec = state.step(rec, "accept", edited=a.edited)
        if checked_out:
            print(f"{run.branch} is checked out in a worktree: commit the files of {run.st['gate_ok'][a.leaf]['dir']}"
                  f"/export there yourself", file=sys.stderr)
        elif sha:
            print(f"committed {sha[:9]} on {run.branch}")
    elif a.cmd == "reject":
        rec = state.step(rec, "reject")
    else:                                                  # Claude did a back_to_claude or paused leaf himself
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


def registry() -> list:
    path = os.path.join(STATE_ROOT, "registry.json")
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def one_round(refs: list, max_leaves=None) -> int:
    """Send at most one attempt per tree, round-robin. Return the number of attempts sent."""
    sent = 0
    for ref in refs:
        try:
            run = Run(ref)
        except (RuntimeError, treemod.TreeError) as e:
            print(f"{ref}: {e}", file=sys.stderr)
            continue
        for lid, fl in list(run.st["inflight"].items()):     # a crash during a call: the stream died with it
            rec = run.rec(lid)
            if rec["state"] in ("sent", "running"):
                run.st["retry"][lid] = {"reason": "the dispatcher stopped during the call", "diff": "", "log": ""}
                run.set(lid, state.step(rec, "run_error"))
            run.st["inflight"].pop(lid, None)
            run.save()
        lid = state.next_ready(run.leaves, run.st["recs"])
        if lid and (max_leaves is None or sent < max_leaves):
            process(run, lid)
            sent += 1
    return sent


def cmd_serve(a) -> int:
    ensure_dir(STATE_ROOT)
    lock = open(os.path.join(STATE_ROOT, "serve.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("serve is already running", file=sys.stderr)
        return 3
    status = os.path.join(STATE_ROOT, "serve.status.json")
    while True:
        if not sandbox.docker_ok():
            note, sent = "docker does not answer", 0
        else:
            try:
                sent = one_round(registry())
                note = f"sent {sent}"
            except owui.Busy as e:
                note, sent = f"busy: {e}", 0
            except owui.ServiceError as e:
                note, sent = f"service: {e}", 0
        with open(status, "w", encoding="utf-8") as fh:
            json.dump({"at": time.strftime("%Y-%m-%dT%H:%M:%S"), "pid": os.getpid(), "note": note}, fh)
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
        for ref in registry():
            run = Run(ref)
            print(f"{ref}\n{report.render(run.leaves, run.st['recs'])}")
        path = os.path.join(STATE_ROOT, "serve.status.json")
        print(open(path, encoding="utf-8").read() if os.path.exists(path) else "serve: no status yet")
    elif a.cmd == "add":
        Run(a.tree)                                          # the tree must load and pass validate()
        refs = registry()
        if a.tree not in refs:
            refs.append(a.tree)
            ensure_dir(STATE_ROOT)
            with open(os.path.join(STATE_ROOT, "registry.json"), "w", encoding="utf-8") as fh:
                json.dump(refs, fh, indent=1)
        print(f"registered: {a.tree}")
    elif a.cmd == "report":
        run = Run(a.tree)
        print(report.render(run.leaves, run.st["recs"]), end="")
    elif a.cmd == "run":
        try:
            while one_round([a.tree], a.max_leaves):
                if a.max_leaves is not None:
                    break
        except owui.Busy as e:
            print(f"busy, try later: {e}")
            return 4
        run = Run(a.tree)
        print(report.render(run.leaves, run.st["recs"]), end="")
    elif a.cmd == "serve":
        return cmd_serve(a)
    else:
        return cmd_mark(a)
    return 0


if __name__ == "__main__":
    sys.exit(main())
