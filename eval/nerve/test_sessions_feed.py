"""OPS-107: the sessions snapshot for the /queue section «Сессии». Rows of lineage_reap.scan are fakes; session files,
context budget files, transcripts and subagent files are written to a temp home. sources.run is a fake (no curl).

Run: python3 -I -m unittest discover -s eval/nerve -p 'test_sessions_feed.py'
"""
import copy
import json
import os
import sys
import tempfile
import unittest
from datetime import timedelta
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается
import sessions_feed as F  # noqa: E402
import sources  # noqa: E402
from journal import DIGEST, Journal, read_from  # noqa: E402
from test_nerve import CFG, FakeCtx  # noqa: E402

NOW = 1_796_300_000
HR, TB = "/x/HR_Helper-v2", "/x/tAIBE"
ROOTS = [("hr-helper", HR), ("taibe", TB)]
ORDER = ["coord", "release", "backend", "frontend", "plan", "boards"]
SID = "0123abcd-0000-4000-8000-0000000000{:02d}"


def row(pid, role, line, status="idle", product="", cwd=TB, name=None, ack=""):
    return {"pid": pid, "role": role, "line": line, "status": status, "product": product, "cwd": cwd,
            "name": name if name is not None else f"{product or 'hr-helper'}-{role or 'session'}-{pid}", "ack": ack}


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = tmp.name
        self.dirs = {k: os.path.join(self.home, k) for k in ("sessions", "budget", "projects")}
        for d in self.dirs.values():
            os.makedirs(os.path.join(d, "sessions") if d.endswith("budget") else d, exist_ok=True)
        F._CTX.clear()
        self.addCleanup(F._CTX.clear)

    def meta(self, pid, start=NOW - 3600, last=NOW - 600):
        with open(os.path.join(self.dirs["sessions"], f"{pid}.json"), "w", encoding="utf-8") as f:
            json.dump({"pid": pid, "sessionId": SID.format(pid), "startedAt": start * 1000,
                       "statusUpdatedAt": last * 1000, "updatedAt": last * 1000}, f)

    def budget(self, pid, s, ts=NOW):
        with open(os.path.join(self.dirs["budget"], "sessions", SID.format(pid) + ".json"), "w", encoding="utf-8") as f:
            json.dump({"s": s, "ts": ts}, f)

    def project(self, cwd):
        d = os.path.join(self.dirs["projects"], cwd.replace("/", "-").replace("_", "-"))
        os.makedirs(d, exist_ok=True)
        return d

    def transcript(self, pid, cwd, u, mtime=NOW):
        path = os.path.join(self.project(cwd), SID.format(pid) + ".jsonl")
        usage = {"input_tokens": u, "output_tokens": 0}
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps({"type": "user", "message": {"content": "секретный промпт"}}) + "\n")
            f.write(json.dumps({"type": "assistant", "uuid": "a1", "message": {"model": "claude-x", "usage": usage}})
                    + "\n")
        os.utime(path, (mtime, mtime))
        return path

    def subagent(self, pid, cwd, n, age):
        d = os.path.join(self.project(cwd), SID.format(pid), "subagents")
        os.makedirs(d, exist_ok=True)
        path = os.path.join(d, f"agent-{n}.jsonl")
        open(path, "w").close()
        os.utime(path, (NOW - age, NOW - age))

    def build(self, rows, cards=None, keep=None, now=NOW):
        with mock.patch.dict(os.environ, {"CTX_BUDGET_DIR": self.dirs["budget"]}):
            return F.build(rows, ROOTS, "hr-helper", ORDER, self.dirs, cards or {}, {} if keep is None else keep, now)


class CardTest(unittest.TestCase):
    def test_the_card_of_a_task_text(self):
        for text, want in (("card SE-219 (high, igy…): fix. Your #229 #308 carries come first", "SE-219"),
                           ("carry ask #209 2ffb08b3 (TB-123; base merge)", "TB-123"),
                           ("#574 new head 1bd948577aff: re-check B5", "#574"),
                           ("UTF-8 and GHSA-1234 only; AC-3 holds", ""),
                           ("UTF-8 text, then OPS-107 lens", "OPS-107"),
                           ("after SE-219 PR B: take OPS-107 (card b9xm…), карточка OPS-107", "OPS-107"),
                           ("x-SE-1 and sha 1bd948577 and #1", ""), (None, ""), ("", "")):
            with self.subTest(text):
                self.assertEqual(F.card_of(text), want)


