#!/usr/bin/env python3
"""dispatch.py end to end with a fake service and a fake gate on a temporary git repository.

Scenarios: first try and accept with a commit on the tree branch, retry with the gate log, a confirmed and an
unconfirmed lens finding, egress pause, extra file with a paused dependent, three call errors, a crash during a call;
lens findings of PR #573 (probes P1-P4 and the resource and security blockers): an accept during another attempt,
Busy in the lens phase, a sandbox failure, a leaf that cannot be built, egress in the gate log, a lens input that does
not fit, a machine without a git identity, files bigger than the answer room. No network and no docker.
Run: python3 -I infra/local-leaves/test_dispatch.py
"""
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout, redirect_stderr

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import dispatch  # noqa: E402
import treestate  # noqa: E402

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
        self.prompts, self.models, self.author_options = [], [], []

    def install(self, mod):
        for name in ("create_folder", "chat_stream", "wait_idle", "loaded", "unload", "save_chat", "model_stops",
                     "active_chats"):
            setattr(mod, name, getattr(self, name))

    def create_folder(self, name, meta):
        return "folder-1"

    def active_chats(self):
        return list(self.chats_now.pop(0)) if getattr(self, "chats_now", None) else []

    def chat_stream(self, model, messages, options, timeout_s, think=True, stop_if=None, extra=None):
        self.models.append(model)
        is_author = model == "author-model"
        if is_author:
            self.prompts.append(messages[-1]["content"])
            self.author_options.append(options)
        queue = self.author if is_author else self.lens
        answer = queue.pop(0) if queue else APPROVE
        if answer is None:
            return {"content": "", "thinking": "", "stats": {}, "error": "HTTP 500"}
        reason, answer = answer if isinstance(answer, tuple) else ("stop", answer)
        return {"content": answer, "thinking": "", "error": None,
                "stats": {"done_reason": reason, "prompt_eval_count": 10, "eval_count": 5}}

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
        self.saved_sb = (dispatch.sandbox.check_files, dispatch.sandbox.probe, dispatch.sandbox.docker_ok,
                         dispatch.sandbox.ensure_image)
        self.saved_cfg = (treestate.REPO, treestate.STATE_ROOT)
        treestate.REPO = self.repo
        treestate.STATE_ROOT = dispatch.STATE_ROOT = os.path.join(self.tmp, "state")
        dispatch.sandbox.docker_ok, dispatch.sandbox.ensure_image = (lambda: True), (lambda: None)
        self.gate, self.probe_hits, self.gate_log, self.diff = [], [], "ok", "+X = 1\n"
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
            return {"step": step, "diff": self.diff, "files": sorted(files), "gate_rc": 0 if step == "gate_ok" else 1,
                    "log": "AssertionError: 1 != 2" if step == "gate_fail" else self.gate_log}

        dispatch.sandbox.check_files = fake_check_files
        dispatch.sandbox.probe = lambda dest, code, module_dir, name, timeout_s=120: (
            (self.probe_hits.pop(0) if self.probe_hits else False), "")

    def tearDown(self):
        for n, f in self.saved.items():
            setattr(dispatch.owui, n, f)
        (dispatch.sandbox.check_files, dispatch.sandbox.probe, dispatch.sandbox.docker_ok,
         dispatch.sandbox.ensure_image) = self.saved_sb
        treestate.REPO, treestate.STATE_ROOT = self.saved_cfg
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

    def tree(self, leaves, key="T-1", branch=BRANCH):
        """Write the tree file on the tree branch (not checked out). Return its ref."""
        base = {"card": "T-2", "goal": "Add X.", "constraints": [], "gate": "true", "acceptance": [],
                "files": ["pkg/x.py"], "context": [{"title": "a.py", "path": "pkg/a.py", "lang": "python"}]}
        tree = {"key": key, "branch": branch, "model": "author-model", "leaves": [{**base, **lf} for lf in leaves]}
        if subprocess.run(["git", "-C", self.repo, "rev-parse", "-q", "--verify", branch]).returncode != 0:
            subprocess.run(["git", "-C", self.repo, "branch", "-q", branch], check=True)
        subprocess.run(["git", "-C", self.repo, "switch", "-q", branch], check=True)
        self.write(f"trees/{key}.json", json.dumps(tree))
        self.commit("tree")
        subprocess.run(["git", "-C", self.repo, "switch", "-q", "main"], check=True)
        return f"{branch}:trees/{key}.json"

    def registry(self, refs):
        os.makedirs(treestate.STATE_ROOT, exist_ok=True)
        with open(os.path.join(treestate.STATE_ROOT, "registry.json"), "w") as fh:
            json.dump(refs, fh)

    def go(self, service, *argv):
        service.install(dispatch.owui)
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            rc = dispatch.main(list(argv))
        return rc, out.getvalue()

    def recs(self, key="T-1"):
        return self.state(key)["recs"]

    def state(self, key="T-1"):
        with open(os.path.join(treestate.STATE_ROOT, key, "state.json")) as fh:
            return json.load(fh)

    def test_first_try_then_accept_commits_on_the_branch(self):
        self.tree([{"id": "L1"}])
        svc = FakeService([ANSWER])
        self.go(svc, "run", REF)
        self.assertEqual(self.recs()["L1"]["state"], "gate_ok")
        self.assertEqual(svc.models, ["author-model", "gpt-oss:20b", "gpt-oss:20b"])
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
        shutil.rmtree(treestate.STATE_ROOT)
        self.probe_hits = [True]
        svc = FakeService([ANSWER, ANSWER], lens=[MAJOR])
        self.go(svc, "run", REF)
        self.assertEqual(self.recs()["L1"]["attempts"], 2)
        self.assertIn("[correctness major] pkg/x.py:1: X must be 2.", svc.prompts[1])

    def test_a_probe_that_prints_defect_on_the_base_tree_does_not_block(self):
        """OPS-149: a probe with a wrong fixture prints DEFECT on the code before the diff too; it confirms nothing."""
        self.tree([{"id": "L1"}])
        seen = []

        def fake_probe(dest, code, module_dir, name, timeout_s=120):
            seen.append(os.path.realpath(dest))
            return True, "DEFECT"

        dispatch.sandbox.probe = fake_probe
        svc = FakeService([ANSWER], lens=[MAJOR])
        self.go(svc, "run", REF)
        rec = self.recs()["L1"]
        self.assertEqual((rec["state"], rec["attempts"]), ("gate_ok", 1))
        self.assertEqual(len(seen), 2)
        self.assertNotEqual(seen[0], seen[1])

    def test_egress_pauses_without_sending(self):
        self.write("pkg/a.py", "OWNER = 'ivan.petrov@mail.ru'\n")
        self.commit("pii")
        subprocess.run(["git", "-C", self.repo, "branch", "-q", "-f", BRANCH, "main"], check=True)
        self.tree([{"id": "L1"}])
        svc = FakeService([])
        self.go(svc, "run", REF)
        self.assertEqual((svc.prompts, self.recs()["L1"]["state"]), ([], "paused"))

    def test_v06_contract_test_in_packet_and_precheck_before_gate(self):
        """Spec v0.6: the test of the contract commit is in the packet; a changed test and code that does not compile
        go back to the model without a gate run."""
        self.write("pkg/test_x.py", "import x\nassert x.X == 1\n")
        self.commit("contract test")
        subprocess.run(["git", "-C", self.repo, "branch", "-q", "-f", BRANCH, "main"], check=True)
        self.tree([{"id": "L1", "tests": ["pkg/test_x.py"]}])
        gates, real = [], dispatch.sandbox.check_files
        dispatch.sandbox.check_files = lambda *a, **k: gates.append(1) or real(*a, **k)
        changed_test = ANSWER + "=== FILE: pkg/test_x.py ===\nassert True\n=== END FILE ===\n"
        svc = FakeService([changed_test, "=== FILE: pkg/x.py ===\nX = (\n=== END FILE ===\n", ANSWER])
        self.go(svc, "run", REF)
        self.assertEqual((self.recs()["L1"]["state"], self.recs()["L1"]["attempts"], len(gates)), ("gate_ok", 3, 1))
        self.assertEqual([e["step"] for e in self.state()["log"]], ["precheck", "precheck", "gate_ok"])
        self.assertIn("The tests that the gate runs (fixed): pkg/test_x.py:\n```python\nimport x\nassert x.X == 1\n",
                      svc.prompts[0])
        self.assertIn("2. Do not write tests. The tests `pkg/test_x.py` are fixed", svc.prompts[0])
        self.assertIn("RETRY: Attempt 1 failed: the answer changes the test file pkg/test_x.py", svc.prompts[1])
        self.assertIn("RETRY: Attempt 2 failed: pkg/x.py does not compile: SyntaxError line 1", svc.prompts[2])

    def test_v06_unchanged_test_copy_is_dropped_and_spends_no_attempt(self):
        """OPS-112 N4: the model echoed the fixed test file unchanged — not a change of the tests, one attempt, gate."""
        self.write("pkg/test_x.py", "import x\nassert x.X == 1\n")
        self.commit("contract test")
        subprocess.run(["git", "-C", self.repo, "branch", "-q", "-f", BRANCH, "main"], check=True)
        self.tree([{"id": "L1", "tests": ["pkg/test_x.py"]}])
        echo = ANSWER + "=== FILE: pkg/test_x.py ===\nimport x\nassert x.X == 1\n=== END FILE ===\n"
        svc = FakeService([echo])
        self.go(svc, "run", REF)
        self.assertEqual((self.recs()["L1"]["state"], self.recs()["L1"]["attempts"]), ("gate_ok", 1))
        self.assertEqual([e["step"] for e in self.state()["log"]], ["gate_ok"])

    def test_v06_missing_contract_test_pauses_without_sending(self):
        self.tree([{"id": "L1", "tests": ["pkg/test_missing.py"]}])
        svc = FakeService([ANSWER])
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

    def running(self, rec):
        """Mark L1 as sent by a dispatcher that then died (inflight with the record before the send)."""
        run = dispatch.Run(REF)
        run.st["inflight"]["L1"] = {"attempt": rec["attempts"] + 1, "at": 0, "rec": rec}
        run.set("L1", dispatch.state.step(dispatch.state.step(rec, "send"), "start"))

    def test_a_crash_during_a_call_repeats_the_same_attempt(self):
        self.tree([{"id": "L1"}])
        svc = FakeService([ANSWER])
        svc.install(dispatch.owui)
        self.running(dispatch.state.new())
        self.go(svc, "run", REF)
        rec = self.recs()["L1"]
        self.assertEqual((rec["state"], rec["attempts"]), ("gate_ok", 1))
        self.assertNotIn("RETRY:", svc.prompts[0])

    def test_a_dispatcher_that_dies_three_times_on_a_leaf_spends_the_attempt(self):
        self.tree([{"id": "L1"}])
        FakeService([]).install(dispatch.owui)
        for _ in range(3):
            self.running(dispatch.Run(REF).rec("L1"))
            dispatch.Run(REF).recover()
        rec = self.recs()["L1"]
        self.assertEqual((rec["state"], rec["attempts"], rec["last_error"]), ("ready", 1, "run_error"))

    def test_a_busy_service_spends_no_attempt(self):
        self.tree([{"id": "L1"}])
        svc = FakeService([ANSWER])
        svc.wait_idle = lambda max_s, poll_s=15, sleep=None: False
        rc, out = self.go(svc, "run", REF)
        self.assertEqual(self.recs()["L1"]["attempts"], 0)
        self.assertEqual(self.recs()["L1"]["state"], "ready")

    def test_an_accept_during_an_attempt_of_another_leaf_is_kept(self):
        """P1 of PR #573: serve writes only its own leaf, so Claude's accept of L1 survives the L2 attempt."""
        self.tree([{"id": "L1"}, {"id": "L2", "files": ["pkg/y.py"]},
                   {"id": "L3", "after": ["L1"], "files": ["pkg/z.py"]}])
        self.go(FakeService([ANSWER]), "run", REF, "--max-leaves", "1")
        self.assertEqual(self.recs()["L1"]["state"], "gate_ok")
        svc = FakeService([ANSWER.replace("pkg/x.py", "pkg/y.py")])
        real = svc.chat_stream

        def chat_with_accept(model, messages, options, timeout_s, think=True, **kw):
            if model == "author-model":
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(dispatch.main(["accept", REF, "L1"]), 0)
            return real(model, messages, options, timeout_s, think, **kw)
        svc.chat_stream = chat_with_accept
        svc.install(dispatch.owui)
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            dispatch.process(dispatch.Run(REF), "L2")
        recs = self.recs()
        self.assertEqual((recs["L1"]["state"], recs["L2"]["state"]), ("accepted", "gate_ok"))
        self.assertEqual(dispatch.state.next_ready(dispatch.Run(REF).leaves, recs), "L3")

    def test_busy_in_the_lens_phase_keeps_the_author_answer_and_the_done_lenses(self):
        self.tree([{"id": "L1"}])
        svc, idle = FakeService([ANSWER]), []
        svc.wait_idle = lambda max_s, poll_s=15, sleep=None: (idle.append(1), len(idle) != 3)[1]
        rc, _ = self.go(svc, "run", REF)                   # author, lens correctness idle; lens tests busy
        rec = self.recs()["L1"]
        self.assertEqual((rc, rec["state"], rec["attempts"]), (4, "ready", 0))
        svc2 = FakeService([ANSWER])
        self.go(svc2, "run", REF)
        self.assertEqual(svc2.models, ["gpt-oss:20b"])
        self.assertEqual(self.recs()["L1"]["state"], "gate_ok")

    def test_a_sandbox_failure_spends_no_attempt_and_keeps_the_answer(self):
        """P3 of PR #573: SandboxError is not a fault of the leaf; serve lives on."""
        self.tree([{"id": "L1"}])
        self.registry([REF])
        good = dispatch.sandbox.check_files

        def broken(*args, **kw):
            raise dispatch.sandbox.SandboxError("git archive: fatal: not a valid object name")
        dispatch.sandbox.check_files = broken
        svc = FakeService([ANSWER])
        for _ in range(2):
            self.assertEqual(self.go(svc, "serve", "--once")[0], 0)
        rec = self.recs()["L1"]
        self.assertEqual((rec["state"], rec["attempts"], svc.models), ("ready", 0, ["author-model"]))
        dispatch.sandbox.check_files = good
        self.go(svc, "serve", "--once")
        self.assertEqual((self.recs()["L1"]["state"], svc.models.count("author-model")), ("gate_ok", 1))

    def test_a_leaf_that_cannot_be_built_pauses_and_the_next_tree_runs(self):
        """P4 of PR #573: a missing context path pauses its leaf; serve does not crash and the next tree goes on."""
        bad = self.tree([{"id": "L1", "context": [{"title": "gone", "path": "pkg/missing.py", "lang": "python"}]}])
        good = self.tree([{"id": "L1"}], key="T-3", branch="feature/T-3-tree")
        self.registry([bad, good])
        rc, _ = self.go(FakeService([ANSWER]), "serve", "--once")
        self.assertEqual((rc, self.recs()["L1"]["state"], self.recs("T-3")["L1"]["state"]), (0, "paused", "gate_ok"))
        self.assertIn("packet: git show", self.state()["log"][-1]["why"])

    def test_egress_in_the_gate_log_calls_no_lens(self):
        self.tree([{"id": "L1"}])
        self.gate_log = "Ran 3 tests\nmail to ivan.petrov@mail.ru failed"
        svc = FakeService([ANSWER])
        self.go(svc, "run", REF)
        entry = self.state()["log"][-1]
        self.assertEqual((svc.models, entry["review"]), (["author-model"], "no_quorum"))
        self.assertIn("egress in the lens prompt", entry["why"])

    def test_a_lens_input_bigger_than_its_window_is_no_data_without_a_call(self):
        self.tree([{"id": "L1"}])
        self.diff = "+X = '" + "x" * 120000 + "'\n"
        svc = FakeService([ANSWER])
        self.go(svc, "run", REF)
        self.assertEqual((svc.models, self.state()["log"][-1]["review"]), (["author-model"], "no_quorum"))

    def test_the_lens_prompt_has_the_contract_and_not_the_context_files(self):
        self.write("pkg/a.py", "A = 1\nCONTEXT_ONLY_MARK = 2\n")
        self.commit("mark")
        subprocess.run(["git", "-C", self.repo, "branch", "-q", "-f", BRANCH, "main"], check=True)
        self.tree([{"id": "L1"}])
        prompts = []
        svc = FakeService([ANSWER])
        real = svc.chat_stream

        def keep(model, messages, options, timeout_s, think=True, **kw):
            prompts.append((model, messages[-1]["content"]))
            return real(model, messages, options, timeout_s, think, **kw)
        svc.chat_stream = keep
        self.go(svc, "run", REF)
        lens = [p for m, p in prompts if m != "author-model"]
        self.assertEqual(len(lens), 2)
        self.assertTrue(all("GOAL: Add X." in p and "CONTEXT_ONLY_MARK" not in p for p in lens))
        self.assertIn("CONTEXT_ONLY_MARK", prompts[0][1])

    def test_the_answer_limit_follows_the_size_of_the_leaf_files(self):
        self.write("pkg/x.py", "x = 1\n" * 1000)  # 6000 chars ~ 2200 tokens -> 4 x = 8800
        self.commit("x")
        subprocess.run(["git", "-C", self.repo, "branch", "-q", "-f", BRANCH, "main"], check=True)
        self.tree([{"id": "L1"}, {"id": "L2", "files": ["pkg/new.py"]},
                   {"id": "L3", "files": ["pkg/new3.py"], "max_answer_tokens": 3000}])
        svc = FakeService([ANSWER, ANSWER.replace("pkg/x.py", "pkg/new.py"), ANSWER.replace("pkg/x.py", "pkg/new3.py")])
        self.go(svc, "run", REF)
        self.assertEqual([o["num_predict"] for o in svc.author_options], [8800, 12000, 3000])  # new file: ceiling

    def test_an_answer_cut_by_the_limit_gives_the_next_attempt_the_ceiling(self):
        self.write("pkg/x.py", "x = 1\n")                          # at base: a size, so the floor
        self.commit("x")
        subprocess.run(["git", "-C", self.repo, "branch", "-q", "-f", BRANCH, "main"], check=True)
        self.tree([{"id": "L1"}])
        cut = ("length", "=== FILE: pkg/x.py ===\nx = 1\n")
        svc = FakeService([cut, ANSWER])
        self.go(svc, "run", REF)
        self.go(svc, "run", REF)
        self.assertEqual([o["num_predict"] for o in svc.author_options], [4000, 12000])

    def test_accept_removes_the_leaf_mark_of_a_used_import(self):
        self.tree([{"id": "L1"}])
        marked = "import os  # noqa: F401 — leaf L1\nimport re  # noqa: F401 — leaf L1\nX = os.sep\n"
        self.go(FakeService([f"=== FILE: pkg/x.py ===\n{marked}=== END FILE ===\n"]), "run", REF)
        self.go(FakeService([]), "accept", REF, "L1")
        shown = subprocess.run(["git", "-C", self.repo, "show", f"{BRANCH}:pkg/x.py"], capture_output=True,
                               text=True).stdout
        self.assertEqual(shown, "import os\nimport re  # noqa: F401 — leaf L1\nX = os.sep\n")

    def test_files_bigger_than_the_answer_room_pause_the_leaf(self):
        self.write("pkg/x.py", "x = 1\n" * 6000)
        self.commit("big")
        subprocess.run(["git", "-C", self.repo, "branch", "-q", "-f", BRANCH, "main"], check=True)
        self.tree([{"id": "L1"}])
        svc = FakeService([])
        self.go(svc, "run", REF)
        self.assertEqual((svc.prompts, self.recs()["L1"]["state"]), ([], "paused"))
        self.assertIn("answer room", self.state()["log"][-1]["why"])

    def test_a_machine_without_a_git_identity_commits_as_the_dispatcher(self):
        """B4 of PR #573: the CI runner has no user.name; commit-tree must not fail."""
        self.tree([{"id": "L1"}])
        self.go(FakeService([ANSWER]), "run", REF)
        cfg = os.path.join(self.tmp, "gitconfig")
        with open(cfg, "w") as fh:
            fh.write("[user]\n\tuseConfigOnly = true\n")
        names = ("EMAIL", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL")
        saved = {k: os.environ.pop(k) for k in names if k in os.environ}
        saved_cfg = {k: os.environ.get(k) for k in ("GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM")}
        os.environ.update(GIT_CONFIG_GLOBAL=cfg, GIT_CONFIG_NOSYSTEM="1")
        try:
            rc, out = self.go(FakeService([]), "accept", REF, "L1")
        finally:
            for k, v in saved_cfg.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
            os.environ.update(saved)
        author = subprocess.run(["git", "-C", self.repo, "log", "-1", "--format=%an", BRANCH], capture_output=True,
                                text=True).stdout.strip()
        self.assertEqual((rc, author), (0, "local-leaves"))

    def test_a_manual_run_does_not_take_a_leaf_that_serve_is_sending(self):
        """P5 of PR #573: while serve holds the sender lock, run refuses (rc 3) and calls no model."""
        self.tree([{"id": "L1"}])
        svc = FakeService([ANSWER])
        svc.install(dispatch.owui)
        self.running(dispatch.state.new())
        held = dispatch.sender_lock()
        try:
            rc, _ = self.go(svc, "run", REF, "--max-leaves", "1")
            self.assertEqual((rc, svc.models, self.recs()["L1"]["state"]), (3, [], "running"))
            self.assertEqual(self.go(svc, "serve", "--once")[0], 3)
        finally:
            held.close()
        self.assertEqual(self.go(svc, "run", REF, "--max-leaves", "1")[0], 0)
        self.assertEqual(self.recs()["L1"]["state"], "gate_ok")

    def test_accept_refuses_a_branch_that_is_checked_out_and_keeps_gate_ok(self):
        self.tree([{"id": "L1"}])
        self.go(FakeService([ANSWER]), "run", REF)
        subprocess.run(["git", "-C", self.repo, "worktree", "add", "-q", os.path.join(self.tmp, "wt"), BRANCH],
                       check=True)
        rc, _ = self.go(FakeService([]), "accept", REF, "L1")
        self.assertEqual((rc, self.recs()["L1"]["state"]), (2, "gate_ok"))
        rc, _ = self.go(FakeService([]), "claude-done", REF, "L1")
        self.assertEqual((rc, self.recs()["L1"]["state"]), (0, "accepted"))

    def test_add_refuses_a_second_tree_with_the_same_key(self):
        ref1 = self.tree([{"id": "L1"}], key="T-1", branch="feature/T-1-tree")
        ref2 = self.tree([{"id": "L1"}], key="T-1", branch="feature/T-1-other")
        self.registry([ref1])
        rc, _ = self.go(FakeService([]), "add", ref2)
        self.assertEqual(rc, 2)
        with open(os.path.join(treestate.STATE_ROOT, "registry.json")) as fh:
            self.assertEqual(json.load(fh), [ref1])
        rc, _ = self.go(FakeService([]), "add", ref1)
        self.assertEqual(rc, 0)

    def test_state_of_another_branch_is_refused(self):
        ref1 = self.tree([{"id": "L1"}], key="T-1", branch="feature/T-1-tree")
        self.go(FakeService([ANSWER]), "run", ref1)
        ref2 = self.tree([{"id": "L1"}], key="T-1", branch="feature/T-1-other")
        with self.assertRaises(RuntimeError):
            dispatch.Run(ref2)

    def test_accept_regates_the_leaf_on_the_new_head(self):
        self.tree([{"id": "L1"}, {"id": "L2", "files": ["pkg/y.py"]}])
        svc = FakeService([ANSWER, ANSWER.replace("pkg/x.py", "pkg/y.py")])
        self.go(svc, "run", REF)
        self.assertEqual((self.recs()["L1"]["state"], self.recs()["L2"]["state"]), ("gate_ok", "gate_ok"))
        state_rc, seen = [1], []
        real_gate = dispatch.sandbox.gate

        def fake_gate(dest, cmd, timeout_s=600):
            seen.append(1)
            return state_rc[0], "combined gate log"

        dispatch.sandbox.gate = fake_gate
        try:
            rc, _ = self.go(FakeService([]), "accept", REF, "L1")
            head1 = subprocess.run(["git", "-C", self.repo, "rev-parse", BRANCH], capture_output=True,
                                   text=True).stdout.strip()
            self.assertEqual((rc, seen, self.recs()["L1"]["state"]), (0, [], "accepted"))
            rc, _ = self.go(FakeService([]), "accept", REF, "L2")
            head_after = subprocess.run(["git", "-C", self.repo, "rev-parse", BRANCH], capture_output=True,
                                        text=True).stdout.strip()
            self.assertEqual((rc, len(seen), head_after, self.recs()["L2"]["state"]),
                             (2, 1, head1, "gate_ok"))
            state_rc[0] = 0
            rc, _ = self.go(FakeService([]), "accept", REF, "L2")
            self.assertEqual((rc, self.recs()["L2"]["state"]), (0, "accepted"))
        finally:
            dispatch.sandbox.gate = real_gate

    def test_serve_checks_docker_only_when_a_leaf_is_ready(self):
        self.tree([{"id": "L1"}])
        self.registry([REF])
        self.go(FakeService([ANSWER]), "run", REF)
        self.go(FakeService([]), "accept", REF, "L1")
        calls = []
        dispatch.sandbox.docker_ok = lambda: calls.append("docker") or True
        dispatch.sandbox.ensure_image = lambda: calls.append("image")
        svc = FakeService([])
        rc, _ = self.go(svc, "serve", "--once")
        self.assertEqual((rc, calls, svc.models), (0, [], []))
        ref2 = self.tree([{"id": "L1"}], key="T-2", branch="feature/T-2-tree")
        self.registry([ref2])
        rc, _ = self.go(FakeService([ANSWER]), "serve", "--once")
        self.assertEqual((rc, calls), (0, ["docker", "image"]))

    def test_caffeinate_lives_only_during_an_attempt(self):
        self.tree([{"id": "L1"}])
        marker = os.path.join(self.tmp, "caf.pid")
        code = f"import os,time; open({marker!r},'w').write(str(os.getpid())); time.sleep(60)"
        saved = dispatch.CAFFEINATE
        dispatch.CAFFEINATE = [sys.executable, "-c", code]
        alive, svc = [], FakeService([ANSWER])
        real = svc.chat_stream

        def chat(model, messages, options, timeout_s, think=True, **kw):
            if model == "author-model":
                for _ in range(100):
                    if os.path.exists(marker) and os.path.getsize(marker):
                        break
                    time.sleep(0.02)
                pid = int(open(marker).read())
                os.kill(pid, 0)
                alive.append(pid)
            return real(model, messages, options, timeout_s, think, **kw)

        svc.chat_stream = chat
        try:
            rc, _ = self.go(svc, "run", REF)
        finally:
            dispatch.CAFFEINATE = saved
        self.assertEqual((rc, len(alive)), (0, 1))
        time.sleep(0.2)
        with self.assertRaises(ProcessLookupError):
            os.kill(alive[0], 0)


if __name__ == '__main__':
    unittest.main()
