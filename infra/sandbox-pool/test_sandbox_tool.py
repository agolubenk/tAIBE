#!/usr/bin/env python3
"""Tests of sandbox_tool.py (OPS-108). Unit tests use a fake docker; SANDBOX_POOL_DOCKER_TEST=1 adds real-docker tests
on a small image (python:3.12-slim + ipykernel). Run: python3 -I infra/sandbox-pool/test_sandbox_tool.py"""
import asyncio
import inspect
import json
import os
import subprocess
import sys
import time
import types
import unittest
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    import pydantic  # noqa: F401  (Open WebUI has it; CI may not)
except ImportError:
    shim = types.ModuleType("pydantic")

    class BaseModel:
        def __init__(self):
            for k, v in type(self).__dict__.items():
                if isinstance(v, tuple) and len(v) == 2 and v[0] == "field":
                    setattr(self, k, v[1]())

    def Field(default=None, default_factory=None, description=""):
        return ("field", default_factory or (lambda: default))

    setattr(shim, "BaseModel", BaseModel)
    setattr(shim, "Field", Field)
    sys.modules["pydantic"] = shim
import sandbox_tool as st  # noqa: E402


class FakeDocker:
    """ps/run/rm/exec of a docker CLI, in memory. `others` are containers of other users."""

    def __init__(self, others=0, up=True):
        self.containers = {f"{st.PREFIX}other{i:06d}": int(time.time()) for i in range(others)}
        self.hidden, self.stopped = set(), set()  # running but not seen by the first ps; stopped, not removed yet
        self.fail_exec = False
        self.calls, self.up, self.exec_out = [], up, json.dumps({"stdout": "42\n", "error": "", "cut": False,
                                                                  "interrupted": False})
        self.exec_delay, self.exec_script = 0.0, []  # slow exec yields the loop; scripted results per exec call
        self.exec_log, self.exec_active, self.exec_max = [], 0, 0

    async def __call__(self, *args, stdin_text=None, timeout_s=30):
        self.calls.append((args, stdin_text))
        if not self.up:
            return 1, "", "error during connect"
        cmd = args[0]
        if cmd == "ps":
            return 0, "".join(f"{n} {s}\n" for n, s in self.containers.items() if n not in self.hidden), ""
        if cmd == "run":
            name = args[args.index("--name") + 1]
            if name in self.containers or name in self.stopped:
                return 125, "", "Conflict. The container name is already in use"
            self.containers[name] = int(time.time())
            return 0, "abc\n", ""
        if cmd == "inspect":
            name = args[-1]
            if name in self.containers:
                return 0, "true\n", ""
            return (0, "false\n", "") if name in self.stopped else (1, "", "No such object")
        if cmd == "rm":
            self.containers.pop(args[-1], None)
            self.stopped.discard(args[-1])
            return 0, "", ""
        if cmd == "exec":
            if self.fail_exec or args[2] not in self.containers:
                return 1, "", "No such container"
            self.exec_log.append(stdin_text)
            self.exec_active += 1
            self.exec_max = max(self.exec_max, self.exec_active)
            try:
                if self.exec_delay:
                    await asyncio.sleep(self.exec_delay)
                out = self.exec_script.pop(0) if self.exec_script else self.exec_out
            finally:
                self.exec_active -= 1
            return 0, out + "\n", ""
        return 1, "", "unknown"

    def runs(self):
        return [a for a, _ in self.calls if a[0] == "run"]


def tool(fake, **valves):
    t = st.Tools()
    t._docker = fake
    for k, v in valves.items():
        setattr(t.valves, k, v)
    return t


def call(t, code="print(42)", user="u-1", events=None):
    async def emit(ev):
        if events is not None:
            events.append(ev["data"]["description"])
    return asyncio.run(t.run_python(code, __user__={"id": user}, __event_emitter__=emit))


