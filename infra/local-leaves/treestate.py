"""The state of one tree of leaves on disk: leaf records, attempt stages, the tree lock and the commit of a leaf.

Spec: docs/specs/local-leaves.md (§Модель, §Отказы). State (never committed): ~/.local/state/taibe/local-leaves/<key>/.

serve, run and the marks of Claude (accept, reject, claude-done) are separate processes. Each read-change-write of
state.json is done under the tree lock (flock on <dir>/state.lock). `Run.set` writes only the record of its leaf and
the OWNED entries of that leaf, so a mark that Claude makes on another leaf during a long model call is kept.

The stages of an attempt (author answer, gate, lens verdicts) are files in <dir>/<leaf>/a<n>/ with the hash of the
packet: an attempt that the service interrupted (Busy) goes on from its first unfinished stage in the next round.
"""
import contextlib
import fcntl
import json
import os
import subprocess
import tempfile

import limits
import owui
import state
import tree as treemod

HERE = os.path.dirname(os.path.abspath(__file__))
STATE_ROOT = os.path.expanduser(os.environ.get("LOCAL_LEAVES_STATE", "~/.local/state/taibe/local-leaves"))


def repo_root(env=None, here=HERE) -> str:
    """The repository of the trees: LOCAL_LEAVES_REPO; else the path in <snapshot>/.repo that install.sh writes (the
    snapshot of ~/.local/share is not a git checkout: without it `dispatch.py status` failed, 03.12); else the
    checkout of this file."""
    env = os.environ if env is None else env
    if env.get("LOCAL_LEAVES_REPO"):
        return env["LOCAL_LEAVES_REPO"]
    root = os.path.realpath(os.path.join(here, "..", ".."))
    try:
        with open(os.path.join(root, ".repo"), encoding="utf-8") as fh:
            path = fh.read().strip()
    except OSError:
        return root
    return path or root


REPO = repo_root()
MAX_RESTARTS = 2             # a dispatcher that dies again on the same leaf spends the attempt
OWNED = ("retry", "gate_ok", "inflight", "restarts")      # per leaf: only the process that works on the leaf writes
DISPATCHER_ID = {"GIT_AUTHOR_NAME": "local-leaves", "GIT_AUTHOR_EMAIL": "dispatcher@local",
                 "GIT_COMMITTER_NAME": "local-leaves", "GIT_COMMITTER_EMAIL": "dispatcher@local"}


def git(*args, repo=None, env=None) -> str:
    r = subprocess.run(["git", "-C", repo or REPO, *args], capture_output=True, text=True, env=env)
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args[:3])}: {r.stderr.strip()[:300]}")
    return r.stdout


def ensure_dir(path: str) -> str:
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def strip_leaf_marks(export: str, files: list) -> None:
    """Remove the `# noqa: F401 — leaf` marks of used imports from the .py files of a leaf (OPS-114 improvement 4):
    the dispatcher does it at acceptance, so the packet needs no rule about the marks."""
    for rel in files:
        path = os.path.join(export, rel)
        if not rel.endswith(".py") or not os.path.isfile(path):
            continue
        try:
            with open(path, encoding="utf-8", newline="") as fh:
                text = fh.read()
        except UnicodeDecodeError:          # a PEP 263 cookie file: the marks stay, the leaf is accepted
            continue
        new = limits.strip_marks(text)
        if new != text:                     # a crash between the writes keeps the gated file whole
            with open(path + ".strip", "w", encoding="utf-8", newline="") as fh:
                fh.write(new)
            os.replace(path + ".strip", path)


def empty() -> dict:
    return {"recs": {}, "retry": {}, "log": [], "folder": None, "gate_ok": {}, "inflight": {}, "restarts": {}}


def registry() -> list:
    path = os.path.join(STATE_ROOT, "registry.json")
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def stage_get(d: str, name: str, key: str):
    """The saved result of a stage of attempt dir `d`, or None if there is none for this packet hash `key`."""
    path = os.path.join(d, f"{name}.stage.json")
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    return data["result"] if data.get("key") == key else None


def stage_put(d: str, name: str, key: str, result) -> None:
    path = os.path.join(d, f"{name}.stage.json")
    with open(path + ".tmp", "w", encoding="utf-8") as fh:
        json.dump({"key": key, "result": result}, fh, ensure_ascii=False)
    os.replace(path + ".tmp", path)


def git_identity() -> dict:
    """The env for a commit: the git identity of the machine if it has one (Mac), else the dispatcher's (CI runner)."""
    ok = subprocess.run(["git", "-C", REPO, "var", "GIT_COMMITTER_IDENT"], capture_output=True).returncode == 0
    return dict(os.environ) if ok else {**os.environ, **DISPATCHER_ID}


