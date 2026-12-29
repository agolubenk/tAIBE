"""SE-115: отметка автопередачи (PUT /relay) продукта, пока tap координатора свежий. Тесты контракта (спека листьев
v0.6: тесты пишет Claude, код — модель). Запуск: python3 -I eval/nerve/test_relay_beat.py"""
import copy
import json
import os
import shutil
import sys
import tempfile
import unittest
from datetime import timedelta
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается
import relay_beat as m  # noqa: E402
import sessions_feed  # noqa: E402
from journal import read_from  # noqa: E402
from test_nerve import CFG, FakeCtx  # noqa: E402

NOW = 1_800_000_000.0


class Ctx:
    """Поля Ctx Нерва, которые читает relay_beat: cfg, state, state_dir, peers, oq_token()."""

    def __init__(self, state_dir, relay=None, token="tok", url="https://q.example/"):
        queue = {"url": url}
        if relay is not None:
            queue["relay_beat"] = relay
        self.cfg = {"queue": queue}
        self.state, self.state_dir, self.peers, self._token = {}, state_dir, None, token

    def oq_token(self):
        return self._token


class FakeRun:
    """Подмена sources.run: запоминает вызов и тело файла --data-binary в момент вызова."""

    def __init__(self, codes=None):
        self.calls, self.codes = [], list(codes or [])

    def __call__(self, cmd, stdin=None, timeout=30):
        path = cmd[cmd.index("--data-binary") + 1][1:]
        with open(path, encoding="utf-8") as fh:
            payload = json.load(fh)
        self.calls.append({"cmd": cmd, "stdin": stdin, "payload": payload, "path": path})
        code = self.codes.pop(0) if self.codes else 0
        return code, "{}", "" if code == 0 else "curl: (22) The requested URL returned error: 403"


class RelayBeatTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.hr, self.tb = os.path.join(self.tmp, "hr"), os.path.join(self.tmp, "taibe")
        os.makedirs(self.hr)
        os.makedirs(self.tb)
        self.saved = m.sources.run
        self.run = m.sources.run = FakeRun()
        self.ages = {}                      # path -> возраст файла tap в секундах

    def tearDown(self):
        m.sources.run = self.saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    def mtime(self, path):
        if path not in self.ages:
            raise FileNotFoundError(path)
        return NOW - self.ages[path]

    def tap(self, folder, age):
        self.ages[os.path.join(folder, "tap-coord.json")] = age

    def test_constants(self):
        self.assertEqual((m.RELAY_API, m.SESSION, m.TAP_FILE, m.TAP_FRESH_S, m.BEAT_S),
                         ("/api/oq/v1/relay", "nerve-coord", "tap-coord.json", 120, 60))

    def test_tap_age(self):
        path = os.path.join(self.hr, "tap-coord.json")
        self.assertIsNone(m.tap_age(path, NOW, self.mtime))
        self.ages[path] = 42.5
        self.assertEqual(m.tap_age(path, NOW, self.mtime), 42.5)

    def test_tap_age_reads_the_real_file_by_default(self):
        path = os.path.join(self.hr, "tap-coord.json")
        self.assertIsNone(m.tap_age(path, NOW))
        with open(path, "w") as fh:
            fh.write("{}")
        os.utime(path, (NOW - 10, NOW - 10))
        self.assertAlmostEqual(m.tap_age(path, NOW), 10, delta=0.01)

    def test_due(self):
        cases = [((0, None, NOW), True), ((119.9, None, NOW), True), ((120, None, NOW), False),
                 ((None, None, NOW), False), ((5, NOW - 59, NOW), False), ((5, NOW - 60, NOW), True),
                 ((5, 0, NOW), True)]
        for args, want in cases:
            self.assertIs(m.due(*args), want, args)

    def test_body(self):
        self.assertEqual(m.body("hr-helper"), {"session": "nerve-coord", "relayed": [], "product": "hr-helper"})

    def test_put_exact_call_and_payload_removed(self):
        ctx = Ctx(self.hr, token="secret-1", url="https://q.example/")
        m.put(ctx, "hr-helper")
        (call,) = self.run.calls
        self.assertEqual(call["cmd"], ["curl", "-sS", "-f", "-m", "20", "-X", "PUT", "-H", "@-", "-H",
                                       "Content-Type: application/json", "--data-binary",
                                       "@" + os.path.join(self.hr, "relay-beat.json"),
                                       "https://q.example/api/oq/v1/relay"])
        self.assertEqual(call["stdin"], "Authorization: Bearer secret-1\n")
        self.assertEqual(call["payload"], {"session": "nerve-coord", "relayed": [], "product": "hr-helper"})
        self.assertFalse(os.path.exists(call["path"]))

    def test_put_failure_raises_and_removes_payload(self):
        self.run.codes = [22]
        with self.assertRaises(RuntimeError) as ctx:
            m.put(Ctx(self.hr), "hr-helper")
        self.assertEqual(str(ctx.exception),
                         "PUT /api/oq/v1/relay hr-helper: curl: (22) The requested URL returned error: 403")
        self.assertFalse(os.path.exists(os.path.join(self.hr, "relay-beat.json")))

    def test_publish_marks_only_products_with_relay_beat_and_fresh_tap(self):
        ctx = Ctx(self.hr, relay="hr-helper", token="hr-token")
        ctx.peers = {"taibe": Ctx(self.tb, token="tb-token")}
        self.tap(self.hr, 15)
        self.tap(self.tb, 15)
        self.assertEqual(m.publish(ctx, NOW, self.mtime), ["hr-helper"])
        (call,) = self.run.calls
        self.assertEqual(call["stdin"], "Authorization: Bearer hr-token\n")
        self.assertEqual(ctx.state["relay_beat"], {"hr-helper": int(NOW)})

    def test_publish_uses_the_peer_context_token_and_folder(self):
        ctx = Ctx(self.hr)
        ctx.peers = {"taibe": Ctx(self.tb, relay="taibe", token="tb-token")}
        self.tap(self.tb, 3)
        self.assertEqual(m.publish(ctx, NOW, self.mtime), ["taibe"])
        (call,) = self.run.calls
        self.assertEqual(call["stdin"], "Authorization: Bearer tb-token\n")
        self.assertEqual(call["path"], os.path.join(self.tb, "relay-beat.json"))
        self.assertEqual(ctx.state["relay_beat"], {"taibe": int(NOW)})
        self.assertEqual(ctx.peers["taibe"].state, {})

    def test_publish_once_a_minute(self):
        ctx = Ctx(self.hr, relay="hr-helper")
        self.tap(self.hr, 1)
        self.assertEqual(m.publish(ctx, NOW, self.mtime), ["hr-helper"])
        self.assertEqual(m.publish(ctx, NOW + 59, self.mtime), [])
        self.assertEqual(m.publish(ctx, NOW + 60, self.mtime), ["hr-helper"])
        self.assertEqual(len(self.run.calls), 2)

    def test_publish_stale_or_missing_tap_sends_nothing(self):
        ctx = Ctx(self.hr, relay="hr-helper")
        self.assertEqual(m.publish(ctx, NOW, self.mtime), [])
        self.tap(self.hr, 120)
        self.assertEqual(m.publish(ctx, NOW, self.mtime), [])
        self.assertEqual(self.run.calls, [])
        self.assertEqual(ctx.state.get("relay_beat"), {})

    def test_publish_ignores_empty_or_non_string_relay_beat(self):
        ctx = Ctx(self.hr, relay="")
        ctx.peers = {"a": Ctx(self.tb, relay=True)}
        ctx.peers["b"] = Ctx(self.tb)
        ctx.peers["b"].cfg = {}
        self.tap(self.hr, 1)
        self.tap(self.tb, 1)
        self.assertEqual(m.publish(ctx, NOW, self.mtime), [])
        self.assertEqual(self.run.calls, [])

    def test_publish_failure_of_one_product_does_not_stop_others(self):
        ctx = Ctx(self.hr, relay="hr-helper")
        ctx.peers = {"taibe": Ctx(self.tb, relay="taibe")}
        self.tap(self.hr, 1)
        self.tap(self.tb, 1)
        self.run.codes = [22, 0]
        with self.assertRaises(RuntimeError) as err:
            m.publish(ctx, NOW, self.mtime)
        self.assertEqual(str(err.exception),
                         "hr-helper: PUT /api/oq/v1/relay hr-helper: curl: (22) The requested URL returned error: 403")
        self.assertEqual(len(self.run.calls), 2)
        self.assertEqual(ctx.state["relay_beat"], {"taibe": int(NOW)})

    def test_publish_default_now_is_the_clock(self):
        ctx = Ctx(self.hr, relay="hr-helper")
        path = os.path.join(self.hr, "tap-coord.json")
        with open(path, "w") as fh:
            fh.write("{}")
        self.assertEqual(m.publish(ctx), ["hr-helper"])
        self.assertGreater(ctx.state["relay_beat"]["hr-helper"], NOW - 10 ** 9)