class BuildTest(Base):
    def test_roles_by_team_order_and_owner_sessions_by_name_or_folder(self):
        for pid in (1, 2, 3, 4, 5):
            self.meta(pid)
        rows = [row(1, "boards", "r.zsc6", "busy", "taibe"), row(2, "coord", "r.qiuf", product="taibe"),
                row(3, "coord", "r.nrn9", cwd=HR),
                row(4, None, "r.s5fk", "shell", cwd=TB, name="hr-helper-session-s5fk"),
                row(5, None, None, cwd=TB, name="Мой чат!")]
        snap = self.build(rows)
        hr, tb = snap["products"]
        self.assertEqual((hr["slug"], [r["role"] for r in hr["roles"]]), ("hr-helper", ["coord"]))
        self.assertEqual([r["role"] for r in tb["roles"]], ["coord", "boards"], "coord first, then the team order")
        self.assertEqual([s["name"] for s in hr["other"]], ["hr-helper-session-s5fk"], "the name prefix wins")
        self.assertEqual([(s["name"], s["line"]) for s in tb["other"]], [("", "")], "a free name is dropped")
        boards = tb["roles"][1]["chain"][0]
        self.assertEqual((boards["status"], boards["t0"], boards["t1"]), ("busy", NOW - 3600, None))
        self.assertEqual(tb["roles"][0]["chain"][0]["t1"], NOW - 600, "idle since")

    def test_context_from_the_hook_record_or_the_transcript_tail(self):
        for pid in (1, 2, 3, 4):
            self.meta(pid)
        self.budget(1, 0.42)
        self.transcript(1, TB, 900_000, mtime=NOW - 30)        # the record is fresh: it wins
        self.budget(2, 0.10, ts=NOW - 3600)
        path = self.transcript(2, TB, 100_000, mtime=NOW)      # the record is old: the tail
        rows = [row(p, r, f"r.{r[:4]}", product="taibe") for p, r in ((1, "coord"), (2, "boards"), (3, "release"))]
        got = {r["role"]: r["chain"][0]["ctx"] for r in self.build(rows)["products"][1]["roles"]}
        self.assertEqual(got["coord"], 0.42)
        self.assertGreater(got["boards"], 0.1)
        self.assertLess(got["boards"], 1)
        self.assertIsNone(got["release"], "no record and no transcript")
        with mock.patch.object(F, "_measure", side_effect=AssertionError("tail read again")):
            self.build(rows)                                    # the same mtime: from the cache
        os.utime(path, (NOW + 60, NOW + 60))
        with mock.patch.object(F, "_measure", return_value=0.5) as m:
            got = {r["role"]: r["chain"][0]["ctx"] for r in self.build(rows)["products"][1]["roles"]}
            self.assertEqual(got["boards"], 0.5)
        self.assertEqual(m.call_count, 1)
        self.build(rows[:1])
        self.assertNotIn(path, F._CTX, "a gone session leaves the cache")

    def test_subagents_count_only_fresh_transcripts(self):
        self.meta(1)
        for n, age in ((1, 10), (2, 100), (3, 600)):
            self.subagent(1, TB, n, age)
        snap = self.build([row(1, "boards", "r.zsc6", "busy", "taibe")])
        self.assertEqual(snap["products"][1]["roles"][0]["chain"][0]["sub"], 2)

    def test_card_and_no_free_text_in_the_snapshot(self):
        self.meta(1)
        self.transcript(1, TB, 50_000)
        snap = self.build([row(1, "boards", "r.zsc6", "busy", "taibe")], cards={"taibe": {"boards": ["OPS-107", NOW]}})
        self.assertEqual(snap["products"][1]["roles"][0]["card"], "OPS-107")
        text = json.dumps(snap, ensure_ascii=False)
        for leak in ("секретный", "/x/tAIBE", SID.format(1), "claude-x"):
            self.assertNotIn(leak, text)


