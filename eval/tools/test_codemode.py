#!/usr/bin/env python3
"""Тесты code mode C-1 (SE-159) и C-2 (SE-160, спека `docs/specs/code-mode.md`): AC-1 (`pr`), AC-2 (`inbox`), AC-4
(net, gh, R-3), AC-5 (R-7), AC-7. Без сети: подменённые opener, runner и transport, HTTP-сервер на 127.0.0.1
для переадресации, 503 и тайм-аута."""
import contextlib
import http.client
import http.server
import io
import json
import os
import re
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
from codemode import NotAllowed, SourceDown, gh, keys, net, out, pr, queue  # noqa: E402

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
        if path == "/slow":
            time.sleep(0.6)
        code = {"/redirect": 302, "/down": 503, "/auth": 401}.get(path, 200)
        self.send_response(code)
        if code == 302:
            self.send_header("Location", "https://evil.example/")
        self.end_headers()
        self.wfile.write(b'{"ok": 1}')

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


if __name__ == "__main__":
    unittest.main()