class ToolTest(unittest.TestCase):
    def test_name_is_stable_per_user_and_hides_the_id(self):
        a, b = st.container_name("user-a"), st.container_name("user-b")
        self.assertEqual(a, st.container_name("user-a"))
        self.assertNotEqual(a, b)
        self.assertTrue(a.startswith(st.PREFIX) and "user" not in a and len(a) == len(st.PREFIX) + 12)

    def test_first_call_starts_an_isolated_container_and_sends_the_code_on_stdin(self):
        fake = FakeDocker()
        out = call(tool(fake), code="secret_code = 1")
        self.assertEqual(out, "42\n")
        run = fake.runs()[0]
        for flag, value in (("--network", "none"), ("--memory", "2560m"), ("--memory-swap", "2560m"),
                            ("--pids-limit", "256"), ("--security-opt", "no-new-privileges"), ("--cap-drop", "ALL"),
                            ("--user", "1000:100"), ("--workdir", "/home/jovyan"), ("--entrypoint", "timeout")):
            self.assertEqual(run[run.index(flag) + 1], value, flag)
        self.assertIn("--rm", run)
        self.assertIn("--read-only", run)
        self.assertIn("--no-healthcheck", run)
        self.assertEqual(run[run.index("--log-driver") + 1], "none")
        tmpfs = [run[i + 1] for i, a in enumerate(run) if a == "--tmpfs"]
        self.assertEqual(tmpfs, ["/tmp:size=256m,mode=1777", "/home/jovyan:size=1g,uid=1000,gid=100,mode=0700"])
        self.assertTrue(run[run.index("--entrypoint") + 2].startswith("quay.io/jupyter/scipy-notebook@sha256:"))
        image_at = run.index("--entrypoint") + 2
        self.assertEqual(run[image_at + 1:image_at + 5], ("-s", "KILL", str(60 * 60 + st.LIFE_GRACE), "python3"))
        self.assertEqual(run[-2:], (str(36 * 60), str(60 * 60)))
        execs = [(a, s) for a, s in fake.calls if a[0] == "exec"]
        self.assertEqual(execs[0][1], "secret_code = 1")
        self.assertTrue(all("secret_code" not in " ".join(a) for a, _ in fake.calls))

    def test_an_own_container_is_reused(self):
        fake = FakeDocker()
        t = tool(fake)
        call(t)
        call(t)
        self.assertEqual(len(fake.runs()), 1)

    def test_a_killed_kernel_or_a_failed_run_frees_the_slot(self):
        fake = FakeDocker()
        fake.exec_out = json.dumps({"stdout": "", "error": "", "cut": False, "interrupted": True, "killed": True})
        out = call(tool(fake))
        self.assertIn("песочница перезапущена", out)
        self.assertNotIn(st.container_name("u-1"), fake.containers)
        fake = FakeDocker()
        fake.fail_exec = True
        self.assertIn("Песочница снята", call(tool(fake)))
        self.assertNotIn(st.container_name("u-1"), fake.containers)
        fake = FakeDocker()
        fake.exec_out = json.dumps({"stdout": "", "error": "", "cut": False, "interrupted": False, "killed": True,
                                    "reason": "ready"})
        self.assertIn("ядро не ответило за 20 с", call(tool(fake)))

    def test_runs_of_one_user_are_queued_in_arrival_order_and_one_exec_at_a_time(self):
        fake = FakeDocker()
        t = tool(fake)
        call(t)  # the container is up
        fake.exec_delay, fake.exec_log = 0.05, []

        async def four():
            async def run(ch, delay):
                await asyncio.sleep(delay)
                return await t.run_python(f"print('{ch}')", __user__={"id": "u-1"})
            return await asyncio.gather(*[run(ch, i * 0.05) for i, ch in enumerate("ABCD")])
        self.assertEqual(asyncio.run(four()), ["42\n"] * 4)
        self.assertEqual(fake.exec_log, ["print('A')", "print('B')", "print('C')", "print('D')"])
        self.assertEqual(fake.exec_max, 1)
        self.assertEqual(st._RUNS, {})

    def test_a_container_removed_by_a_killed_run_is_not_revived_for_the_waiter(self):
        fake = FakeDocker()
        t = tool(fake)
        call(t)  # the container is up
        fake.exec_delay = 0.05
        fake.exec_script = [json.dumps({"stdout": "", "error": "", "cut": False, "interrupted": False,
                                        "killed": True})]

        async def two():
            first = asyncio.create_task(t.run_python("print('A')", __user__={"id": "u-1"}))
            await asyncio.sleep(0.02)
            second = await t.run_python("print('B')", __user__={"id": "u-1"})
            return await first, second
        first, second = asyncio.run(two())
        self.assertIn("песочница перезапущена", first)
        self.assertIn("No such container", second)
        self.assertIn("Песочница снята", second)
        self.assertEqual(len(fake.runs()), 1)  # the queued run is not executed on the lost state
        self.assertEqual(st._RUNS, {})

    def test_the_run_registry_holds_under_concurrent_acquire_and_release(self):
        fake = FakeDocker()
        t = tool(fake)
        call(t)
        fake.exec_delay = 0.005

        async def burst():
            for _ in range(2):
                await asyncio.gather(*[t.run_python("print(1)", __user__={"id": "u-1"}) for _ in range(20)])
        asyncio.run(burst())
        self.assertEqual(fake.exec_max, 1)
        self.assertEqual(st._RUNS, {})

    def test_a_busy_sandbox_keeps_the_container(self):
        fake = FakeDocker()
        fake.exec_out = json.dumps({"stdout": "", "error": "", "cut": False, "interrupted": False, "busy": True})
        self.assertIn("занята другим запуском", call(tool(fake)))
        self.assertIn(st.container_name("u-1"), fake.containers)

    def test_a_name_conflict_uses_a_running_container_and_replaces_a_stopped_one(self):
        name = st.container_name("u-1")
        fake = FakeDocker()
        fake.containers[name] = int(time.time())
        fake.hidden.add(name)  # another site process started it after our ps
        self.assertEqual(call(tool(fake)), "42\n")
        self.assertNotIn(("rm", "-f", name), [a for a, _ in fake.calls])
        fake = FakeDocker()
        fake.stopped.add(name)
        self.assertEqual(call(tool(fake)), "42\n")
        self.assertIn(("rm", "-f", name), [a for a, _ in fake.calls])
        self.assertEqual(len(fake.runs()), 2)

    def test_the_model_sees_only_run_python(self):
        # Open WebUI makes each public method of Tools a tool for the model (run_args leaked on 03.12)
        public = [n for n in dir(st.Tools) if not n.startswith("_") and inspect.isfunction(getattr(st.Tools, n))]
        self.assertEqual(public, ["run_python"])

    def test_a_full_pool_queues_the_user_and_tells_the_model_and_the_chat(self):
        fake, events = FakeDocker(others=4), []
        t = tool(fake, queue_wait=4)
        start = time.monotonic()
        out = call(t, events=events)
        self.assertGreaterEqual(time.monotonic() - start, 4)
        self.assertEqual(fake.runs(), [])
        self.assertIn("песочница занята", out)
        self.assertIn("в очереди", out)
        self.assertTrue(any(e.startswith("Запрос в очереди, место 1") for e in events), events)

    def test_a_slot_freed_during_the_wait_is_taken(self):
        fake = FakeDocker(others=4)
        t = tool(fake, queue_wait=20)

        async def scenario():
            task = asyncio.create_task(t.run_python("print(1)", __user__={"id": "u-9"}))
            await asyncio.sleep(1)
            fake.containers.popitem()
            return await task
        self.assertEqual(asyncio.run(scenario()), "42\n")
        self.assertEqual(len(fake.runs()), 1)

    def test_a_container_past_its_life_is_reaped_and_its_slot_reused(self):
        fake = FakeDocker(others=4)
        old = next(iter(fake.containers))
        fake.containers[old] = int(time.time()) - 60 * 60 - 301
        out = call(tool(fake, queue_wait=2))
        self.assertEqual(out, "42\n")
        self.assertIn((("rm", "-f", old), None), fake.calls)

    def test_two_users_cannot_both_take_the_last_slot(self):
        fake = FakeDocker(others=3)
        t = tool(fake, queue_wait=2)

        async def both():
            return await asyncio.gather(t.run_python("1", __user__={"id": "a"}),
                                        t.run_python("1", __user__={"id": "b"}))
        outs = asyncio.run(both())
        self.assertEqual(len(fake.runs()), 1)
        self.assertEqual(sorted("занята" in o for o in outs), [False, True])

    def test_docker_down_and_no_user_give_a_clear_answer(self):
        self.assertIn("не отвечает", call(tool(FakeDocker(up=False))))
        self.assertIn("нет пользователя", asyncio.run(st.Tools().run_python("1", __user__={})))

    def test_format_result_marks_cut_error_interrupt_and_a_failed_exec(self):
        res = json.dumps({"stdout": "x", "error": "NameError: y", "cut": True, "interrupted": True})
        text = st.format_result(0, res, "", 120)
        for part in ("x", "[вывод обрезан]", "Ошибка: NameError: y", "[прервано: дольше 120 с]"):
            self.assertIn(part, text)
        self.assertIn("No such container", st.format_result(1, "", "No such container", 120))