class Run:
    """One tree: `<branch>:<path>` of the tree file, the leaf records and the attempt log."""

    def __init__(self, ref: str):
        self.branch, _, self.tree_path = ref.partition(":")
        self.tree = treemod.parse(git("show", f"refs/heads/{self.branch}:{self.tree_path}"))
        self.leaves = [treemod.leaf(self.tree, i) for i in treemod.order(self.tree)]
        self.by_id = {lf["id"]: lf for lf in self.leaves}
        self.dir = ensure_dir(os.path.join(STATE_ROOT, self.tree["key"]))
        self.path = os.path.join(self.dir, "state.json")
        self._held, self._stops = 0, {}
        self.reload()

    def _load(self) -> dict:
        st = empty()
        if os.path.exists(self.path):
            with open(self.path, encoding="utf-8") as fh:
                st.update(json.load(fh))
        if st.get("branch") and st["branch"] != self.branch:
            raise RuntimeError(f"state of tree {self.tree['key']} belongs to branch {st['branch']}, not {self.branch}")
        return st

    def _write(self, st: dict) -> None:
        st["branch"] = self.branch
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(st, fh, ensure_ascii=False, indent=1)
        os.replace(tmp, self.path)

    def reload(self) -> None:
        self.st = self._load()
        self._log0 = len(self.st["log"])

    @contextlib.contextmanager
    def locked(self):
        """The tree lock (flock on <dir>/state.lock). Re-entrant in one Run."""
        if self._held:
            self._held += 1
            try:
                yield
            finally:
                self._held -= 1
            return
        with open(os.path.join(self.dir, "state.lock"), "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            self._held = 1
            try:
                yield
            finally:
                self._held = 0

    def save(self) -> None:
        """Write the whole state. Only under the lock, after reload(): a mark of Claude does this."""
        if not self._held:
            raise RuntimeError("Run.save() needs the tree lock")
        self._write(self.st)
        self._log0 = len(self.st["log"])

    def rec(self, lid: str) -> dict:
        return self.st["recs"].get(lid) or state.new()

    def set(self, lid: str, rec: dict) -> None:
        """Write the record of `lid` and the OWNED entries of `lid` from memory, append the new log lines, and keep all
        other leaves as they are on disk now. A leaf that goes back to Claude pauses its dependents."""
        with self.locked():
            disk = self._load()
            disk["recs"][lid] = rec
            for key in OWNED:
                if lid in self.st[key]:
                    disk[key][lid] = self.st[key][lid]
                else:
                    disk[key].pop(lid, None)
            disk["log"] += self.st["log"][self._log0:]
            disk["folder"] = disk["folder"] or self.st["folder"]
            if rec["state"] == "back_to_claude":
                disk["recs"] = state.pause_dependents(self.leaves, disk["recs"], lid)
            self._write(disk)
            self.st, self._log0 = disk, len(disk["log"])

    def head(self) -> str:
        return git("rev-parse", f"refs/heads/{self.branch}").strip()

    def stops(self, model: str) -> list:
        if model not in self._stops:
            self._stops[model] = owui.model_stops(model)
        return self._stops[model]

    def folder(self) -> str:
        if not self.st["folder"]:
            made = owui.create_folder(f"{self.tree['key']} листья", {"source": "taibe-local-leaves",
                                                                     "card": self.tree["key"]})
            with self.locked():
                disk = self._load()
                if not disk["folder"]:
                    disk["folder"] = made
                    self._write(disk)
                self.st["folder"] = disk["folder"]
        return self.st["folder"]

    def recover(self) -> None:
        """A crash during a call: the stream died with the sender. The same attempt again (stages kept), no attempt
        spent; a sender that died MAX_RESTARTS times on the same leaf spends the attempt (it may be the leaf).
        Only the holder of the sender lock (dispatch.sender_lock) calls this: an inflight record of a live sender
        looks the same as a crash."""
        for lid, fl in list(self.st["inflight"].items()):
            rec = self.rec(lid)
            self.st["inflight"].pop(lid, None)
            restarts = self.st["restarts"].get(lid, 0) + 1
            if rec["state"] not in ("sent", "running"):
                self.set(lid, rec)
            elif "rec" in fl and restarts <= MAX_RESTARTS:
                self.st["restarts"][lid] = restarts
                self.set(lid, fl["rec"])
            else:
                self.st["restarts"].pop(lid, None)
                self.st["retry"][lid] = {"reason": "the dispatcher stopped during the call", "diff": "", "log": ""}
                self.set(lid, state.step(rec, "run_error"))

    def attempt_dir(self, lid: str, n: int) -> str:
        return ensure_dir(os.path.join(self.dir, lid, f"a{n}"))

    def commit(self, lid: str, edited: bool, check=None) -> str:
        """Commit the checked files of a gate_ok leaf on the tree branch without a worktree (temporary index).

        `check(new_tree)` runs on the combined tree before the branch moves (OPS-105 N5: the gate checked the leaf
        on its attempt base, while the commit lands on the current head); it raises to refuse the commit.
        """
        info = self.st["gate_ok"][lid]
        leaf, export = self.by_id[lid], os.path.join(info["dir"], "export")
        strip_leaf_marks(export, leaf["files"])
        subprocess.run(["git", "-C", export, "add", "-A", "--", *leaf["files"]], check=True)  # Claude may edit export
        patch = subprocess.run(["git", "-C", export, "diff", "--cached", "--binary", "HEAD", "--", *leaf["files"]],
                               capture_output=True, text=True, check=True).stdout
        head = self.head()
        env = git_identity()
        with tempfile.TemporaryDirectory() as tmp:
            idx = {**env, "GIT_INDEX_FILE": os.path.join(tmp, "index")}
            git("read-tree", head, env=idx)
            pfile = os.path.join(tmp, "leaf.patch")
            with open(pfile, "w", encoding="utf-8") as fh:
                fh.write(patch)
            git("apply", "--cached", pfile, env=idx)
            new_tree = git("write-tree", env=idx).strip()
        if check is not None:
            check(new_tree)
        model = self.tree["model"].rsplit("/", 1)[-1]
        msg = (f"feat(local-leaves): {self.tree['key']} {lid} ({leaf['card']}) — лист локальной модели"
               f"{', правка Claude' if edited else ''}\n\n{leaf['goal']}\n\n"
               f"Co-Authored-By: {model} <local@ai.hrhrm-v2.com>\n")
        commit = git("commit-tree", new_tree, "-p", head, "-m", msg, env=env).strip()
        git("update-ref", f"refs/heads/{self.branch}", commit, head)
        return commit