class PollSystemTest(unittest.TestCase):
    """Вызов из прохода Нерва (sources.poll_system), без нового задания launchd: только при доставке; сбой метки —
    nerve.error release раз в сутки на вид сбоя; сбой снимка сессий метку не отменяет."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ctx = FakeCtx(tmp.name)
        self.ctx.cfg = copy.deepcopy(CFG)
        self.ctx.cfg["system"].update(hub_health="http://h/health", serena_mcp=[], launch_agents=[])

    def poll(self, publish, feed=None, passes=1):
        with mock.patch.object(m.sources.shutil, "which", return_value=None), \
                mock.patch.object(m.sources, "_http_code", return_value="200"), \
                mock.patch.object(m.sources.hub_probe, "poll"), \
                mock.patch.object(sessions_feed, "publish", side_effect=feed), \
                mock.patch.object(m, "publish", side_effect=publish) as pub:
            for _ in range(passes):
                m.sources.poll_system(self.ctx)
                self.ctx.now += timedelta(minutes=1)
        errs = [(r["to"], r["text"]) for r in read_from(self.ctx.journal.path, 0)[0] if r["kind"] == "nerve.error"]
        return pub.call_count, errs

    def test_no_mark_without_delivery(self):
        self.assertEqual(self.poll(lambda ctx: []), (0, []))

    def test_each_pass_calls_publish_with_the_context(self):
        self.ctx.deliver = True
        seen = []
        self.assertEqual(self.poll(seen.append, passes=2), (2, []))
        self.assertEqual(seen, [self.ctx, self.ctx])

    def test_failure_is_reported_once_a_day_and_the_feed_failure_does_not_stop_the_mark(self):
        self.ctx.deliver = True
        calls, errs = self.poll(RuntimeError("hr-helper: PUT /api/oq/v1/relay hr-helper: 403"), feed=OSError("no ps"),
                                passes=2)
        self.assertEqual(calls, 2)
        self.assertEqual(errs, [(["release"], "снимок сессий для /queue не отправлен: OSError: no ps"),
                                (["release"], "метка /relay не отправлена: RuntimeError: hr-helper: PUT "
                                              "/api/oq/v1/relay hr-helper: 403")])


if __name__ == "__main__":
    unittest.main()
