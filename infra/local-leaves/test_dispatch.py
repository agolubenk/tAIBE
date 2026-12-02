#!/usr/bin/env python3
"""dispatch.py end to end with a fake service and a fake gate on a temporary git repository.

Scenarios: first try and accept with a commit on the tree branch, retry with the gate log, a confirmed and an
unconfirmed lens finding, egress pause, extra file with a paused dependent, three call errors, a crash during a call.
No network and no docker. Run: python3 -I infra/local-leaves/test_dispatch.py
"""
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import dispatch  # noqa: E402

GIT = ["git", "-c", "user.email=t@t", "-c", "user.name=t"]
BRANCH = "feature/T-1-tree"
REF = f"{BRANCH}:trees/T-1.json"
ANSWER = "=== FILE: pkg/x.py ===\nX = 1\n=== END FILE ===\nDone.\n"
APPROVE = '```json\n{"verdict": "approve", "findings": []}\n```'
MAJOR = ('```json\n{"verdict": "changes", "findings": [{"severity": "major", "where": "pkg/x.py:1", '
         '"what": "X must be 2.", "probe": "import x\\nprint(\'DEFECT\' if x.X != 2 else \'OK\')"}]}\n```')


class FakeService:
    """The owui functions that dispatch.py calls. `author` and `lens` are answer queues (None = a failed call)."""

    def __init__(self, author, lens=None, stops=()):
        self.author, self.lens, self.stops = list(author), list(lens or []), list(stops)
        self.prompts, self.models = [], []

    def install(self, mod):
        for name in ("create_folder", "chat_stream", "wait_idle", "loaded", "unload", "save_chat", "model_stops",
                     "active_chats"):
            setattr(mod, name, getattr(self, name))

    def create_folder(self, name, meta):
        return "folder-1"

    def active_chats(self):
        return list(self.chats_now.pop(0)) if getattr(self, "chats_now", None) else []

    def chat_stream(self, model, messages, options, timeout_s, think=True, stop_if=None):
        self.models.append(model)
        is_author = model == "author-model"
        if is_author:
            self.prompts.append(messages[-1]["content"])
        queue = self.author if is_author else self.lens
        answer = queue.pop(0) if queue else APPROVE
        if answer is None:
            return {"content": "", "thinking": "", "stats": {}, "error": "HTTP 500"}
        return {"content": answer, "thinking": "", "error": None,
                "stats": {"done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}}

    def wait_idle(self, max_s, poll_s=15, sleep=None):
        return True

    def loaded(self):
        return []

    def unload(self, model):
        pass

    def save_chat(self, *args):
        return "chat-1"

    def model_stops(self, model):
        return self.stops


class DispatchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.repo = os.path.join(self.tmp, "repo")
        os.makedirs(self.repo)
        subprocess.run(["git", "init", "-q", "-b", "main", self.repo], check=True)
        self.write("pkg/a.py", "A = 1\n")
        self.commit("base")
        subprocess.run(["git", "-C", self.repo, "branch", "-q", BRANCH], check=True)
        self.saved = {n: getattr(dispatch.owui, n) for n in ("create_folder", "chat_stream", "wait_idle", "loaded",
                                                              "unload", "save_chat", "model_stops", "active_chats")}
        self.saved_slot = dispatch.owui.SLOT
        dispatch.owui.SLOT = os.path.join(self.tmp, "slot.lock")
        self.saved_sb = (dispatch.sandbox.check_files, dispatch.sandbox.probe)
        self.saved_cfg = (dispatch.REPO, dispatch.STATE_ROOT)
        dispatch.REPO, dispatch.STATE_ROOT = self.repo, os.path.join(self.tmp, "state")
        self.gate, self.probe_hits = [], []
        real_export = dispatch.sandbox.export

        def fake_check_files(repo, base, files, allowed, gate_cmd, workdir, timeout_s=600):
            extra = sorted(p for p in files if p not in allowed)
            if extra:
                return {"step": "extra_file", "extra": extra}
            dest = os.path.join(workdir, "export")
            real_export(repo, base, dest)
            for rel, text in files.items():
                os.makedirs(os.path.dirname(os.path.join(dest, rel)), exist_ok=True)
                with open(os.path.join(dest, rel), "w") as fh:
                    fh.write(text)
            step = self.gate.pop(0) if self.gate else "gate_ok"
            return {"step": step, "diff": "+X = 1\n", "files": sorted(files), "gate_rc": 0 if step == "gate_ok" else 1,
                    "log": "AssertionError: 1 != 2" if step == "gate_fail" else "ok"}

        dispatch.sandbox.check_files = fake_check_files
        dispatch.sandbox.probe = lambda dest, code, module_dir, name, timeout_s=120: (
            (self.probe_hits.pop(0) if self.probe_hits else False), "")

    def tearDown(self):
        for n, f in self.saved.items():
            setattr(dispatch.owui, n, f)
        dispatch.sandbox.check_files, dispatch.sandbox.probe = self.saved_sb
        dispatch.REPO, dispatch.STATE_ROOT = self.saved_cfg
        dispatch.owui.SLOT = self.saved_slot
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, rel, text):
        path = os.path.join(self.repo, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as fh:
            fh.write(text)

    def commit(self, msg):
        subprocess.run(GIT + ["-C", self.repo, "add", "-A"], check=True)
        subprocess.run(GIT + ["-C", self.repo, "commit", "-qm", msg], check=True)

    def tree(self, leaves):
        """Write the tree file on the tree branch (not checked out) with a temporary index."""
        base = {"card": "T-2", "goal": "Add X.", "constraints": [], "gate": "true", "acceptance": [],
                "files": ["pkg/x.py"], "context": [{"title": "a.py", "path": "pkg/a.py", "lang": "python"}]}
        tree = {"key": "T-1", "branch": BRANCH, "model": "author-model", "leaves": [{**base, **lf} for lf in leaves]}
        subprocess.run(["git", "-C", self.repo, "switch", "-q", BRANCH], check=True)
        self.write("trees/T-1.json", json.dumps(tree))
        self.commit("tree")
        subprocess.run(["git", "-C", self.repo, "switch", "-q", "main"], check=True)

    def go(self, service, *argv):
        service.install(dispatch.owui)
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            rc = dispatch.main(list(argv))
        return rc, out.getvalue()

    def recs(self):
        with open(os.path.join(dispatch.STATE_ROOT, "T-1", "state.json")) as fh:
            return json.load(fh)["recs"]

    def test_first_try_then_accept_commits_on_the_branch(self):
        self.tree([{"id": "L1"}])
        svc = FakeService([ANSWER])
        self.go(svc, "run", REF)
        self.assertEqual(self.recs()["L1"]["state"], "gate_ok")
        self.assertEqual(svc.models, ["author-model", "devstral:24b", "gpt-oss:20b", "qwen3.5:9b-q4_K_M"])
        rc, out = self.go(FakeService([]), "accept", REF, "L1")
        self.assertIn("L1: accepted@1", out)
        shown = subprocess.run(["git", "-C", self.repo, "show", f"{BRANCH}:pkg/x.py"], capture_output=True,
                               text=True).stdout
        self.assertEqual(shown, "X = 1\n")

    def test_retry_carries_the_gate_log(self):
        self.tree([{"id": "L1"}])
        self.gate = ["gate_fail", "gate_ok"]
        svc = FakeService([ANSWER, ANSWER])
        self.go(svc, "run", REF)
        self.assertEqual((self.recs()["L1"]["state"], self.recs()["L1"]["attempts"]), ("gate_ok", 2))
        self.assertNotIn("RETRY:", svc.prompts[0])
        self.assertIn("RETRY: Attempt 1 failed: the gate failed.", svc.prompts[1])
        self.assertIn("AssertionError: 1 != 2", svc.prompts[1])

    def test_only_a_confirmed_lens_finding_sends_the_leaf_back(self):
        self.tree([{"id": "L1"}])
        svc = FakeService([ANSWER], lens=[MAJOR])
        self.go(svc, "run", REF)
        self.assertEqual(self.recs()["L1"]["state"], "gate_ok")
        shutil.rmtree(dispatch.STATE_ROOT)
        self.probe_hits = [True]
        svc = FakeService([ANSWER, ANSWER], lens=[MAJOR])
        self.go(svc, "run", REF)
        self.assertEqual(self.recs()["L1"]["attempts"], 2)
        self.assertIn("[correctness major] pkg/x.py:1: X must be 2.", svc.prompts[1])

    def test_egress_pauses_without_sending(self):
        self.write("pkg/a.py", "OWNER = 'ivan.petrov@mail.ru'\n")
        self.commit("pii")
        subprocess.run(["git", "-C", self.repo, "branch", "-q", "-f", BRANCH, "main"], check=True)
        self.tree([{"id": "L1"}])
        svc = FakeService([])
        self.go(svc, "run", REF)
        self.assertEqual((svc.prompts, self.recs()["L1"]["state"]), ([], "paused"))

    def test_extra_file_pauses_the_dependent(self):
        self.tree([{"id": "L1"}, {"id": "L2", "after": ["L1"], "files": ["pkg/y.py"]}])
        self.go(FakeService([ANSWER.replace("pkg/x.py", "pkg/z.py")]), "run", REF)
        recs = self.recs()
        self.assertEqual((recs["L1"]["state"], recs["L1"]["last_error"], recs["L2"]["state"]),
                         ("back_to_claude", "extra_file", "paused"))

    def test_three_call_errors_go_back_to_claude(self):
        self.tree([{"id": "L1"}])
        self.go(FakeService([None, None, None]), "run", REF)
        self.assertEqual((self.recs()["L1"]["state"], self.recs()["L1"]["attempts"]), ("back_to_claude", 3))

    def test_a_crash_during_a_call_becomes_a_run_error_and_a_retry(self):
        self.tree([{"id": "L1"}])
        svc = FakeService([ANSWER])
        svc.install(dispatch.owui)
        run = dispatch.Run(REF)
        run.st["inflight"]["L1"] = {"attempt": 1, "at": 0}
        run.set("L1", dispatch.state.step(dispatch.state.step(dispatch.state.new(), "send"), "start"))
        self.go(svc, "run", REF)
        rec = self.recs()["L1"]
        self.assertEqual((rec["state"], rec["attempts"]), ("gate_ok", 2))
        self.assertIn("the dispatcher stopped during the call", svc.prompts[0])

    def test_a_busy_service_spends_no_attempt(self):
        self.tree([{"id": "L1"}])
        svc = FakeService([ANSWER])
        svc.wait_idle = lambda max_s, poll_s=15, sleep=None: False
        rc, out = self.go(svc, "run", REF)
        self.assertEqual(self.recs()["L1"]["attempts"], 0)
        self.assertEqual(self.recs()["L1"]["state"], "ready")


if __name__ == '__main__':
    unittest.main()
