#!/usr/bin/env python3
"""Тесты code mode C-1 (SE-159), C-2 (SE-160), C-3 (SE-161) и C-4 (SE-162, спека `docs/specs/code-mode.md`): AC-1
(`pr`), AC-2 (`inbox`), AC-3 (`brief`), AC-4 (net, gh, `mem` только чтение, R-3), AC-5 (R-7), AC-7. Без сети:
подменённые opener, runner и transport, HTTP-сервер на 127.0.0.1 для переадресации, 503 и тайм-аута; `mem` —
база-фикстура с FTS5."""
import contextlib
import http.client
import http.server
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cm  # noqa: E402
from clean_env import clean_env  # noqa: E402
from codemode import NotAllowed, SourceDown, board, brief, free, gh, keys, mem, net, out, pr, queue  # noqa: E402


def setUpModule():
    # SE-132: продукт и линия живой сессии роли не меняют проверки (TAIBE_PRODUCT иначе задаёт продукт по умолчанию)
    patch = mock.patch.dict(os.environ, clean_env(), clear=True)
    patch.start()
    unittest.addModuleCleanup(patch.stop)

HEAD = "d840d5d81b22a3423235b420c79d4b3c555a0119"
OLD = "5a1c5cffa0000000000000000000000000000000"
TEAM = ("coord", "plan", "frontend", "backend", "release", "boards")
LENSES = [["бэкенд", "backend"], ["backend", "backend"], ["контрол", "release"]]
TOKEN = "s3cr3t-token-value"
NOW = datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)
CREATED = int(datetime(2026, 12, 15, tzinfo=timezone.utc).timestamp() * 1000)   # эпоха, мс (parseDoc)


class FakeOpener:
    def __init__(self, body=b'{"ok": true}'):
        self.body, self.reqs = body, []

    def open(self, req, timeout):
        self.reqs.append((req, timeout))
        return contextlib.closing(io.BytesIO(self.body))


class Net(unittest.TestCase):
    HOSTS = {"d4dev.admin.hrhelper.space", "ops.admin.hrhelper.space"}

    def test_get_sends_only_get_with_session_header(self):
        o = FakeOpener()
        got = net.get("https://d4dev.admin.hrhelper.space/api/x", source="board", session="r.8q28", token=TOKEN,
                      hosts=self.HOSTS, opener=o)
        req, timeout = o.reqs[0]
        self.assertEqual(got, {"ok": True})
        self.assertEqual((req.get_method(), req.data, timeout), ("GET", None, 2.0))
        self.assertEqual(req.get_header("X-t-boards-session"), "r.8q28")
        self.assertEqual(req.get_header("Authorization"), f"Bearer {TOKEN}")

    def test_method_is_not_a_parameter(self):
        with self.assertRaises(TypeError):
            net.get("https://d4dev.admin.hrhelper.space/", source="board", method="POST", hosts=self.HOSTS)
        with self.assertRaises(TypeError):
            net.get("https://d4dev.admin.hrhelper.space/", source="board", data=b"x", hosts=self.HOSTS)

    def test_hosts_and_schemes(self):
        for ok in ("https://d4dev.admin.hrhelper.space/a", "https://ops.admin.hrhelper.space/api/oq/v1/db/work",
                   "http://127.0.0.1:3050/x", "https://127.0.0.1/x"):
            net.check_url(ok, self.HOSTS)
        for bad in ("https://evil.example/x", "http://d4dev.admin.hrhelper.space/a", "ftp://127.0.0.1/x",
                    "https://d4dev.admin.hrhelper.space@evil.example/", "https://u:p@d4dev.admin.hrhelper.space/",
                    "http://localhost:3050/x"):
            with self.subTest(bad=bad), self.assertRaises(NotAllowed):
                net.check_url(bad, self.HOSTS)

    def test_allowed_hosts_from_env_and_instances(self):
        hosts = net.allowed_hosts(env={"T_BOARDS_URL": "https://boards.example"})
        self.assertIn("boards.example", hosts)
        self.assertNotIn("d4dev.admin.hrhelper.space", hosts)
        with open(os.path.join(net.ROOT, "instances", "_shared.json"), encoding="utf-8") as f:
            shared = json.load(f)
        want = {net.urllib.parse.urlsplit(shared[k]["url"]).hostname for k in ("boards", "queue")}
        self.assertEqual(net.allowed_hosts(env={}), want)   # без T_BOARDS_URL — boards.url и queue.url
        with tempfile.TemporaryDirectory() as root:   # другой инстанс: хосты — из его instances/, не из кода
            os.mkdir(os.path.join(root, "instances"))
            self.assertEqual(net.allowed_hosts(root, env={}), set())
            with open(os.path.join(root, "instances", "_shared.json"), "w", encoding="utf-8") as f:
                json.dump({"boards": {"url": "https://b.other"}, "queue": {"url": 5}}, f)
            self.assertEqual(net.allowed_hosts(root, env={}), {"b.other"})

    def test_bad_session_label_is_caller_error(self):
        for label in ("", "a" * 81, "роль\n6", "x;y"):
            with self.subTest(label=label), self.assertRaises(ValueError):
                net.get("http://127.0.0.1:1/", source="board", session=label, opener=FakeOpener())
        self.assertTrue(net.session_ok("successor bb · роль 6"[:10]))

    def test_http_protocol_error_is_source_failure(self):
        class Broken:
            def __init__(self, exc):
                self.exc = exc

            def open(self, req, timeout):
                raise self.exc
        for exc, name in ((http.client.IncompleteRead(b"x"), "IncompleteRead"),
                          (http.client.BadStatusLine("x"), "BadStatusLine")):
            with self.subTest(name=name), self.assertRaises(SourceDown) as e:
                net.get("http://127.0.0.1:1/", source="queue", opener=Broken(exc))
            self.assertEqual(str(e.exception), f"queue: недоступно (нет связи ({name}))")

    def test_not_json_and_too_big(self):
        with self.assertRaises(SourceDown) as e:
            net.get("http://127.0.0.1:1/", source="queue", opener=FakeOpener(b"<html>"))
        self.assertEqual(str(e.exception), "queue: недоступно (ответ не JSON)")
        with mock.patch.object(net, "MAX_BYTES", 4), self.assertRaises(SourceDown):
            net.get("http://127.0.0.1:1/", source="queue", opener=FakeOpener(b'"12345"'))


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        path = self.path.split("?", 1)[0]
        body, code = b'{"ok": 1}', 200
        if path == "/slow":
            time.sleep(0.6)
        elif path.endswith("/work-state"):   # лес доски: список work state сессий
            body = json.dumps([{"actorName": "r.8q28", "actorKind": "agent", "step": "SE-161 тесты", "branch": "",
                                "waiting": "", "updatedAt": "2026-12-20T10:00:00Z",
                                "taskId": "ca65jtqfzgnm9g9ocprvj2ju", "number": 161, "title": "code mode: brief",
                                "projectId": "p", "projectName": "SE"}]).encode()
        else:
            code = {"/redirect": 302, "/down": 503, "/auth": 401}.get(path, 200)
        self.send_response(code)
        if code == 302:
            self.send_header("Location", "https://evil.example/")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


class LocalServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def down(self, path, **kw):
        with self.assertRaises(SourceDown) as e:
            net.get(self.base + path, source="board", hosts=set(), **kw)
        return str(e.exception)

    def test_ok(self):
        self.assertEqual(net.get(self.base + "/", source="board", hosts=set()), {"ok": 1})

    def test_redirect_is_not_followed(self):
        self.assertEqual(self.down("/redirect"), "board: недоступно (HTTP 302)")

    def test_503_and_401_one_line_without_token(self):
        self.assertEqual(self.down("/down"), "board: недоступно (HTTP 503)")
        msg = self.down("/auth?key=" + TOKEN, token=TOKEN)
        self.assertEqual(msg, "board: недоступно (HTTP 401)")
        self.assertNotIn(TOKEN, msg)

    def test_timeout(self):
        self.assertEqual(self.down("/slow", timeout=0.2), "board: недоступно (тайм-аут 0.2 с)")

    def test_no_listener(self):
        with self.assertRaises(SourceDown) as e:
            net.get("http://127.0.0.1:9/", source="board", hosts=set(), timeout=0.5)   # порт discard: никто не слушает
        self.assertTrue(str(e.exception).startswith("board: недоступно (нет связи"), str(e.exception))

    def test_board_work_state_over_http(self):
        with mock.patch.dict(os.environ, {"T_BOARDS_URL": self.base}):
            rows = board.work_state(session="r.8q28", token=TOKEN, workspace_id="ws")
        self.assertEqual((rows[0]["actorName"], rows[0]["number"]), ("r.8q28", 161))