class ChainTest(Base):
    def test_a_hand_off_between_neighbours_then_the_closed_predecessor(self):
        self.meta(1, start=NOW - 7200)
        self.meta(2, start=NOW - 300)
        self.budget(1, 0.9)
        keep = {}
        pred, succ = row(1, "coord", "r.qiuf", product="taibe"), row(2, "coord", "r.qiuf.k2", "busy", "taibe")
        role = self.build([pred, succ], keep=keep)["products"][1]["roles"][0]
        self.assertEqual([s["line"] for s in role["chain"]], ["r.qiuf", "r.qiuf.k2"])
        self.assertEqual(role["hand"], [{"at": NOW - 300, "why": "ctx", "ack": "wait"}])
        pred["ack"] = "ack"
        self.assertEqual(self.build([pred, succ], keep=keep)["products"][1]["roles"][0]["hand"][0]["ack"], "ack")
        role = self.build([succ], keep=keep, now=NOW + 60)["products"][1]["roles"][0]
        self.assertEqual([(s["line"], s["end"]) for s in role["chain"]], [("r.qiuf", NOW + 60), ("r.qiuf.k2", None)])
        self.assertEqual(role["hand"], [{"at": NOW - 300, "why": "ctx", "ack": "gone"}])
        later = NOW + F.END_KEEP_S + 61
        self.assertEqual([s["line"] for s in self.build([succ], keep=keep, now=later)["products"][1]["roles"][0]
                          ["chain"]], ["r.qiuf.k2"], "the closed one is kept END_KEEP_S")

    def test_a_closed_session_without_a_successor_leaves_the_chain(self):
        self.meta(1)
        self.meta(2)
        keep = {}
        self.build([row(1, "coord", "r.qiuf", product="taibe"), row(2, "boards", "r.zsc6", product="taibe")], keep=keep)
        snap = self.build([row(2, "boards", "r.zsc6", product="taibe")], keep=keep)
        self.assertEqual([r["role"] for r in snap["products"][1]["roles"]], ["boards"])
        self.assertNotIn("taibe|coord", keep)


class CardsTest(unittest.TestCase):
    def test_last_card_per_role_and_the_offset(self):
        with tempfile.TemporaryDirectory() as d:
            j = Journal(os.path.join(d, "j.jsonl"))
            j.emit("a", "assign", "nervous", ["boards"], "card SE-219 (high): fix", "manual")
            j.emit("b", "lens", "nervous", ["boards", "release"], "#574 new head: re-check", "manual")
            j.emit("c", "report", "nervous", ["coord"], "OPS-1 done", "manual")
            st = {}
            cards = F.read_cards({"taibe": j.path}, st)
            self.assertEqual({r: c[0] for r, c in cards["taibe"].items()}, {"boards": "#574", "release": "#574"})
            j.emit("d", "assign", "nervous", ["boards"], "take OPS-107", "manual")
            self.assertEqual(F.read_cards({"taibe": j.path}, st)["taibe"]["boards"][0], "OPS-107")
            st["off"]["taibe"] = 10 ** 9                       # the journal was cut: read the tail again
            self.assertEqual(F.read_cards({"taibe": j.path}, st)["taibe"]["boards"][0], "OPS-107")


class FakeCurl:
    """sources.run for curl: records (cmd, stdin, body); the console takes the products of the body unless refused."""

    def __init__(self, code=0, refuse=()):
        self.code, self.refuse, self.calls = code, set(refuse), []

    def __call__(self, cmd, stdin=None, timeout=30):  # noqa: ARG002 — signature of sources.run
        body = cmd[cmd.index("--data-binary") + 1]
        with open(body[1:], encoding="utf-8") as f:
            data = json.load(f)
        self.calls.append((list(cmd), stdin, data))
        if self.code:
            return self.code, "", "curl: (22) 503"
        took = [p["slug"] for p in data["products"] if p["slug"] not in self.refuse]
        return 0, json.dumps({"at": "2026-12-03T00:00:00Z", "products": took}), ""


class PublishTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for d in ("hr", "tb"):
            os.makedirs(os.path.join(tmp.name, d))
        self.ctx = FakeCtx(os.path.join(tmp.name, "hr"))
        self.ctx.state_dir = os.path.join(tmp.name, "hr")
        self.ctx.cfg = copy.deepcopy(CFG)
        self.ctx.oq_token = lambda: "tok-hr"
        peer = FakeCtx(os.path.join(tmp.name, "tb"))
        peer.state_dir = os.path.join(tmp.name, "tb")
        peer.cfg = copy.deepcopy(CFG)
        peer.cfg["queue"]["url"] = "https://tb.example/"
        peer.oq_token = lambda: "tok-tb"
        self.ctx.peers = {"taibe": peer}
        self.rows = [row(1, "boards", "r.zsc6", "busy", "taibe")]
        self.wt = {"count": 3}
        stub = mock.Mock(LIMIT=10)
        stub.count.side_effect = lambda repo: self.wt["count"]
        patcher = mock.patch.object(F, "_wt_gc", lambda: stub)
        patcher.start()
        self.addCleanup(patcher.stop)
        F._WT_CACHE.clear()
        self.addCleanup(F._WT_CACHE.clear)

    def scan(self):
        return list(self.rows), ROOTS, "hr-helper", ORDER

    def publish(self, curl, now):
        with mock.patch.object(sources, "run", curl):
            return F.publish(self.ctx, scan=self.scan, now=now)

    def test_a_put_per_product_with_its_own_token_on_change_or_heartbeat(self):
        curl = FakeCurl()
        self.assertEqual(self.publish(curl, NOW), ["hr-helper", "taibe"])
        (hr_cmd, hr_in, hr), (tb_cmd, tb_in, tb) = curl.calls
        self.assertEqual(hr_cmd[-1], CFG["queue"]["url"].rstrip("/") + "/api/oq/v1/sessions")
        self.assertEqual(tb_cmd[-1], "https://tb.example/api/oq/v1/sessions")
        self.assertEqual((hr_in, tb_in), ("Authorization: Bearer tok-hr\n", "Authorization: Bearer tok-tb\n"))
        self.assertNotIn("tok-", " ".join(hr_cmd + tb_cmd), "the token goes on stdin, not in argv")
        self.assertEqual(hr["products"], [{"slug": "hr-helper", "roles": [], "other": [],
                                           "stats": {"wt": 3, "wtLimit": 10, "prs": None, "prsAt": None}}],
                         "empty: Mac is online")
        self.assertEqual([r["role"] for r in tb["products"][0]["roles"]], ["boards"])
        for c in (self.ctx, self.ctx.peers["taibe"]):
            self.assertNotIn("sessions-feed.json", os.listdir(c.state_dir), "the payload file is removed")
        self.assertEqual(self.publish(curl, NOW + 60), [], "unchanged within the heartbeat")
        self.assertEqual(self.publish(curl, NOW + F.HEARTBEAT_S), ["hr-helper", "taibe"], "heartbeat")
        self.rows[0]["status"] = "idle"
        self.assertEqual(self.publish(curl, NOW + F.HEARTBEAT_S + 60), ["taibe"], "only the changed product")
        self.assertEqual(len(curl.calls), 5)

    def test_open_worktrees_and_prs_per_product_go_with_the_slice(self):
        """OPS-129: счёт worktree и открытых PR — у каждого продукта свой; смена числа — повод отметиться сразу."""
        self.ctx.peers["taibe"].state["github"] = {"prs": {}, "open": {"n": 41, "at": NOW - 30}}
        curl = FakeCurl()
        self.publish(curl, NOW)
        (_, _, hr), (_, _, tb) = curl.calls
        self.assertEqual(hr["products"][0]["stats"], {"wt": 3, "wtLimit": 10, "prs": None, "prsAt": None})
        at = (NOW - 30) // F.STAT_AT_S * F.STAT_AT_S
        self.assertEqual(tb["products"][0]["stats"], {"wt": 3, "wtLimit": 10, "prs": 41, "prsAt": at})
        self.ctx.peers["taibe"].state["github"]["open"]["at"] = NOW + 30   # следующий проход GitHub того же окна
        self.wt["count"] = 4
        self.assertEqual(self.publish(curl, NOW + 60), [], "the worktree count is cached, the PR time is rounded")
        self.assertEqual(self.publish(curl, NOW + F.WT_TTL_S), ["hr-helper", "taibe"], "the new count after the cache")
        self.assertEqual(curl.calls[-1][2]["products"][0]["stats"]["wt"], 4)

    def test_stats_without_git_or_a_github_pass_are_null_and_the_feed_still_goes(self):
        broken = mock.Mock(LIMIT=10)
        broken.count.side_effect = RuntimeError("git worktree list failed")
        with mock.patch.object(F, "_wt_gc", lambda: broken):
            self.assertEqual(F.dev_stats(self.ctx, NOW), {"wt": None, "wtLimit": 10, "prs": None, "prsAt": None})
        self.ctx.state["github"] = {"open": {"n": "41", "at": NOW}}
        self.assertEqual(F.dev_stats(self.ctx, NOW)["prs"], None, "not an int: null, the strict schema would refuse it")

    def test_a_failed_put_raises_after_the_others_and_is_retried_next_pass(self):
        with self.assertRaisesRegex(RuntimeError, "hr-helper: PUT /api/oq/v1/sessions: curl: \\(22\\) 503"):
            self.publish(FakeCurl(22), NOW)
        self.assertEqual(self.publish(FakeCurl(), NOW + 60), ["hr-helper", "taibe"])
        with self.assertRaisesRegex(RuntimeError, "taibe: .*не приняла taibe"):
            self.publish(FakeCurl(refuse={"taibe"}), NOW + 60 + F.HEARTBEAT_S)
        self.assertEqual(self.publish(FakeCurl(), NOW + 120 + F.HEARTBEAT_S), ["taibe"], "the refused one again")

    def test_repeated_failures_back_off_to_half_an_hour_and_a_success_resets(self):
        """Консоль без маршрута (401 с 03.12): не PUT каждые 60 с, а пауза 60 → 120 → 240 … ≤ RETRY_MAX_S."""
        down, t, gaps = FakeCurl(22), NOW, []
        for _ in range(8):
            with self.assertRaises(RuntimeError):
                self.publish(down, t)
            retry = self.ctx.state["sessions_feed"]["sent"]["hr-helper"]["retry_at"]
            gaps.append(retry - t)
            self.assertEqual(self.publish(down, retry - 1), [], "no PUT before the pause ends")
            t = retry
        self.assertEqual(gaps, [60, 120, 240, 480, 960, 1800, 1800, 1800])
        self.assertEqual(len(down.calls), 16, "2 products x 8 attempts, none in the pauses")
        self.assertEqual(self.publish(FakeCurl(), t), ["hr-helper", "taibe"])
        with self.assertRaises(RuntimeError):
            self.publish(FakeCurl(22), t + F.HEARTBEAT_S)
        self.assertEqual(self.ctx.state["sessions_feed"]["sent"]["taibe"]["retry_at"], t + F.HEARTBEAT_S + 60,
                         "a success resets the pause")

    def test_poll_system_reports_a_feed_failure_once_a_day_and_goes_on(self):
        self.ctx.deliver = True
        self.ctx.cfg["system"].update(hub_health="http://h/health", serena_mcp=[], launch_agents=[])
        with mock.patch.object(sources.shutil, "which", return_value=None), \
                mock.patch.object(sources, "_http_code", return_value="200"), \
                mock.patch.object(sources.hub_probe, "poll"), \
                mock.patch.object(F, "publish", side_effect=OSError("no ps")) as pub:
            for _ in range(2):
                sources.poll_system(self.ctx)
                self.ctx.now += timedelta(minutes=1)
        self.assertEqual(pub.call_count, 2)
        errs = [r for r in read_from(self.ctx.journal.path, 0)[0] if r["kind"] == "nerve.error"]
        self.assertEqual([(r["class"], r["to"], r["text"]) for r in errs],
                         [(DIGEST, ["release"], "снимок сессий для /queue не отправлен: OSError: no ps")])


if __name__ == "__main__":
    unittest.main()