IMAGE = "taibe-sbx-test:py3.12"


@unittest.skipUnless(os.environ.get("SANDBOX_POOL_DOCKER_TEST") == "1", "SANDBOX_POOL_DOCKER_TEST=1 runs docker")
class DockerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        dockerfile = ("FROM python:3.12-slim\nRUN pip install --no-cache-dir ipykernel jupyter_client"
                      " && python -m ipykernel install\nRUN useradd -m -u 1000 jovyan\nUSER jovyan\n")
        subprocess.run(["docker", "build", "-q", "-t", IMAGE, "-"], input=dockerfile, text=True, check=True,
                       capture_output=True)

    def setUp(self):
        self.users = [f"test-{uuid.uuid4().hex}" for _ in range(2)]

    def tearDown(self):
        for u in self.users:
            subprocess.run(["docker", "rm", "-f", st.container_name(u)], capture_output=True)

    def tool(self, **valves):
        base = {"docker": "docker", "image": IMAGE, "memory": "512m", "cpus": "1", "home_size": "64m",
                "tmp_size": "32m"}
        t = st.Tools()
        for k, v in {**base, **valves}.items():
            setattr(t.valves, k, v)
        return t

    def run_code(self, t, code, user):
        return asyncio.run(t.run_python(code, __user__={"id": user}))

    def test_state_lives_per_user_and_the_sandbox_has_no_network(self):
        t, (a, b) = self.tool(), self.users
        self.assertEqual(self.run_code(t, "x = 7\nn = open('f.txt', 'w').write('mine')", a), "(вывода нет)")
        self.assertEqual(self.run_code(t, "print(x, open('f.txt').read())", a).strip(), "7 mine")
        other = self.run_code(t, "import os\nprint(os.path.exists('f.txt'), 'x' in globals())", b)
        self.assertEqual(other.strip(), "False False")
        net = self.run_code(t, "import socket\ntry:\n    socket.create_connection(('1.1.1.1', 443), 3)\n"
                               "    print('open')\nexcept OSError as e:\n    print('closed', type(e).__name__)", a)
        self.assertTrue(net.startswith("closed"), net)

    def test_the_disk_is_capped_and_the_image_is_read_only(self):
        t, a = self.tool(), self.users[0]
        code = ("import errno, os\ndef w(path, mb):\n    try:\n        with open(path, 'wb') as f:\n"
                "            for _ in range(mb):\n                f.write(b'0' * 2**20)\n        return 'ok'\n"
                "    except OSError as e:\n        return errno.errorcode[e.errno]\n"
                "print(w(os.path.expanduser('~/big'), 100), w('/tmp/big', 100), w('/big', 1),"
                " bool(os.statvfs('/').f_flag & os.ST_RDONLY))")
        self.assertEqual(self.run_code(t, code, a).split(), ["ENOSPC", "ENOSPC", "EROFS", "True"])
        self.assertEqual(self.run_code(t, "print(1 + 1)", a).strip(), "2")  # the full disk did not break the kernel

    def test_pid_1_ends_the_container_when_the_watchdog_is_stopped(self):
        grace, st.LIFE_GRACE = st.LIFE_GRACE, 5
        self.addCleanup(setattr, st, "LIFE_GRACE", grace)
        t, a = self.tool(life_minutes=0.25), self.users[0]
        start = time.monotonic()
        out = self.run_code(t, "import os, signal, time\nos.kill(1, signal.SIGSTOP)\nos.kill(os.getppid(), signal.SIGSTOP)\n"
                               "state = '?'\nfor _ in range(100):\n"
                               "    state = open(f'/proc/{os.getppid()}/status').read().split('State:')[1].split()[0]\n"
                               "    if state in ('T', 't'):\n        break\n    time.sleep(0.05)\nprint(state)", a)
        self.assertIn(out.strip(), ("T", "t"), "the watchdog is not stopped")
        name, ps = st.container_name(a), "?"
        while time.monotonic() - start < 60:
            time.sleep(1)
            ps = subprocess.run(["docker", "ps", "-a", "-q", "--filter", f"name={name}"], capture_output=True,
                                text=True).stdout.strip()
            if not ps:
                break
        self.assertEqual(ps, "", "the container outlived LIFE + grace with a stopped watchdog")
        self.assertGreaterEqual(time.monotonic() - start, 15)

    def test_code_that_catches_the_interrupt_gets_a_new_sandbox(self):
        t, a = self.tool(run_timeout=3), self.users[0]
        start = time.monotonic()
        out = self.run_code(t, "import time\nwhile True:\n    try:\n        time.sleep(1)\n"
                               "    except KeyboardInterrupt:\n        pass", a)
        self.assertIn("песочница перезапущена", out)
        self.assertLess(time.monotonic() - start, 20)
        ps = subprocess.run(["docker", "ps", "-a", "-q", "--filter", f"name={st.container_name(a)}"],
                            capture_output=True, text=True).stdout.strip()
        self.assertEqual(ps, "", "the broken container still holds a slot")
        self.assertEqual(self.run_code(t, "print('second')", a).strip(), "second")

    def test_four_runs_of_one_user_go_in_order(self):
        t, a = self.tool(run_timeout=30), self.users[0]
        self.assertEqual(self.run_code(t, "order = []", a), "(вывода нет)")

        async def four():
            async def run(ch, delay):
                await asyncio.sleep(delay)
                return await t.run_python(f"import time\ntime.sleep(1)\norder.append('{ch}')\nprint('{ch}')",
                                          __user__={"id": a})
            return await asyncio.gather(*[run(ch, i * 0.5) for i, ch in enumerate("ABCD")])
        self.assertEqual(asyncio.run(four()), ["A\n", "B\n", "C\n", "D\n"])
        self.assertEqual(self.run_code(t, "print(''.join(order))", a).strip(), "ABCD")

    def test_two_runs_of_one_user_take_turns_and_keep_the_state(self):
        t, a = self.tool(run_timeout=60), self.users[0]
        self.assertEqual(self.run_code(t, "x = 41", a), "(вывода нет)")

        async def both():
            first = asyncio.create_task(t.run_python("import time\ntime.sleep(25)\nprint('A done', x)",
                                                     __user__={"id": a}))
            await asyncio.sleep(3)
            second = await t.run_python("print('B', x)", __user__={"id": a})
            return await first, second
        first, second = asyncio.run(both())
        self.assertEqual(first.strip(), "A done 41")
        self.assertEqual(second.strip(), "B 41")
        self.assertEqual(self.run_code(t, "print(globals().get('x'))", a).strip(), "41")

    def test_a_long_run_is_interrupted_and_the_kernel_survives(self):
        t, a = self.tool(run_timeout=3), self.users[0]
        out = self.run_code(t, "y = 1\nwhile True:\n    pass", a)
        self.assertIn("прервано", out)
        self.assertEqual(self.run_code(t, "print(y)", a).strip(), "1")

    def test_an_idle_container_removes_itself(self):
        t, a = self.tool(idle_minutes=0.1), self.users[0]
        self.assertEqual(self.run_code(t, "print(1)", a).strip(), "1")
        name, ps = st.container_name(a), "?"
        for _ in range(30):
            time.sleep(1)
            ps = subprocess.run(["docker", "ps", "-a", "-q", "--filter", f"name={name}"], capture_output=True,
                                text=True).stdout.strip()
            if not ps:
                break
        self.assertEqual(ps, "", "the container is still there after 30 s idle")


if __name__ == "__main__":
    unittest.main()