class Gh(unittest.TestCase):
    def test_refused(self):
        for args in (["pr", "merge", "1"], ["pr", "comment", "1", "-b", "x"], ["api", "-X", "POST", "repos/o/r"],
                     ["api", "--method", "PATCH", "repos/o/r"], ["api", "repos/o/r/issues", "-f", "k=v"],
                     ["api", "--input", "f.json", "repos/o/r"], ["api", "-XPOST", "repos/o/r"],
                     ["api", "--method=POST", "repos/o/r"], ["api", "repos/o/r", "-F", "k=v"],
                     ["api", "repos/o/r", "--raw-field", "k=v"], ["api", "repos/o/r", "-fk=v"], ["api", "graphql"],
                     ["api", "/graphql?x=1"], ["api", "repos/o/r", "-H", "X-HTTP-Method-Override: POST"],
                     ["api", "https://evil.example/x"], ["api", "repos/o/r", "--", "-X"], ["pr", "view", "1", "--web"],
                     ["pr", "checks", "1", "--watch"], ["run", "rerun", "1"], ["workflow", "run", "x"], ["api"], [],
                     ["api", "repos/a", "repos/b"], ["pr", "view", "474", "-cw"], ["run", "view", "1", "-vw"],
                     ["pr", "view", "1", "-w=true"]):
            with self.subTest(args=args), self.assertRaises(NotAllowed):
                gh.check(args)

    def test_reads_pass(self):
        for args in (["pr", "view", "1", "--repo", "o/r", "--json", "headRefOid"], ["pr", "checks", "1"],
                     ["pr", "list", "--state", "open"], ["run", "list", "-L", "5"], ["run", "view", "9", "--log"],
                     ["api", "repos/o/r/pulls?per_page=1", "--paginate", "-q", ".[].number"],
                     ["api", "-H", "Accept: application/vnd.github+json", "repos/o/r"],
                     ["api", "repos/o/r", "--jq=.x"], ["pr", "view", "1", "-c"], ["run", "view", "1", "-v"]):
            with self.subTest(args=args):
                gh.check(args)

    def test_refused_before_start(self):
        runner = mock.Mock()
        with self.assertRaises(NotAllowed):
            gh.run(["pr", "merge", "1"], runner=runner)
        runner.assert_not_called()

    def test_run_parses_json_and_reports_failures(self):
        ok = mock.Mock(return_value=subprocess.CompletedProcess([], 0, '{"a": 1}', ""))
        self.assertEqual(gh.run(["pr", "view", "1", "--json", "a"], runner=ok), {"a": 1})
        self.assertEqual(ok.call_args.kwargs["timeout"], 2.0)
        self.assertEqual(ok.call_args.kwargs["env"]["GH_PROMPT_DISABLED"], "1")
        text = mock.Mock(return_value=subprocess.CompletedProcess([], 0, "1\n2\n", ""))
        self.assertEqual(gh.run(["api", "repos/o/r", "-q", ".x"], runner=text), "1\n2\n")
        cases = {
            "gh: недоступно (тайм-аут 2 с)": mock.Mock(side_effect=subprocess.TimeoutExpired("gh", 2)),
            "gh: недоступно (HTTP 503: Service Unavailable)": mock.Mock(
                return_value=subprocess.CompletedProcess([], 1, "", "\nHTTP 503: Service Unavailable\nmore")),
            "gh: недоступно (код 4)": mock.Mock(return_value=subprocess.CompletedProcess([], 4, "", "")),
            "gh: недоступно (ответ не JSON)": mock.Mock(return_value=subprocess.CompletedProcess([], 0, "<x>", "")),
            "gh: недоступно (нет команды gh)": mock.Mock(side_effect=FileNotFoundError("gh")),
            "gh: недоступно (не запускается: PermissionError)": mock.Mock(side_effect=PermissionError(13, "x")),
        }
        for want, runner in cases.items():
            with self.subTest(want=want), self.assertRaises(SourceDown) as e:
                gh.run(["pr", "view", "1", "--json", "a"], runner=runner)
            self.assertEqual(str(e.exception), want)


class Cap(unittest.TestCase):
    def test_short_text_unchanged(self):
        self.assertEqual(out.cap("строка\nещё"), "строка\nещё")

    def test_cut_on_line_boundary_keeps_cyrillic(self):
        lines = [f"строка {i}: вердикт линзы — approve на голове" for i in range(60)]
        got = out.cap("\n".join(lines))
        self.assertLessEqual(len(got), out.RECIPE_LIMIT)
        body, label = got.rsplit("\n", 1)
        kept = body.split("\n")
        self.assertEqual(kept, lines[:len(kept)])   # только целые строки
        self.assertEqual(label, f"…+{60 - len(kept)} строк: `--json > файл`")
        got.encode("utf-8").decode("utf-8")

    def test_long_first_line_and_free_limit(self):
        got = out.cap("я" * 5000 + "\nb")
        self.assertLessEqual(len(got), out.RECIPE_LIMIT)
        self.assertTrue(got.endswith("…+1 строк: `--json > файл`"))
        free = out.cap("ж\n" * 3000, out.FREE_LIMIT)
        self.assertLessEqual(len(free), out.FREE_LIMIT)
        self.assertGreater(len(free), out.RECIPE_LIMIT)

    def test_trailing_newline_not_a_dropped_line(self):   # хвостовой «\n» — не строка, +1 не появляется
        lines = [f"строка {i} — вердикт линзы" for i in range(40)]
        got = out.cap("\n".join(lines) + "\n")
        body, label = got.rsplit("\n", 1)
        kept = body.split("\n")
        self.assertEqual(kept, lines[:len(kept)])
        self.assertEqual(label, f"…+{40 - len(kept)} строк: `--json > файл`")

    def test_single_long_line_counts_chars(self):   # одна строка длиннее потолка: символы, не «+0 строк»
        got = out.cap("я" * 5000)
        self.assertLessEqual(len(got), out.RECIPE_LIMIT)
        body, label = got.rsplit("\n", 1)
        self.assertEqual(body, "я" * len(body))
        self.assertEqual(label, f"…+{5000 - len(body)} симв.: `--json > файл`")


class Keys(unittest.TestCase):
    def test_env_first_then_secret_cmd(self):
        runner = mock.Mock()
        self.assertEqual(keys.token("OQ_TOKEN", env={"OQ_TOKEN": " t1 \n"}, runner=runner), "t1")
        runner.assert_not_called()
        runner = mock.Mock(return_value=subprocess.CompletedProcess([], 0, "t2\n", ""))
        self.assertEqual(keys.token("T_BOARDS_API_KEY", env={}, runner=runner), "t2")
        self.assertEqual(runner.call_args.args[0][-1], "T_BOARDS_API_KEY")
        runner = mock.Mock(return_value=subprocess.CompletedProcess([], 1, "", ""))
        self.assertIsNone(keys.token("NOPE", env={}, runner=runner))


def comment(body):
    return {"body": body, "author": {"login": "agolubenk"}}


def fixture(**kw):
    d = {"number": 457, "title": "fix(spawn): SE-155 — release после «ВКЛ» становится Контролем", "state": "OPEN",
         "isDraft": False, "headRefOid": HEAD, "baseRefName": "board-agents", "mergeable": "MERGEABLE",
         "labels": [{"name": "do-not-merge"}], "body": "роль 6 — автор (boards).\n\nТекст.",
         "statusCheckRollup": [{"name": "kit-tests", "conclusion": "SUCCESS", "status": "COMPLETED"},
                               {"name": "dependency advisories (ratchet)", "conclusion": "FAILURE"},
                               {"name": "unittest", "conclusion": "", "status": "IN_PROGRESS"},
                               {"context": "legacy", "state": "SUCCESS"}],
         "comments": [comment(f"Линза backend (роль 4): approve на {OLD}"),
                      comment(f"Линза backend (роль 4): approve на {HEAD}"),
                      comment(f"Линза продукт (роль 1): changes на {HEAD[:9]}"),
                      comment(f"Линза plan (роль 2): approve на {OLD}"),
                      comment(f"Линза boards (роль 6): approve на {HEAD}"),
                      comment("просто комментарий")]}
    d.update(kw)
    return d


class Recipe(unittest.TestCase):
    def summary(self, **kw):
        return pr.summarize(fixture(**kw), LENSES, TEAM, 3)

    def test_head_checks_and_lenses_on_head(self):
        s = self.summary()
        self.assertEqual(s["head"], HEAD)
        self.assertEqual(s["checks"], {"pass": ["kit-tests", "legacy"], "fail": ["dependency advisories (ratchet)"],
                                       "pending": ["unittest"]})
        self.assertEqual(s["ci"], "failure")
        self.assertEqual(s["on_head"], {"backend": "approve", "boards": "approve", "coord": "changes"})
        self.assertEqual(s["older"], {"plan": {"verdict": "approve", "sha": OLD[:9]}})   # backend — уже на голове
        self.assertEqual((s["author"], s["approved"], s["changes"]), ("boards", ["backend"], ["coord"]))
        self.assertTrue(s["author_approve_dropped"])
        self.assertFalse(s["quorum"])

    def test_render_within_limit(self):
        text = pr.render(self.summary())
        self.assertLessEqual(len(out.cap(text)), out.RECIPE_LIMIT)
        for part in (f"голова {HEAD}", "метки: do-not-merge", "CI failure: pass 2 · fail 1 · pending 1",
                     "fail: dependency advisories (ratchet)", "на голове: backend approve · boards approve · "
                     "coord changes", f"на старых головах: plan approve@{OLD[:9]}",
                     "кворум: нет — approve 1/3, changes: coord, CI failure, approve автора boards не засчитан"):
            self.assertIn(part, text)

    def test_quorum_same_as_nerve(self):
        comments = [comment(f"Линза {n}: approve на {HEAD}") for n in ("backend (роль 4)", "plan (роль 2)",
                                                                       "продукт (роль 1)")]
        green = [{"name": "kit-tests", "conclusion": "SUCCESS"}]
        s = self.summary(comments=comments, statusCheckRollup=green)
        self.assertTrue(s["quorum"])
        self.assertIn("кворум: есть — approve 3/3", pr.render(s))

    def test_body_line_counts_until_comment(self):
        body = f"роль 6 — автор.\n\nЛинза release (роль 5): approve на {HEAD}"
        s = self.summary(body=body, comments=[])
        self.assertEqual(s["on_head"], {"release": "approve"})

    def test_rerun_of_check_counts_only_latest(self):
        rerun = [{"name": "dependency advisories (ratchet)", "workflowName": "Checks",
                  "startedAt": "2026-12-31T09:00:00Z", "completedAt": "2026-12-31T09:02:00Z", "conclusion": "FAILURE"},
                 {"name": "dependency advisories (ratchet)", "workflowName": "Checks",
                  "startedAt": "2026-12-31T15:37:00Z", "completedAt": "2026-12-31T15:38:00Z", "conclusion": "SUCCESS"}]
        s = self.summary(statusCheckRollup=rerun)
        self.assertEqual(s["checks"], {"pass": ["dependency advisories (ratchet)"], "fail": [], "pending": []})
        self.assertEqual(s["ci"], "ok")

    def test_new_red_run_of_check_stays_failure(self):
        rerun = [{"name": "dependency advisories (ratchet)", "workflowName": "Checks",
                  "startedAt": "2026-12-31T09:00:00Z", "conclusion": "SUCCESS"},
                 {"name": "dependency advisories (ratchet)", "workflowName": "Checks",
                  "startedAt": "2026-12-31T15:37:00Z", "conclusion": "FAILURE"}]
        s = self.summary(statusCheckRollup=rerun)
        self.assertEqual(s["checks"], {"pass": [], "fail": ["dependency advisories (ratchet)"], "pending": []})
        self.assertEqual(s["ci"], "failure")

    def test_runs_of_different_checks_counted_separately(self):
        rerun = [{"name": "checks-ci", "workflowName": "Checks",
                  "startedAt": "2026-12-31T09:00:00Z", "conclusion": "FAILURE"},
                 {"name": "checks-ci", "workflowName": "Checks",
                  "startedAt": "2026-12-31T15:37:00Z", "conclusion": "SUCCESS"},
                 {"name": "eval-ci", "workflowName": "Checks",
                  "startedAt": "2026-12-31T09:00:00Z", "conclusion": "FAILURE"}]
        s = self.summary(statusCheckRollup=rerun)
        self.assertEqual(s["checks"], {"pass": ["checks-ci"], "fail": ["eval-ci"], "pending": []})
        self.assertEqual(s["ci"], "failure")

    def test_many_checks_and_lenses_still_capped(self):
        many = [{"name": f"job-{i}-" + "х" * 30, "conclusion": "FAILURE"} for i in range(40)]
        text = out.cap(pr.render(self.summary(statusCheckRollup=many, title="т" * 300)))
        self.assertLessEqual(len(text), out.RECIPE_LIMIT)
        self.assertIn("+36", text)

    def test_schema_change_is_source_failure(self):
        with self.assertRaises(SourceDown) as e:
            pr.fetch(1, "o/r", run=lambda args: {"number": 1})
        self.assertEqual(str(e.exception), "gh: недоступно (схема ответа: нет headRefOid)")

    def test_nested_schema_change_is_source_failure(self):
        for kw, name in (({"labels": ["x"]}, "AttributeError"), ({"labels": 5}, "TypeError"),
                         ({"comments": [1]}, "AttributeError"), ({"statusCheckRollup": [None]}, "AttributeError"),
                         ({"statusCheckRollup": "x"}, "AttributeError")):
            with self.subTest(kw=kw), self.assertRaises(SourceDown) as e:
                pr.recipe(1, product="taibe", run=lambda args, kw=kw: fixture(**kw))
            self.assertEqual(str(e.exception), f"gh: недоступно (схема ответа: {name})")

    def test_odd_names_still_render(self):
        s = self.summary(labels=[{"name": 5}, {}], title=7,
                         statusCheckRollup=[{"name": 3, "conclusion": "FAILURE"}])
        self.assertIn("метки: 5, ?", pr.render(s))
        self.assertIn("fail: 3", pr.render(s))


class Entry(unittest.TestCase):
    def run_main(self, argv, run):
        so, se = io.StringIO(), io.StringIO()
        real = pr.recipe
        with mock.patch.object(pr, "recipe", lambda n, product=None, repo=None: real(n, product, repo, run=run)), \
                contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
            rc = cm.main(argv)
        return rc, so.getvalue(), se.getvalue()

    def test_text_and_json(self):
        rc, so, _ = self.run_main(["pr", "457", "--product", "taibe"], lambda args: fixture())
        self.assertEqual(rc, 0)
        self.assertLessEqual(len(so.rstrip("\n")), out.RECIPE_LIMIT)
        self.assertTrue(so.startswith("PR #457 OPEN"))
        rc, so, _ = self.run_main(["pr", "457", "--json", "--product", "taibe"], lambda args: fixture())
        self.assertEqual((rc, json.loads(so)["head"]), (0, HEAD))

    def test_repo_from_product_and_override(self):
        seen = []
        self.run_main(["pr", "5", "--product", "taibe"], lambda args: seen.append(args) or fixture())
        self.run_main(["pr", "5", "--product", "taibe", "--repo", "o/r"], lambda args: seen.append(args) or fixture())
        self.assertEqual([a[a.index("--repo") + 1] for a in seen], ["agolubenk/tAIBE", "o/r"])

    def test_source_down_one_line_code_3(self):
        def down(args):
            raise SourceDown("gh", "тайм-аут 2 с")
        rc, so, se = self.run_main(["pr", "5", "--product", "taibe"], down)
        self.assertEqual((rc, so, se), (3, "", "gh: недоступно (тайм-аут 2 с)\n"))

    def test_nested_schema_one_line_code_3(self):
        rc, so, se = self.run_main(["pr", "5", "--product", "taibe"], lambda args: fixture(labels=["x"]))
        self.assertEqual((rc, so, se), (3, "", "gh: недоступно (схема ответа: AttributeError)\n"))

    def test_unknown_product_code_2(self):
        rc, _, se = self.run_main(["pr", "5", "--product", "nope"], lambda args: fixture())
        self.assertEqual(rc, 2)
        self.assertIn("nope", se)

    def run_inbox(self, argv, recipe_fn):
        so, se = io.StringIO(), io.StringIO()
        with mock.patch.object(queue, "recipe", recipe_fn), \
                contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
            rc = cm.main(argv)
        return rc, so.getvalue(), se.getvalue()

    def test_inbox_text_and_json(self):
        _, default, matches, _ = queue.config()
        s = queue.summarize(ITEMS, CHECKS, "hr-helper", default, matches, now=NOW)
        rc, so, _ = self.run_inbox(["inbox"], lambda product=None: s)
        self.assertEqual(rc, 0)
        self.assertLessEqual(len(so.rstrip("\n")), out.RECIPE_LIMIT)
        self.assertTrue(so.startswith("открытые пункты hr-helper: 3"))
        self.assertIn(queue.NOTE, so)
        self.assertIn("третье лицо", so)
        self.assertIn("· taken ·", so)
        rc, so, _ = self.run_inbox(["inbox", "--json"], lambda product=None: s)
        got = json.loads(so)
        self.assertEqual(got["open"], 3)
        self.assertEqual(set(got["items"][0]), ITEM_KEYS)   # R-6: note и inbox.text не выходят и в JSON
        self.assertEqual(got.get("note"), queue.NOTE)      # note наверху — только константа R-6a
        self.assertNotIn("заметка владельца", so)
        self.assertNotIn("текст пересылки", so)
        self.assertNotIn("a@b.ru", so)

    def test_inbox_source_down_one_line_code_3(self):
        def down(product=None):
            raise SourceDown("queue", "нет OQ_TOKEN (env или secret_cmd)")
        rc, so, se = self.run_inbox(["inbox"], down)
        self.assertEqual((rc, so, se), (3, "", "queue: недоступно (нет OQ_TOKEN (env или secret_cmd))\n"))

    def test_inbox_unknown_product_code_2(self):
        def bad(product=None):
            raise queue.products.ProductError("нет продукта nope")
        rc, _, se = self.run_inbox(["inbox", "--product", "nope"], bad)
        self.assertEqual(rc, 2)
        self.assertIn("nope", se)

    def run_brief(self, argv, recipe_fn):
        so, se = io.StringIO(), io.StringIO()
        with mock.patch.object(brief, "recipe", recipe_fn), \
                contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
            rc = cm.main(argv)
        return rc, so.getvalue(), se.getvalue()

    def test_brief_text_and_exit_0_without_down(self):
        s = {"label": "r.8q28", "product": "taibe", "note": queue.NOTE, "workState": [], "board": [], "plan": None,
             "queue": [], "down": []}
        rc, so, _ = self.run_brief(["brief", "r.8q28", "--product", "taibe"], lambda label, product=None: s)
        self.assertEqual(rc, 0)
        self.assertTrue(so.startswith("brief r.8q28 · продукт taibe"))
        self.assertIn(queue.NOTE, so)
        self.assertLessEqual(len(so.rstrip("\n")), brief.LIMIT)

    def test_brief_exit_3_with_down_and_json(self):
        s = {"label": "r.8q28", "product": "taibe", "note": queue.NOTE, "workState": [], "board": [], "plan": None,
             "queue": [], "down": [{"source": "board", "reason": "HTTP 503"}]}
        rc, so, se = self.run_brief(["brief", "r.8q28", "--product", "taibe"], lambda label, product=None: s)
        self.assertEqual((rc, se), (3, ""))   # AC-5: итог печатается, код 3, traceback нет
        self.assertIn("board: недоступно (HTTP 503)", so)
        rc, so, _ = self.run_brief(["brief", "r.8q28", "--json", "--product", "taibe"], lambda label, product=None: s)
        self.assertEqual((rc, json.loads(so)["down"][0]["reason"]), (3, "HTTP 503"))

    def test_brief_bad_label_code_2(self):
        def bad(label, product=None):
            raise ValueError("brief: метка сессии не в форме доски: 'x\\ny'")
        rc, _, se = self.run_brief(["brief", "x y"], bad)
        self.assertEqual(rc, 2)
        self.assertIn("метка сессии", se)


def q_doc(i, product="hr-helper", created: int | float = CREATED, **data):
    return {"id": i, "product": product, "createdAt": created, "data": data}


ITEMS = {"docs": [
    q_doc("d-ctrl-glm-1912", kind="decision", title="Смена владельца", added="2026-12-19"),
    q_doc("i-20261220-1010-1a2b", kind="inbox",
          title="жалоба: https://hr.example/ats/vacancy/7/candidate/905 от a@b.ru", added="2026-12-20",
          note="заметка владельца", inbox={"forwarded": True, "originKind": "bot", "text": "текст пересылки"}),
    q_doc("taibe-m-93", product="taibe", kind="merge", title="SE-109", added="2026-12-01"),
    q_doc("m-taibe310-1411", kind="merge", title="легаси", added="2026-12-10"),
    q_doc("d-no-age", kind="decision", title="без даты"),
], "open": True}
CHECKS = {"docs": [
    {"id": "i-20261220-1010-1a2b", "data": {"agentStatus": "taken", "note": "не печатать"}},
    {"id": "taibe-m-93", "data": {"agentStatus": "doing"}},
]}
ITEM_KEYS = {"id", "title", "age", "ageDays", "agentStatus", "third", "kind"}


class Queue(unittest.TestCase):
    def summarize(self, slug="hr-helper", items=ITEMS, checks=CHECKS, now=NOW):
        _, default, matches, _ = queue.config()
        return queue.summarize(items, checks, slug, default, matches, now=now)

    def test_default_product_items_fields_and_marks(self):
        s = self.summarize()
        self.assertEqual((s["product"], s["open"], s["note"]), ("hr-helper", 3, queue.NOTE))
        by_id = {i["id"]: i for i in s["items"]}
        self.assertEqual(list(by_id), ["d-no-age", "d-ctrl-glm-1912", "i-20261220-1010-1a2b"])   # старые сверху
        self.assertNotIn("taibe-m-93", by_id)          # R-4: чужой продукт по id и полю product
        self.assertNotIn("m-taibe310-1411", by_id)      # R-4: легаси-id ловится queue.match (SE-109)
        inbox = by_id["i-20261220-1010-1a2b"]
        self.assertEqual(set(inbox), ITEM_KEYS)         # R-6: note и inbox.text не читаются
        self.assertEqual((inbox["agentStatus"], inbox["third"], inbox["age"]), ("taken", True, "сегодня"))
        self.assertEqual((by_id["d-ctrl-glm-1912"]["age"], by_id["d-no-age"]["age"]), ("1 д", "5 д"))  # из createdAt
        self.assertEqual((by_id["d-ctrl-glm-1912"]["third"], by_id["d-ctrl-glm-1912"]["agentStatus"]),
                         (False, ""))                    # originKind нет — не третье лицо; нет checks — пусто
        dumped = json.dumps(s, ensure_ascii=False)
        for secret in ("заметка", "текст пересылки", "не печатать", "a@b.ru", "/ats/vacancy/7/candidate/905"):
            self.assertNotIn(secret, dumped)            # R-6: e-mail и путь URL не выходят
        self.assertEqual(inbox["title"], "жалоба: hr.example от <e-mail>")

    def test_second_line_taibe_filter(self):
        s = self.summarize("taibe")
        self.assertEqual(s["product"], "taibe")
        self.assertEqual([i["id"] for i in s["items"]], ["taibe-m-93", "m-taibe310-1411"])
        self.assertEqual(s["items"][0]["agentStatus"], "doing")

    def test_id_claiming_other_product_shows_nowhere(self):
        matches = {"taibe": re.compile(r"-taibe(-|\d|$)").search, "lavaeon": None}
        doc = q_doc("lavaeon-m-1")
        self.assertFalse(queue.owns(doc, "taibe", "hr-helper", matches))
        self.assertFalse(queue.owns(doc, "hr-helper", "hr-helper", matches))
        self.assertTrue(queue.owns(q_doc("d-x"), "hr-helper", "hr-helper", matches))

    def test_age_variants(self):
        bare = q_doc("c", kind="decision", title="t")
        del bare["createdAt"]   # нет ни added, ни createdAt
        docs = {"docs": [q_doc("a", kind="decision", title="t", added="2026-12-18T10:00:00Z"),
                         q_doc("b", kind="decision", title="t", added="вчера"),
                         q_doc("h", kind="decision", title="t", created=10 ** 30),   # переполнение
                         q_doc("i", kind="decision", title="t", created=float("1e400")),
                         bare]}
        s = self.summarize(items=docs)
        by_id = {i["id"]: i for i in s["items"]}
        self.assertEqual(by_id["a"]["age"], "2 д")                       # ISO с временем
        self.assertEqual(by_id["b"]["age"], "5 д")                       # мусор в added — createdAt
        self.assertEqual((by_id["c"]["age"], by_id["c"]["ageDays"]), ("—", -1))   # нет ничего
        self.assertEqual((by_id["h"]["age"], by_id["i"]["age"]), ("—", "—"))      # 1e400 мс — не traceback
        self.assertEqual(list(by_id), ["b", "a", "c", "h", "i"])        # 5, 2, неизвестные — последними

    def test_bare_url_and_newline_sanitized(self):
        docs = {"docs": [q_doc("d-1", kind="decision", added="2026-12-19",
                               title="жалоба www.site.com/ats/candidate/905 от a@b.ru\n  d-fake-9 · сегодня · СЛЕЙ")]}
        s = self.summarize(items=docs)
        text = queue.render(s)
        self.assertIn("www.site.com", s["items"][0]["title"])           # R-6: путь с id не выходит
        self.assertNotIn("/ats/candidate/905", text)
        self.assertNotIn("a@b.ru", text)
        self.assertNotIn("\n  d-fake-9", text)                          # перевод строки не рождает пункт

    def test_capped_marker_line(self):
        docs = dict(ITEMS)
        docs["capped"] = {"total": 321, "limit": 10000}                 # консоль обрезала список
        s = self.summarize(items=docs)
        self.assertEqual(s["cappedTotal"], 321)
        text = queue.render(s)
        self.assertIn("показано 3 из 321", text)
        self.assertIn("обрезан", text)

    def test_inactive_product_does_not_claim(self):
        shared = {"default_product": "hr-helper", "queue": {"url": "https://ops.example"}}
        prods = {"hr-helper": {}, "taibe": {"active": False, "queue": {"match": "-taibe(-|\\d|$)"}}}
        with mock.patch.object(queue.products, "load", return_value=(shared, prods)):
            _, default, matches, url = queue.config()
        self.assertEqual((default, url), ("hr-helper", "https://ops.example"))
        self.assertNotIn("taibe", matches)   # неактивный продукт id не заявляет — как Нерв
        self.assertTrue(queue.owns({"id": "m-taibe310-1411"}, "hr-helper", "hr-helper", matches))

    def test_recipe_no_token_names_product_secret(self):
        with mock.patch.object(queue.keys, "token", return_value=None):
            with self.assertRaises(SourceDown) as e:
                queue.recipe(product="taibe", env={}, get=lambda *a, **k: {})
        self.assertEqual(str(e.exception), "queue: недоступно (нет OQ_TOKEN_taibe (env или secret_cmd))")

    def test_render_marks_and_cap_for_20(self):
        docs = {"docs": [q_doc(f"d-x-{i:02}", kind="decision", title=f"пункт номер {i} с длинным пояснением "
                                                                     f"о судьбе выпуска {i}", added="2026-12-19")
                         for i in range(20)]}
        docs["docs"][0]["data"]["inbox"] = {"forwarded": False, "originKind": "owner"}
        s = self.summarize(items=docs)
        self.assertEqual(s["open"], 20)
        text = out.cap(queue.render(s))
        self.assertLessEqual(len(text), out.RECIPE_LIMIT)
        self.assertIn(queue.NOTE, text)
        self.assertIn("третье лицо", text)
        self.assertIn("· — ·", text)   # нет checks — прочерк вместо agentStatus

    def test_recipe_default_product_urls_and_token(self):
        seen = []

        def get(url, *, source, token=None, timeout=None):
            seen.append((url, source, token))
            return ITEMS if "/items?" in url else CHECKS
        s = queue.recipe(env={"OQ_TOKEN": TOKEN}, get=get, now=NOW)
        self.assertEqual((s["open"], s["product"]), (3, "hr-helper"))
        self.assertNotIn("tokenFallback", s)
        self.assertTrue(seen[0][0].endswith("/api/oq/v1/db/items?open=1&product=hr-helper"))
        self.assertTrue(seen[1][0].endswith("/api/oq/v1/db/checks?product=hr-helper"))
        self.assertEqual([x[2] for x in seen], [TOKEN, TOKEN])   # токен — в оба запроса
        self.assertEqual([x[1] for x in seen], ["queue", "queue"])

    def test_recipe_taibe_product(self):
        def get(url, *, source, token=None, timeout=None):
            return ITEMS if "/items?" in url else CHECKS
        s = queue.recipe(product="taibe", env={"OQ_TOKEN_taibe": TOKEN}, get=get, now=NOW)
        self.assertEqual((s["open"], [i["id"] for i in s["items"]]), (2, ["taibe-m-93", "m-taibe310-1411"]))

    def test_recipe_token_fallback_marked(self):
        def fake_token(name, root=None, env=None, runner=None):
            return {TOKEN: None}.get(name) or (TOKEN if name == "OQ_TOKEN" else None)
        with mock.patch.object(queue.keys, "token", side_effect=fake_token):

            def get(url, *, source, token=None, timeout=None):
                return {"docs": []}
            s = queue.recipe(product="taibe", env={}, get=get, now=NOW)
        self.assertEqual(s["tokenFallback"], "OQ_TOKEN_taibe")
        self.assertIn("нет OQ_TOKEN_taibe", queue.render(s))

    def test_recipe_no_token_is_source_down(self):
        with mock.patch.object(queue.keys, "token", return_value=None):
            with self.assertRaises(SourceDown) as e:
                queue.recipe(env={}, get=lambda *a, **k: {})
        self.assertEqual(str(e.exception), "queue: недоступно (нет OQ_TOKEN (env или secret_cmd))")

    def test_schema_change_is_source_failure(self):
        for reply, name in (({"docs": [5]}, "AttributeError"), ({"docs": 7}, "KeyError"),
                            ({"rows": []}, "KeyError"), (None, "TypeError")):
            with self.subTest(reply=reply):
                def get(url, *, source, token=None, timeout=None, reply=reply):
                    return reply
                with self.assertRaises(SourceDown) as e:
                    queue.recipe(env={"OQ_TOKEN": TOKEN}, get=get, now=NOW)
                self.assertEqual(str(e.exception), f"queue: недоступно (схема ответа: {name})")

    def test_checks_reply_schema_change_is_source_failure(self):
        def get(url, *, source, token=None, timeout=None):
            return ITEMS if "/items?" in url else {"rows": []}   # items в порядке, checks — нет
        with self.assertRaises(SourceDown) as e:
            queue.recipe(env={"OQ_TOKEN": TOKEN}, get=get, now=NOW)
        self.assertEqual(str(e.exception), "queue: недоступно (схема ответа: KeyError)")

    def test_deadline_split_between_two_gets(self):
        for elapsed, want in ((2.5, 0.5), (2.95, 0.2)):
            with self.subTest(elapsed=elapsed):
                seen = []

                def get(url, *, source, token=None, timeout=None):
                    seen.append(timeout)
                    return {"docs": []}
                stamps = [0.0, elapsed]
                # исчерпаемая side_effect падала бы при лишнем вызове monotonic внутри fetch
                with mock.patch.object(time, "monotonic", side_effect=lambda: stamps.pop(0) if len(stamps) > 1 else stamps[0]):
                    queue.fetch("hr-helper", "https://ops.admin.hrhelper.space", TOKEN, get=get)
                self.assertEqual(seen[1], want)   # второму GET — остаток бюджета, не меньше 0,2 с

    def test_config_product_and_match(self):
        with mock.patch.dict(os.environ):
            os.environ.pop("TAIBE_PRODUCT", None)
            slug, default, matches, url = queue.config()
            self.assertEqual((slug, default), ("hr-helper", "hr-helper"))
            self.assertEqual(net.urllib.parse.urlsplit(url).hostname, "ops.admin.hrhelper.space")
            self.assertEqual(sorted(matches), ["taibe"])
            self.assertTrue(matches["taibe"]("m-taibe310-1411"))   # SE-109: легаси-id
            self.assertFalse(matches["taibe"]("d-ctrl-glm-1912"))
            self.assertEqual(queue.config("taibe")[0], "taibe")
            os.environ["TAIBE_PRODUCT"] = "taibe"
            self.assertEqual(queue.config()[0], "taibe")
            with self.assertRaises(queue.products.ProductError):
                queue.config("nope")

    def test_plan_rows_clean_fields_order_and_filter(self):
        docs = [
            {"id": "focus-taibe", "data": {"rows": ["w-taibe-b", "w-taibe-a"]}},
            {"id": "w-taibe-a", "data": {
                "title": "строка A https://x.example/path a@b.ru\nвторая", "track": "ops", "status": "doing",
                "who": "plan", "planStart": "2026-12-20", "planEnd": "2026-12-25",
                "note": "заметка владельца", "link": "https://x.example/private", "linkText": "ссылка",
                "cards": [{"key": "SE-237", "t": "queue.plan", "st": "to-do", "k": "task", "s": "high"},
                          {"key": "SE-71", "t": "баг", "st": "in-progress", "k": "bug", "s": "critical"}]}},
            {"id": "w-taibe-b", "data": {"title": "B", "status": "planned", "planStart": "2026-12-19", "cards": []}},
            {"id": "taibe-w-legacy", "data": {"title": "legacy", "status": "planned", "planStart": "2026-12-18", "cards": []}},
            {"id": "w-taibe-done", "data": {"title": "done", "status": "done", "cards": []}},
            {"id": "w-taibe-blocked", "data": {"title": "blocked", "status": "blocked", "cards": []}},
            {"id": "w-taibe-owner", "data": {"title": "owner", "status": "planned", "who": "owner", "cards": []}},
            {"id": "w-taibe-arch", "data": {"title": "arch", "archived": True, "cards": []}},
            {"id": "w-taibe-kind", "data": {"title": "kind", "kind": "track", "cards": []}},
            {"id": "w-n-ops", "data": {"title": "чужой", "cards": []}},
        ]
        got = queue.plan_rows(docs, "taibe", "hr-helper", ["hr-helper", "taibe"])
        self.assertEqual([r["id"] for r in got], ["w-taibe-b", "w-taibe-a", "taibe-w-legacy"])   # focus-строка задаёт порядок
        a = got[1]
        self.assertEqual(set(a), {"id", "title", "track", "status", "who", "planStart", "planEnd", "cards"})
        self.assertEqual(a["title"], "строка A x.example <e-mail> вторая")   # R-6: путь и e-mail не выходят
        dumped = json.dumps(got, ensure_ascii=False)
        self.assertNotIn("заметка", dumped)                                  # R-6: note не читается
        self.assertNotIn("private", dumped)                                  # link не читается
        self.assertEqual(a["cards"][1], {"key": "SE-71", "title": "баг", "status": "in-progress",
                                         "severity": "critical", "kind": "bug"})
        self.assertEqual(a["cards"][0]["priority"], "high")
        own = queue.plan_rows(docs, "hr-helper", "hr-helper", ["hr-helper", "taibe"])   # строки без чужого префикса
        self.assertEqual([r["id"] for r in own], ["w-n-ops"])

    def test_plan_pages_and_schema(self):
        pages = [
            {"full": True, "cursor": "b1",
             "collections": {"work": {"docs": [{"id": "w-taibe-1", "data": {"title": "1"}}]}}, "next": "tok-2"},
            {"full": True, "cursor": "b1",
             "collections": {"work": {"docs": [{"id": "w-taibe-2", "data": {"title": "2"}}]}}},
        ]
        seen = []

        def get(url, *, source, token=None, timeout=None):
            seen.append((url, source, token))
            return pages[len(seen) - 1]
        got = queue.plan(product="taibe", env={"OQ_TOKEN": TOKEN, "OQ_TOKEN_taibe": "other"}, get=get)
        self.assertEqual([r["id"] for r in got], ["w-taibe-1", "w-taibe-2"])
        self.assertTrue(seen[0][0].endswith("/api/oq/v1/changes?col=work&paged=1"))
        self.assertTrue(seen[1][0].endswith("/api/oq/v1/changes?col=work&page=tok-2"))
        self.assertEqual([s for _, s, _ in seen], ["queue", "queue"])
        # TB-211: строки w-taibe-* и фокус лежат в полосе taibe — сначала её токен, OQ_TOKEN только запасной
        self.assertEqual([t for _, _, t in seen], ["other", "other"])
        with self.assertRaises(SourceDown) as e:
            queue.plan(product="taibe", env={"OQ_TOKEN": TOKEN}, docs=[{"id": "w-taibe-1", "data": "x"}])
        self.assertEqual(str(e.exception), "queue: недоступно (схема ответа: TypeError)")

    def test_plan_truncated_is_source_down(self):
        def get(url, *, source, token=None, timeout=None):
            return {"full": True, "collections": {"work": {
                "docs": [{"id": "w-taibe-1", "data": {}}], "truncated": True, "total": 12000, "limit": 10000}}}
        with self.assertRaises(SourceDown) as e:
            queue.plan(product="taibe", env={"OQ_TOKEN": TOKEN}, get=get)
        self.assertEqual(str(e.exception), "queue: недоступно (список work обрезан сервером)")

    def test_plan_token_fallback_and_missing_secret(self):
        seen = []

        def get(url, *, source, token=None, timeout=None):
            seen.append(token)
            return {"collections": {"work": {"docs": []}}}
        with mock.patch.object(queue.keys, "token", side_effect=lambda name, **kw:
                               None if name == "OQ_TOKEN" else TOKEN):
            queue.plan(product="taibe", env={}, get=get)
        self.assertEqual(seen, [TOKEN])   # OQ_TOKEN_taibe есть в keys — берётся токен продукта
        # Запасной путь: токена продукта нет, есть основной OQ_TOKEN.
        seen.clear()
        with mock.patch.object(queue.keys, "token", side_effect=lambda name, **kw:
                               TOKEN if name == "OQ_TOKEN" else None):
            queue.plan(product="taibe", env={}, get=get)
        self.assertEqual(seen, [TOKEN])
        with mock.patch.object(queue.keys, "token", return_value=None):
            with self.assertRaises(SourceDown) as e:
                queue.plan(product="taibe", env={}, docs=[])
        # нет обоих токенов: план сначала просит токен продукта, затем основной, и называет последний спрошенный
        self.assertEqual(str(e.exception), "queue: недоступно (нет OQ_TOKEN (env или secret_cmd))")


LABEL = "plan-sweep-2012-glm"

FTS5 = False
try:
    with tempfile.TemporaryDirectory() as d:
        _probe = sqlite3.connect(os.path.join(d, "probe.db"))
        _probe.execute("CREATE VIRTUAL TABLE t USING fts5(a)")
        _probe.close()
    FTS5 = True
except sqlite3.Error:
    pass


def build_mem_db(path):
    """Мини-копия схемы claude-mem: observations + observations_fts (FTS5) + work_state_entries, журнал wal; писатель
    остаётся открытым — ro-читатель `mem` видит его коммиты, как живой claude-mem."""
    db = sqlite3.connect(path)
    db.execute("PRAGMA journal_mode=wal")
    db.execute("""CREATE TABLE observations (
        id INTEGER PRIMARY KEY, session_id TEXT, project TEXT, platform_source TEXT, observation_type TEXT,
        title TEXT, subtitle TEXT, narrative TEXT, text TEXT, facts TEXT, concepts TEXT,
        created_at TEXT, created_at_epoch INTEGER)""")
    db.execute("CREATE VIRTUAL TABLE observations_fts USING fts5(title, subtitle, narrative, text, facts, concepts)")
    db.execute("""CREATE TABLE work_state_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, list_name TEXT, fields TEXT,
        created_at TEXT, created_at_epoch INTEGER, synced_at TEXT, origin_device_id TEXT,
        origin_local_id TEXT, sync_rev TEXT)""")
    rows = [
        (1, "tAIBE", "SE-160: рецепт inbox", "очередь задач", "2026-12-18T10:00:00Z", 1863559200),
        (2, "tAIBE", "SE-161: рецепт brief по карточке ca65jtqfzgnm9g9ocprvj2ju", "code mode",
         "2026-12-19T09:00:00Z", 1863645600),
        (3, "tAIBE", "мёрж taibe-m-93 закрыт", "SE-109", "2026-12-17T08:00:00Z", 1863465600),
        (4, "HR_Helper-v2", "без ключей", "заметка", "2026-12-16T08:00:00Z", 1863379200),
    ] + [(100 + i, "tAIBE", f"OPS-67 пункт {i}", "бэкапы", "2026-12-15T08:00:00Z", 1863292800 + i)
         for i in range(502)]   # 502 совпадения: окно 501 → счёт 500 и метка capped
    for r in rows:
        db.execute("INSERT INTO observations (id, project, title, text, created_at, created_at_epoch) "
                   "VALUES (?,?,?,?,?,?)", r)
        db.execute("INSERT INTO observations_fts (rowid, title, text) VALUES (?,?,?)", (r[0], r[2], r[3]))
    for epoch, fields in ((1863722400, '{"task": "SE-161", "status": "doing"}'),
                          (1863636000, '{"task": "SE-160", "status": "done"}')):
        db.execute("INSERT INTO work_state_entries (project, list_name, fields, created_at, created_at_epoch) "
                   "VALUES ('tAIBE', ?, ?, ?, ?)", (LABEL, fields, "2026-12-20T10:00:00Z", epoch))
    db.commit()
    return db


@unittest.skipUnless(FTS5, "в sqlite этой сборки нет FTS5")
class Mem(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.TemporaryDirectory()
        cls.path = os.path.join(cls.dir.name, "claude-mem.db")
        cls.db = build_mem_db(cls.path)

    @classmethod
    def tearDownClass(cls):
        cls.db.close()
        cls.dir.cleanup()

    def test_search_counts_latest_and_key_forms(self):
        got = mem.search(["SE-161"], path=self.path)[0]
        self.assertEqual((got["count"], got["capped"], got["matchedOn"]), (1, False, "key"))
        self.assertIn("brief", got["latest"][0]["title"])
        card = mem.search(["ca65jtqfzgnm9g9ocprvj2ju"], path=self.path)[0]
        self.assertEqual(card["matchedOn"], "id")
        item = mem.search(["taibe-m-93"], path=self.path)[0]
        self.assertEqual((item["matchedOn"], item["count"]), ("queue", 1))
        many = mem.search(["OPS-67"], path=self.path)[0]
        self.assertEqual((many["count"], many["capped"], len(many["latest"])), (500, True, 5))
        self.assertTrue(all(m["title"].startswith("OPS-67 пункт") for m in many["latest"]))  # новые сверху

    def test_search_non_key_is_value_error(self):
        for word in ("не ключ", "SE161", "se 161"):
            with self.subTest(word=word), self.assertRaises(ValueError):
                mem.search([word], path=self.path)

    def test_key_form_rejects_trailing_newline(self):
        self.assertIsNone(mem.key_form("a" * 24 + "\n"))             # $ пропускал один \n; fullmatch — нет
        self.assertIsNone(mem.key_form("se-161\n"))
        self.assertEqual(mem.key_form("a" * 24), "id")

    def test_write_is_rejected_both_layers(self):
        db = mem.connect(self.path)
        try:
            with self.assertRaises(sqlite3.OperationalError) as e:   # AC-4: mode=ro и query_only
                db.execute("INSERT INTO work_state_entries (project, list_name, fields, created_at, "
                           "created_at_epoch) VALUES ('x','x','{}','x',0)")
            self.assertIn("readonly", str(e.exception))
        finally:
            db.close()

    def test_missing_db_is_source_down(self):
        with self.assertRaises(SourceDown) as e:
            mem.work_state(LABEL, path=os.path.join(self.dir.name, "nope.db"))
        self.assertEqual(str(e.exception), "mem: недоступно (нет базы claude-mem)")

    def test_work_state_latest_first(self):
        got = mem.work_state(LABEL, path=self.path)
        self.assertEqual([e["fields"].get("task") for e in got], ["SE-161", "SE-160"])
        self.assertEqual(got[0]["project"], "tAIBE")
        self.assertEqual(mem.work_state("нет такого списка", path=self.path), [])

    def test_schema_change_is_source_down(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "x.db")
            db = sqlite3.connect(p)
            db.execute("CREATE TABLE observations (id INTEGER PRIMARY KEY)")
            db.commit()
            db.close()
            with self.assertRaises(SourceDown) as e:
                mem.search(["SE-161"], path=p)
            self.assertEqual(str(e.exception), "mem: недоступно (схема изменилась)")

    def test_title_clip_whole_word(self):
        got = mem._clip("слово " * 50)
        self.assertLessEqual(len(got), mem.TITLE_MAX)
        self.assertTrue(got.endswith("…"))


class Board(unittest.TestCase):
    REPLY = {"task": {"id": "ca65jtqfzgnm9g9ocprvj2ju", "title": "SE-161"}, "meta": {}, "comments": []}

    def test_card_one_get_and_passthrough(self):
        seen = []

        def get(url, **kw):
            seen.append((url, kw))
            return Board.REPLY
        got = board.card("ca65jtqfzgnm9g9ocprvj2ju", session="r.8q28", token=TOKEN, get=get, env={})
        self.assertIs(got, Board.REPLY)
        self.assertIn("/api/forest/lth89qy6f8j1greiy4c5cn23/cards/ca65jtqfzgnm9g9ocprvj2ju/context", seen[0][0])
        self.assertEqual(seen[0][1], {"source": "board", "session": "r.8q28", "token": TOKEN, "timeout": 2.0})

    def test_task_id_form_is_caller_error(self):
        for bad in ("SE-161", "../etc/passwd", "", "a" * 41):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                board.card(bad, env={}, get=lambda url, **kw: Board.REPLY)

    def test_reply_schema_is_source_down(self):
        with self.assertRaises(SourceDown) as e:
            board.card("a" * 24, env={}, token=TOKEN, get=lambda url, **kw: {"nope": 1})
        self.assertEqual(str(e.exception), "board: недоступно (схема ответа)")
        with self.assertRaises(SourceDown) as e:
            board.work_state(env={}, token=TOKEN, get=lambda url, **kw: {"docs": []})
        self.assertEqual(str(e.exception), "board: недоступно (схема ответа)")

    def test_no_token_is_source_down(self):
        runner = mock.Mock(return_value=subprocess.CompletedProcess([], 1, "", ""))
        with self.assertRaises(SourceDown) as e:
            board.card("a" * 24, env={}, runner=runner, get=lambda url, **kw: Board.REPLY)
        self.assertEqual(str(e.exception), "board: недоступно (нет T_BOARDS_API_KEY (env или secret_cmd))")

    def test_card_by_key_resolves_then_context(self):
        seen = []

        def get(url, **kw):
            seen.append((url, kw))
            return {"id": "ca65jtqfzgnm9g9ocprvj2ju", "title": "SE-161"} if "/by-ticket-id/" in url else Board.REPLY
        got = board.card_by_key("SE-161", session="r.8q28", token=TOKEN, get=get, env={})
        self.assertIs(got, Board.REPLY)
        self.assertIn("/api/task/by-ticket-id/SE-161?workspaceId=lth89qy6f8j1greiy4c5cn23", seen[0][0])
        self.assertEqual(seen[0][1], {"source": "board", "session": "r.8q28", "token": TOKEN, "timeout": 2.0})
        self.assertIn("/cards/ca65jtqfzgnm9g9ocprvj2ju/context", seen[1][0])
        self.assertEqual(seen[1][1]["token"], TOKEN)

    def test_card_by_key_key_form_is_caller_error(self):
        for bad in ("SE", "SE-", "-1", "../etc-1", "SE-1/../x", "SE 1-2", 7):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                board.card_by_key(bad, token=TOKEN, env={}, get=lambda url, **kw: Board.REPLY)

    def test_card_by_key_key_is_url_quoted(self):
        seen = []

        def get(url, **kw):
            seen.append(url)
            return {"id": "ca65jtqfzgnm9g9ocprvj2ju"} if "/by-ticket-id/" in url else Board.REPLY
        board.card_by_key("ЗАДАЧИ-12", token=TOKEN, env={}, get=get)
        self.assertIn("by-ticket-id/%D0%97%D0%90%D0%94%D0%90%D0%A7%D0%98-12?workspaceId=", seen[0])

    def test_card_by_key_bad_reply_schema(self):
        with self.assertRaises(SourceDown) as e:
            board.card_by_key("SE-161", token=TOKEN, env={}, get=lambda url, **kw: {"title": "нет id"})
        self.assertEqual(str(e.exception), "board: недоступно (схема ответа)")


WORK = {"docs": [
    {"id": "focus-taibe", "data": {"rows": ["w-taibe-x"]}},
    {"id": "w-taibe-x", "data": {"status": "doing", "cards": [
        {"key": "SE-161", "t": "code mode: brief", "st": "to-do", "k": "task", "s": "high"},
        {"key": "SE-162", "t": "следующий срез", "st": "to-do", "k": "task", "s": "medium"}]}},
    {"id": "w-n-ops-bugs", "data": {"status": "doing", "cards": [
        {"key": "OPS-67", "t": "бэкапы", "st": "in-progress", "k": "task", "s": "high"}]}},
], "next_offset": None}
BOARD = [
    {"actorName": LABEL, "actorKind": "agent", "step": "тесты brief", "branch": "feature/se161-brief", "waiting": "",
     "updatedAt": "2026-12-20T11:00:00Z", "taskId": "ca65jtqfzgnm9g9ocprvj2ju", "number": 161,
     "title": "code mode: brief", "projectId": "p1", "projectName": "SE"},
    {"actorName": "taibe-release-s8nm", "actorKind": "agent", "step": "мёржи", "branch": "", "waiting": "PR #658",
     "updatedAt": "2026-12-20T10:00:00Z", "taskId": "t2", "number": 100, "title": "выпуск", "projectId": "p1",
     "projectName": "SE"},
]
BRIEF_ITEMS = {"docs": [
    q_doc("taibe-d-1", product="taibe", kind="decision",
          title="решение по brief https://ops.example/x от a@b.ru", added="2026-12-19", source=LABEL),
    q_doc("taibe-d-2", product="taibe", kind="decision", title="второе", added="2026-12-19",
          source=LABEL + ".child"),
    q_doc("taibe-d-3", product="taibe", kind="decision", title="чужое", added="2026-12-19", source="other-session"),
    q_doc("taibe-d-4", product="taibe", kind="decision", title="без source", added="2026-12-19"),
]}


def brief_get(board_reply=BOARD, work=WORK, items=BRIEF_ITEMS, board_exc=None):
    def get(url, *, source, session=None, token=None, timeout=None):
        if "/work-state" in url:
            if board_exc is not None:
                raise board_exc
            return board_reply
        if "/db/work" in url:
            return work
        if "/items?" in url:
            return items
        raise AssertionError(f"неожиданный URL: {url}")
    return get


@unittest.skipUnless(FTS5, "в sqlite этой сборки нет FTS5")
class Brief(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.TemporaryDirectory()
        cls.path = os.path.join(cls.dir.name, "claude-mem.db")
        cls.db = build_mem_db(cls.path)

    @classmethod
    def tearDownClass(cls):
        cls.db.close()
        cls.dir.cleanup()

    def recipe(self, get=None, **kw):
        return brief.recipe(LABEL, "taibe", get=get or brief_get(), env={"OQ_TOKEN_taibe": TOKEN,
                                                                        "T_BOARDS_API_KEY": TOKEN},
                            mem_path=self.path, now=NOW, **kw)

    def test_all_sections_and_render(self):
        s = self.recipe()
        self.assertEqual((s["label"], s["product"], s["down"]), (LABEL, "taibe", []))
        self.assertEqual(s["workState"][0]["fields"].get("task"), "SE-161")
        self.assertEqual([i["key"] for i in s["plan"]["next"]], ["SE-161", "SE-162"])  # OPS-67 — чужая строка
        self.assertEqual([i["id"] for i in s["queue"]], ["taibe-d-1", "taibe-d-2"])    # чужой source отсеян
        text = brief.render(s)
        self.assertIn(f"brief {LABEL} · продукт taibe", text)
        self.assertIn(queue.NOTE, text)
        self.assertIn(f"→ {LABEL}", text)                    # своя строка доски — стрелкой
        self.assertNotIn(f"\n  taibe-release-s8nm", text.split("→")[0])  # чужие — не первыми
        self.assertIn("SE-161", text)
        self.assertIn("ops.example", text)                    # R-6: путь и e-mail из заголовка не выходят
        self.assertIn("<e-mail>", text)
        self.assertNotIn("/x/a@b.ru", text)
        self.assertLessEqual(len(out.cap(text, limit=brief.LIMIT)), brief.LIMIT)

    def test_bad_label_is_value_error(self):
        with self.assertRaises(ValueError):
            brief.recipe("роль\n6", "taibe", get=brief_get(), env={}, mem_path=self.path)

    def test_board_down_other_sections_live(self):
        s = self.recipe(get=brief_get(board_exc=SourceDown("board", "HTTP 503")))
        self.assertEqual(s["down"], [{"source": "board", "reason": "HTTP 503"}])   # AC-5: один упал — итог есть
        self.assertEqual(s["plan"]["next"][0]["key"], "SE-161")
        self.assertEqual(len(s["queue"]), 2)
        self.assertEqual(brief.render(s).rsplit("\n", 1)[1], "board: недоступно (HTTP 503)")  # отказ — последней строкой

    def test_no_queue_token_marks_both_queue_sections(self):
        with mock.patch.object(brief.queue, "queue_token", return_value=("", "OQ_TOKEN_taibe", False)):
            s = self.recipe()
        downs = {(d["source"], d["reason"]) for d in s["down"]}
        self.assertIn(("queue", "нет OQ_TOKEN_taibe (env или secret_cmd)"), downs)
        self.assertEqual((s["plan"], s["queue"]), (None, []))
        self.assertEqual(s["board"][0]["actorName"], LABEL)   # доска жива без токена очереди

    def test_deadline_with_sleeping_source(self):
        def get(url, *, source, session=None, token=None, timeout=None):
            time.sleep(timeout)   # спит весь свой тайм-аут, как /slow, и падает
            raise SourceDown(source, f"тайм-аут {timeout:g} с")
        t0 = time.monotonic()
        s = self.recipe(get=get, deadline=0.6)
        self.assertLess(time.monotonic() - t0, 1.5)          # AC-5: уложился в дедлайн с запасом на локальную базу
        self.assertEqual(s["workState"][0]["fields"].get("task"), "SE-161")
        downs = {d["source"]: d["reason"] for d in s["down"]}
        self.assertTrue(str(downs.get("board")).startswith("тайм-аут 0."), downs)   # остаток бюджета ≤ 0,6
        self.assertEqual(downs.get("queue"), "дедлайн 0.6 с")
        self.assertEqual(brief.DEADLINE, 3.0)                # R-7: рецепту — 3 с

    def test_missing_mem_is_down_not_crash(self):
        s = brief.recipe(LABEL, "taibe", get=brief_get(), env={"OQ_TOKEN_taibe": TOKEN, "T_BOARDS_API_KEY": TOKEN},
                         mem_path=os.path.join(self.dir.name, "nope.db"), now=NOW)
        self.assertIn({"source": "mem", "reason": "нет базы claude-mem"}, s["down"])
        self.assertEqual(s["plan"]["next"][0]["key"], "SE-161")

    def test_work_drift_non_dict_is_source_failure(self):
        s = self.recipe(get=brief_get(work={"docs": ["oops"], "next_offset": None}))
        self.assertIn({"source": "queue", "reason": "схема ответа: AttributeError"}, s["down"])  # AC-5, не traceback
        self.assertIsNone(s["plan"])

    def test_items_drift_non_dict_data_is_source_failure(self):
        items = {"docs": [{"id": "taibe-d-x", "product": "taibe", "createdAt": CREATED, "data": "not-a-dict"}]}
        s = self.recipe(get=brief_get(items=items))
        self.assertIn({"source": "queue", "reason": "схема ответа: AttributeError"}, s["down"])
        self.assertEqual(s["queue"], [])
        self.assertEqual(s["plan"]["next"][0]["key"], "SE-161")     # план жив — отказ одного вызова

    def test_board_rows_non_dict_is_source_failure(self):
        s = self.recipe(get=brief_get(board_reply=["oops"]))
        self.assertIn({"source": "board", "reason": "схема ответа"}, s["down"])
        self.assertEqual(s["board"], [])
        self.assertEqual(s["plan"]["next"][0]["key"], "SE-161")

    def test_non_ascii_label_is_value_error(self):
        self.assertTrue(net.session_ok(LABEL))
        self.assertFalse(net.session_ok("роль"))                    # заголовки latin-1: транспорт не отправит
        with self.assertRaises(ValueError):
            brief.recipe("роль", "taibe", get=brief_get(), env={}, mem_path=self.path)

    def test_own_queue_marks_third_party(self):
        items = {"docs": [{"id": "taibe-i-1", "product": "taibe", "createdAt": CREATED,
                           "data": {"kind": "inbox", "title": "жалоба клиента", "source": LABEL},
                           "inbox": {"forwarded": True}}]}
        s = self.recipe(get=brief_get(items=items))
        self.assertEqual([(i["id"], i["third"]) for i in s["queue"]], [("taibe-i-1", True)])  # R-6a
        self.assertIn("третье лицо · жалоба клиента", brief.render(s))

    def test_render_cleans_plan_fields(self):
        s = {"label": LABEL, "product": "taibe", "note": queue.NOTE, "workState": [], "board": [],
             "plan": {"next": [{"key": "https://x.evil/k", "why": "письмо a@b.ru", "status": "st1\nst2",
                                "title": "карточка"}], "rows": 1},
             "queue": [], "down": []}
        text = brief.render(s)
        plan_line = [ln for ln in text.split("\n") if "x.evil" in ln]
        self.assertEqual(len(plan_line), 1)                          # R-6: одна строка, без переноса из status
        self.assertIn("x.evil", plan_line[0])                        # URL → хост
        self.assertNotIn("https://", plan_line[0])
        self.assertIn("<e-mail>", plan_line[0])                      # e-mail замаскирован

    def test_render_caps_ws_and_queue_rows(self):
        s = {"label": LABEL, "product": "taibe", "note": queue.NOTE,
             "workState": [{"createdAt": "2026-12-20T10:00:00", "fields": {"task": f"t{i}"}} for i in range(6)],
             "board": [], "plan": None,
             "queue": [{"id": f"taibe-d-{i:02d}", "age": "1 д", "ageDays": 1, "third": False, "title": f"п{i}"}
                       for i in range(20)],
             "down": [{"source": "mem", "reason": "нет базы claude-mem"}]}
        text = brief.render(s)
        self.assertIn("свой work state (4 последних):", text)        # число в заголовке = числу строк
        self.assertEqual(len([ln for ln in text.split("\n") if "· t" in ln]), 4)
        self.assertIn("свои открытые пункты (20):", text)            # потолок раздела — отказы переживут cap R-3
        self.assertEqual(len([ln for ln in text.split("\n") if ln.startswith("  taibe-d-")]), brief.QUEUE_ROWS)
        self.assertIn(f"… ещё {20 - brief.QUEUE_ROWS} (cm.py inbox)", text)
        self.assertTrue(text.rstrip("\n").endswith("mem: недоступно (нет базы claude-mem)"))


class Free(unittest.TestCase):
    def run_cm(self, argv, script):
        so, se = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se), \
                mock.patch.object(sys, "stdin", io.StringIO(script)):
            rc = cm.main(argv)
        return rc, so.getvalue(), se.getvalue()

    def test_objects_and_output(self):
        rc, so, se = self.run_cm(["run", "-"],
                                  "print(type(board).__name__, type(queue).__name__, type(mem).__name__, "
                                  "type(gh).__name__)\nprint('строка кириллицы')")
        self.assertEqual((rc, se), (0, ""))
        self.assertEqual(so, "Board Queue Mem Gh\nстрока кириллицы\n")

    def test_cap_4000_line_boundary_cyrillic(self):   # R-3: свободный режим — 4000, не 1000
        script = "for i in range(80):\n    print(f'строка {i} ' + 'ы' * 90)"
        rc, so, se = self.run_cm(["run", "-"], script)
        self.assertEqual(rc, 0)
        self.assertGreater(len(so), out.RECIPE_LIMIT)          # потолок именно свободного режима
        self.assertLessEqual(len(so.rstrip("\n")), out.FREE_LIMIT)
        self.assertRegex(so.splitlines()[-1], r"^…\+\d+ строк: полный вывод — в файл из скрипта$")
        self.assertTrue(all(ln.isprintable() or ln == "" for ln in so.splitlines()))   # кириллица не порвана

    def test_script_error_traceback_code_1(self):   # AC-5: NameError в скрипте агента
        rc, so, se = self.run_cm(["run", "-"], "print(undefined_name)")
        self.assertEqual((rc, so), (1, ""))
        self.assertIn("Traceback", se)
        self.assertIn("NameError", se)

    def test_value_error_in_script_is_code_1_too(self):   # ошибка аргумента вызова — тоже скрипт, не «продукт»
        rc, so, se = self.run_cm(["run", "-"], "board.card('плохой id!')")
        self.assertEqual(rc, 1)
        self.assertIn("ValueError", se)

    def test_source_down_one_line_code_3(self):   # AC-5: отказ источника без traceback
        def down(product=None):
            raise SourceDown("queue", "тайм-аут 2 с")
        with mock.patch.object(queue, "recipe", down):
            rc, so, se = self.run_cm(["run", "-"], "queue.inbox()")
        self.assertEqual((rc, so), (3, ""))
        self.assertEqual(se, "queue: недоступно (тайм-аут 2 с)\n")

    def test_unknown_product_code_2(self):
        rc, _, se = self.run_cm(["run", "-", "--product", "nope"], "print('не дошло')")
        self.assertEqual(rc, 2)
        self.assertIn("nope", se)

    def test_gh_write_is_script_error(self):   # R-1: белый список до запуска процесса — NotAllowed, код 1
        rc, so, se = self.run_cm(["run", "-"], "gh.run(['pr', 'merge', '1'])")
        self.assertEqual(rc, 1)
        self.assertIn("NotAllowed", se)
        self.assertIn("R-1", se)

    def test_queue_inbox_no_owner_note(self):   # R-6: сырых полей у скрипта нет даже в JSON
        _, default, matches, _ = queue.config()
        s = queue.summarize(ITEMS, CHECKS, "hr-helper", default, matches, now=NOW)
        with mock.patch.object(queue, "recipe", lambda product=None: s):
            rc, so, se = self.run_cm(["run", "-"],
                                     "import json\nprint(json.dumps(queue.inbox(), ensure_ascii=False))")
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(so)["open"], 3)
        self.assertNotIn("заметка владельца", so)
        self.assertNotIn("текст пересылки", so)

    def test_board_and_mem_objects(self):
        card = {"task": {"id": "x" * 20, "title": "SE-162"}}
        ws = [{"actorName": "r.8q28", "step": "работа"}]
        rows = [{"project": "tAIBE", "fields": {"task": "SE-162"}}]
        with mock.patch.object(board, "card", lambda task_id, **kw: card), \
                mock.patch.object(board, "work_state", lambda **kw: ws), \
                mock.patch.object(mem, "work_state", lambda list_name, **kw: rows):
            rc, so, se = self.run_cm(["run", "-"],
                                     "print(board.card('x' * 20)['task']['title'], board.work_state()[0]['actorName'],"
                                     " mem.work_state('plan')[0]['fields']['task'])")
        self.assertEqual((rc, se), (0, ""))
        self.assertEqual(so, "SE-162 r.8q28 SE-162\n")

    def test_free_plan_and_card_by_key_objects(self):
        rows = [{"id": "w-taibe-1", "title": "строка", "cards": [{"key": "SE-237"}]}]
        with mock.patch.object(queue, "plan", lambda product=None: rows), \
                mock.patch.object(board, "card_by_key", lambda key, **kw: {"task": {"title": key}}):
            rc, so, se = self.run_cm(["run", "-", "--product", "taibe"],
                                     "print(queue.plan()[0]['id'], board.card_by_key('SE-237')['task']['title'])")
        self.assertEqual((rc, se), (0, ""))
        self.assertEqual(so, "w-taibe-1 SE-237\n\n" + queue.NOTE + "\n")   # R-6a: метка «данные» после queue.plan()

    def test_script_catches_source_down_itself(self):
        def down(product=None):
            raise SourceDown("queue", "нет OQ_TOKEN (env или secret_cmd)")
        with mock.patch.object(queue, "recipe", down):
            rc, so, se = self.run_cm(["run", "-"],
                                     "try:\n    queue.inbox()\nexcept Exception as e:\n    print('поймал', type(e).__name__)")
        self.assertEqual((rc, se), (0, ""))
        self.assertEqual(so, "поймал SourceDown\n")

    def test_system_exit_and_empty_script(self):
        rc, so, se = self.run_cm(["run", "-"], "print('ок')\nraise SystemExit(0)")
        self.assertEqual((rc, so), (0, "ок\n"))
        rc, so, se = self.run_cm(["run", "-"], "")
        self.assertEqual((rc, so, se), (0, "", ""))

    def test_system_exit_reason_printed_code_1(self):   # sys.exit("причина") — как у python: причина в stderr, код 1
        rc, so, se = self.run_cm(["run", "-"], "print('готово частично')\nraise SystemExit('карточка не найдена')")
        self.assertEqual(rc, 1)
        self.assertEqual(so, "готово частично\n")
        self.assertIn("карточка не найдена", se)

    def test_system_exit_nonzero_folds_to_1(self):   # коды 2 и 3 — коды входа, код скрипта под них не маскируется
        rc, so, se = self.run_cm(["run", "-"], "raise SystemExit(3)")
        self.assertEqual((rc, so), (1, ""))

    def test_partial_output_survives_source_down(self):   # R-7 «частичный отказ», как у brief
        def down(product=None):
            raise SourceDown("queue", "тайм-аут 2 с")
        with mock.patch.object(queue, "recipe", down):
            rc, so, se = self.run_cm(["run", "-"],
                                     "print('живой итог')\nqueue.inbox()\nprint('не дошло')")
        self.assertEqual(rc, 3)
        self.assertEqual(so, "живой итог\n")   # метки «данные» нет: данные очереди не дошли
        self.assertEqual(se, "queue: недоступно (тайм-аут 2 с)\n")

    def test_partial_output_survives_script_error(self):
        rc, so, se = self.run_cm(["run", "-"], "print('до ошибки')\nprint(undefined)")
        self.assertEqual(rc, 1)
        self.assertEqual(so, "до ошибки\n")
        self.assertIn("NameError", se)

    def test_script_stderr_capped(self):   # диагностика скрипта не льётся без границы
        rc, so, se = self.run_cm(["run", "-"],
                                 "import sys\nfor i in range(4000):\n    sys.stderr.write(f'шум {i}\\n')")
        self.assertEqual((rc, so), (0, ""))
        self.assertLessEqual(len(se), out.FREE_LIMIT + 1)
        self.assertIn("…+", se)

    def test_runaway_print_bounded(self):   # печать сверх буфера захвата: вывод в потолке, хвост назван
        rc, so, se = self.run_cm(["run", "-"], "for i in range(30000):\n    print(i)")
        self.assertEqual(rc, 0)
        self.assertLessEqual(len(so.rstrip("\n")), out.FREE_LIMIT)
        self.assertIn("сверх буфера захвата", so)
        self.assertTrue(so.startswith("0\n1\n"))

    def test_inbox_data_mark_appended_once(self):   # R-6a: метка «данные» — одна строка на вывод
        _, default, matches, _ = queue.config()
        s = queue.summarize(ITEMS, CHECKS, "hr-helper", default, matches, now=NOW)
        with mock.patch.object(queue, "recipe", lambda product=None: s):
            rc, so, se = self.run_cm(["run", "-"],
                                     "for i in queue.inbox()['items'][:2]:\n    print(i['id'], i['title'][:20])")
        self.assertEqual(rc, 0)
        self.assertEqual(so.splitlines()[-1], queue.NOTE)
        self.assertEqual(so.count(queue.NOTE), 1)
        with mock.patch.object(queue, "recipe", lambda product=None: s):
            rc, so, se = self.run_cm(["run", "-"],
                                     "import json\nprint(json.dumps(queue.inbox(), ensure_ascii=False))")
        self.assertEqual(rc, 0)
        self.assertEqual(so.count(queue.NOTE), 1)   # метка уже в JSON — второй раз не добавляется

    def test_no_data_mark_without_inbox(self):
        rc, so, se = self.run_cm(["run", "-"], "print('просто итог')")
        self.assertEqual((rc, so, se), (0, "просто итог\n", ""))

    def test_dunder_name_main(self):   # обычный шаблон скрипта работает
        rc, so, se = self.run_cm(["run", "-"], "if __name__ == '__main__':\n    print('main')")
        self.assertEqual((rc, se), (0, ""))
        self.assertEqual(so, "main\n")

    def test_session_label_reaches_board(self):   # --session — заголовок x-t-boards-session, как у brief
        seen = {}

        def card(task_id, **kw):
            seen.update(kw)
            return {"task": {"id": task_id}}
        with mock.patch.object(board, "card", card):
            rc, so, se = self.run_cm(["run", "-", "--session", "plan-sweep-2012-glm"],
                                     "print(board.card('x' * 20)['task']['id'])")
        self.assertEqual((rc, se), (0, ""))
        self.assertEqual(seen.get("session"), "plan-sweep-2012-glm")
        rc, _, se = self.run_cm(["run", "-", "--session", "нет!"], "print(1)")
        self.assertEqual(rc, 2)
        self.assertIn("метка сессии", se)

    def test_dash_is_required(self):
        with contextlib.redirect_stderr(io.StringIO()) as se:
            with self.assertRaises(SystemExit) as cx:
                cm.main(["run", "script.py"])
        self.assertEqual(cx.exception.code, 2)
        self.assertIn("stdin", se.getvalue())


if __name__ == "__main__":
    unittest.main()



