"""
title: Песочница
description: Python-песочница на сервере: свой контейнер у каждого пользователя, без сети, переменные и файлы живут всю сессию.
version: 0.1.0
"""
# Open WebUI tool (Workspace -> Tools) of ai.hrhrm-v2.com. Card OPS-108, owner decision d-taibe-sandbox-pool-0312 = B.
#
# Each user gets a container `taibe-sbx-<sha256(user id)[:12]>` on the Docker of the service host:
#   --network none (no host, no Ollama, no internet), read-only image with tmpfs home and /tmp inside the memory
#   limit (no write to the host disk), pids limit, no capabilities, no new privileges, --rm.
# The main process of the container starts one IPython kernel and is its watchdog: it exits after IDLE minutes without
# a run or after LIFE minutes in total, and --rm removes the container. PID 1 is `timeout -s KILL LIFE+1m`: user code
# cannot stop it, so a stopped watchdog cannot hold a slot; the tool also reaps containers older than LIFE+5 min.
# A run goes in by `docker exec -i <name> python3 -c RUNNER`; the code goes over stdin, never on a command line.
# Runs of one user queue in the site process: one `docker exec` per container name at a time (asyncio.Lock, waiters in
# arrival order, the event loop waits instead of a worker thread); the flock inside the container stays for a second
# process of the site.
# At most MAX containers run at once. A user without a container waits up to QUEUE_WAIT seconds: the chat shows
# "Запрос в очереди, место N"; if no slot frees, the model gets "песочница занята" and tells the user.
# The tool runs inside the Open WebUI process: docker calls go to a worker thread, the event loop of the chat never
# blocks. Tests: infra/sandbox-pool/test_sandbox_tool.py. Install: infra/sandbox-pool/deploy.py.
import asyncio
import contextlib
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from typing import Optional

from pydantic import BaseModel, Field

PREFIX = "taibe-sbx-"
# Pinned: the digest the service host pulled on 02.12 (c-taibe-docker-host-0212); no pull on a user's first call.
LIFE_GRACE = 60  # seconds after LIFE when PID 1 (`timeout -s KILL`) ends the container whatever the watchdog does
IMAGE = "quay.io/jupyter/scipy-notebook@sha256:930631cbbdacb3e7e1dea72a28f20f694e641475534ebdf4a16964b62fcd562c"
LABEL = "taibe.sbx"

# Main process of a container: one kernel, the watchdog. argv: idle seconds, life seconds.
MAIN = r'''
import json, os, sys, time
from jupyter_client import KernelManager
idle_s, life_s = int(sys.argv[1]), int(sys.argv[2])
os.makedirs("/tmp/sbx", exist_ok=True)
touch = "/tmp/sbx/last_run"
open(touch, "a").close()
km = KernelManager(kernel_name="python3")
km.start_kernel(cwd=os.path.expanduser("~"), extra_arguments=["--HistoryManager.enabled=False"])  # no sqlite in home
pid = km.provisioner.process.pid
tmp = "/tmp/sbx/kernel.tmp"
with open(tmp, "w") as fh:
    json.dump({"conn": km.connection_file, "pid": pid}, fh)
os.replace(tmp, "/tmp/sbx/kernel.json")
start = time.time()
while True:
    time.sleep(5)
    now = time.time()
    if now - os.path.getmtime(touch) > idle_s or now - start > life_s or not km.is_alive():
        break
km.shutdown_kernel(now=True)
'''

# One run inside the container: code on stdin, a JSON result on stdout. argv: timeout seconds, output limit chars.
RUNNER = r'''
import fcntl, json, os, signal, sys, time
from jupyter_client import BlockingKernelClient
timeout_s, limit = int(sys.argv[1]), int(sys.argv[2])
code = sys.stdin.read()
touch = "/tmp/sbx/last_run"
for _ in range(100):
    if os.path.exists("/tmp/sbx/kernel.json"):
        break
    time.sleep(0.2)
info = json.load(open("/tmp/sbx/kernel.json"))
os.utime(touch)


def kill_kernel():
    # the kernel ignores SIGINT (code catches KeyboardInterrupt) or does not answer: the tool removes the container
    try:
        os.kill(info["pid"], signal.SIGKILL)
    except OSError:
        pass


# one run at a time per sandbox: a second chat or a parallel call of the same user waits for the first run
lock = open("/tmp/sbx/run.lock", "w")
lock_until = time.time() + timeout_s + 10
while True:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except OSError:
        if time.time() > lock_until:
            print(json.dumps({"stdout": "", "error": "", "cut": False, "interrupted": False, "busy": True}))
            sys.exit(0)
        time.sleep(0.2)
kc = BlockingKernelClient(connection_file=info["conn"])
kc.load_connection_file()
kc.start_channels()
try:
    kc.wait_for_ready(timeout=20)  # no other run holds the kernel now: no answer means a dead kernel
except Exception:
    kill_kernel()
    print(json.dumps({"stdout": "", "error": "", "cut": False, "interrupted": False, "killed": True,
                      "reason": "ready"}))
    sys.exit(0)
msg_id = kc.execute(code, store_history=True)
out, size, error, cut = [], 0, "", False
deadline = time.time() + timeout_s
interrupted = killed = False
while True:
    left = deadline - time.time()
    if left <= 0:
        if interrupted:  # no idle 5 s after SIGINT
            kill_kernel()
            killed = True
            break
        os.kill(info["pid"], signal.SIGINT)
        interrupted, deadline = True, time.time() + 5
        continue
    try:
        msg = kc.get_iopub_msg(timeout=left)
    except Exception:
        continue
    if msg.get("parent_header", {}).get("msg_id") != msg_id:
        continue
    kind, content = msg["msg_type"], msg["content"]
    piece = ""
    if kind == "stream":
        piece = content.get("text", "")
    elif kind in ("execute_result", "display_data"):
        piece = content.get("data", {}).get("text/plain", "") + "\n"
    elif kind == "error":
        error = content.get("ename", "") + ": " + content.get("evalue", "")
    elif kind == "status" and content.get("execution_state") == "idle":
        break
    if piece and size <= limit:  # keep at most limit + one piece in memory
        out.append(piece)
        size += len(piece)
text = "".join(out)
if len(text) > limit:
    text, cut = text[:limit], True
os.utime(touch)
print(json.dumps({"stdout": text, "error": error, "cut": cut, "interrupted": interrupted, "killed": killed}))
'''


def container_name(user_id: str) -> str:
    return PREFIX + hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:12]


def default_docker() -> str:
    found = shutil.which("docker")
    if found:
        return found
    base = os.environ.get("ProgramFiles", r"C:\Program Files")
    return os.path.join(base, "Docker", "Docker", "resources", "bin", "docker.exe")


def _run(args, stdin_text, timeout_s):
    flags = 0x08000000 if sys.platform == "win32" else 0  # CREATE_NO_WINDOW
    try:
        res = subprocess.run(args, input=stdin_text, capture_output=True, text=True, encoding="utf-8",
                             errors="replace", timeout=timeout_s, creationflags=flags)
        return res.returncode, res.stdout, res.stderr
    except subprocess.TimeoutExpired:
        return 124, "", f"timeout {timeout_s} s"
    except OSError as e:
        return 127, "", str(e)


_CREATE = asyncio.Lock()   # count + create is one step: two users cannot both take the last slot
_WAITING: list = []        # tickets of users without a container, oldest first
_RUNS: dict = {}           # container name -> [asyncio.Lock, runs that hold or wait for it] in this site process


def _run_done(name, entry, held):
    if held:
        entry[0].release()
    entry[1] -= 1
    if entry[1] == 0 and _RUNS.get(name) is entry:
        del _RUNS[name]


@contextlib.asynccontextmanager
async def _run_guard(name):
    """One `docker exec` per container in this site process; waiters wake in arrival order, in the event loop."""
    entry = _RUNS.get(name)
    if entry is None:
        entry = _RUNS[name] = [asyncio.Lock(), 0]
    entry[1] += 1
    try:
        await entry[0].acquire()
    except BaseException:
        _run_done(name, entry, False)
        raise
    try:
        yield
    finally:
        _run_done(name, entry, True)


class Tools:
    class Valves(BaseModel):
        docker: str = Field(default_factory=default_docker, description="Путь к docker на хосте сервиса")
        image: str = Field(default=IMAGE, description="Образ песочницы (python3 + jupyter_client), закреплён по digest")
        max_containers: int = Field(default=4, description="Контейнеров одновременно")
        memory: str = Field(default="2560m", description="Память на контейнер, вместе с tmpfs (4 x 2,5 ГБ в WSL 12 ГБ)")
        home_size: str = Field(default="1g", description="Диск пользователя: tmpfs домашней папки")
        tmp_size: str = Field(default="256m", description="tmpfs /tmp")
        user: str = Field(default="1000:100", description="uid:gid процесса в контейнере")
        home: str = Field(default="/home/jovyan", description="Домашняя папка пользователя образа")
        cpus: str = Field(default="2", description="CPU на контейнер")
        idle_minutes: float = Field(default=36, description="Снять контейнер после стольких минут без запуска")
        life_minutes: float = Field(default=60, description="Предел жизни контейнера, минут")
        run_timeout: int = Field(default=120, description="Предел одного запуска, секунд")
        queue_wait: int = Field(default=50, description="Сколько ждать места в очереди, секунд")
        output_limit: int = Field(default=20000, description="Предел вывода, символов")

    def __init__(self):
        self.valves = self.Valves()

    async def _docker(self, *args, stdin_text=None, timeout_s=30):
        return await asyncio.to_thread(_run, [self.valves.docker, *args], stdin_text, timeout_s)

    async def _containers(self):
        """[(name, start epoch)] of the running sandboxes; None if Docker does not answer."""
        rc, out, _ = await self._docker("ps", "--filter", f"label={LABEL}=1",
                                        "--format", '{{.Names}} {{.Label "taibe.sbx.start"}}')
        if rc != 0:
            return None
        rows = []
        for line in out.splitlines():
            parts = line.split()
            if parts and parts[0].startswith(PREFIX):
                rows.append((parts[0], int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0))
        return rows

    async def _reap(self, rows):
        """Remove containers past their life (+5 min grace); the watchdog inside may be stopped by user code."""
        limit = int(self.valves.life_minutes * 60) + 300
        now, alive = int(time.time()), []
        for name, start in rows:
            if start and now - start > limit:
                await self._docker("rm", "-f", name)
            else:
                alive.append((name, start))
        return alive

    def _run_args(self, name):
        """`docker run` of a sandbox. Disk: the image is read-only, home and /tmp are tmpfs inside the memory limit.
        Life: `timeout` is PID 1 — user code cannot stop PID 1 of its namespace, so the hard limit holds even if the
        watchdog (same uid as the kernel) is stopped."""
        v = self.valves
        uid, _, gid = v.user.partition(":")
        idle_s, life_s = int(v.idle_minutes * 60), int(v.life_minutes * 60)
        return ["run", "-d", "--rm", "--no-healthcheck", "--name", name, "--label", f"{LABEL}=1",
                "--label", f"taibe.sbx.start={int(time.time())}", "--network", "none", "--log-driver", "none",
                "--user", v.user, "--workdir", v.home, "--read-only", "--tmpfs", f"/tmp:size={v.tmp_size},mode=1777",
                "--tmpfs", f"{v.home}:size={v.home_size},uid={uid},gid={gid or uid},mode=0700",
                "--memory", v.memory, "--memory-swap", v.memory, "--cpus", v.cpus, "--pids-limit", "256",
                "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
                "--entrypoint", "timeout", v.image, "-s", "KILL", str(life_s + LIFE_GRACE),
                "python3", "-c", MAIN, str(idle_s), str(life_s)]

    async def _start(self, name):
        rc, _, err = await self._docker(*self._run_args(name), timeout_s=120)
        if rc != 0 and "Conflict" in err:
            # the name exists: running (another process of the site started it) -> use it;
            # stopped and not removed yet (--rm runs after exit) -> remove it and start again
            irc, state, _ = await self._docker("inspect", "-f", "{{.State.Running}}", name)
            if irc == 0 and state.strip() == "true":
                return True, ""
            await self._docker("rm", "-f", name)
            rc, _, err = await self._docker(*self._run_args(name), timeout_s=120)
        return rc == 0, err

    async def _slot(self, name, status):
        """Own container ready -> (True, ""). No slot in QUEUE_WAIT -> (False, reason)."""
        ticket = object()
        deadline = time.monotonic() + self.valves.queue_wait
        try:
            while True:
                async with _CREATE:
                    rows = await self._containers()
                    if rows is None:
                        return False, "Docker на сервере не отвечает (Docker Desktop не запущен)"
                    rows = await self._reap(rows)
                    names = [n for n, _ in rows]
                    if name in names:
                        return True, ""
                    if ticket in _WAITING:
                        first = _WAITING[0] is ticket
                    else:
                        first = not _WAITING
                    if len(names) < self.valves.max_containers and first:
                        ok, err = await self._start(name)
                        return (True, "") if ok else (False, "контейнер не запустился: " + err.strip()[:300])
                    if ticket not in _WAITING:
                        _WAITING.append(ticket)
                    place = _WAITING.index(ticket) + 1
                if time.monotonic() >= deadline:
                    return False, (f"песочница занята: все {self.valves.max_containers} места заняты, "
                                   f"запрос ждал {self.valves.queue_wait} с")
                await status(f"Запрос в очереди, место {place}. Песочниц занято: {len(names)}", False)
                await asyncio.sleep(3)
        finally:
            if ticket in _WAITING:
                _WAITING.remove(ticket)

    async def run_python(self, code: str, __user__: Optional[dict] = None, __event_emitter__=None) -> str:
        """
        Run Python code in the user's own server sandbox and return its output.
        The sandbox keeps variables and files between calls of the same user for up to one hour.
        It has numpy, pandas, scipy, matplotlib and scikit-learn. It has no network: no pip install, no downloads.
        :param code: Python code to run. Print what you need to see.
        """
        async def status(text, done):
            if __event_emitter__:
                await __event_emitter__({"type": "status", "data": {"description": text, "done": done}})

        user_id = (__user__ or {}).get("id") or ""
        if not user_id:
            return "Песочница: нет пользователя в вызове — запустить код нельзя."
        name = container_name(user_id)
        ok, why = await self._slot(name, status)
        if not ok:
            await status("Песочница: " + why, True)
            return ("Песочница: " + why + ". Скажи пользователю, что запрос в очереди, "
                    "и повтори вызов через минуту.")
        v = self.valves

        async def exec_once():
            return await self._docker("exec", "-i", name, "python3", "-c", RUNNER, str(v.run_timeout),
                                      str(v.output_limit), stdin_text=code,
                                      timeout_s=2 * v.run_timeout + 60)  # lock wait + ready + run + SIGINT

        recreated = False
        async with _run_guard(name):
            await status("Песочница: выполняю код", False)
            rc, out, err = await exec_once()
            if rc != 0 and "No such container" in err:
                # the previous run removed this container (killed kernel) or its life ended: take a slot again
                ok, why = await self._slot(name, status)
                if not ok:
                    await status("Песочница: " + why, True)
                    return ("Песочница: " + why + ". Скажи пользователю, что запрос в очереди, "
                            "и повтори вызов через минуту.")
                rc, out, err = await exec_once()
                recreated = True
            if rc != 0 or '"killed": true' in (out.strip().splitlines() or [""])[-1]:
                # the kernel is dead or busy for good: free the slot now, the next call starts a clean sandbox
                await self._docker("rm", "-f", name)
        await status("Песочница: готово", True)
        text = format_result(rc, out, err, v.run_timeout)
        if recreated and rc == 0:
            text += ("\n[песочница была пересоздана: прошлый запуск остановил её — переменные и файлы потеряны, "
                     "следующий вызов начнёт с чистой песочницы]")
        return text


def format_result(rc, out, err, run_timeout):
    """Text for the model from one `docker exec` of RUNNER."""
    if rc != 0:
        return ("Песочница: запуск не прошёл (код " + str(rc) + "): " + err.strip()[-600:] +
                ". Песочница снята, следующий вызов поднимет новую — переменные и файлы придётся создать заново.")
    try:
        res = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return "Песочница: непонятный ответ: " + out[-600:]
    parts = [res.get("stdout") or "(вывода нет)"]
    if res.get("cut"):
        parts.append("[вывод обрезан]")
    if res.get("error"):
        parts.append("Ошибка: " + res["error"])
    if res.get("busy"):
        return ("Песочница занята другим запуском этого же пользователя (второй чат или параллельный вызов), он ещё идёт. "
                "Повтори вызов, когда он закончится.")
    if res.get("killed") and res.get("reason") == "ready":
        parts.append("[ядро не ответило за 20 с — песочница перезапущена, переменные и файлы потеряны; "
                     "следующий вызов начнёт с чистой песочницы]")
    elif res.get("killed"):
        parts.append(f"[прервано: дольше {run_timeout} с, код не остановился по прерыванию — песочница перезапущена, "
                     "переменные и файлы потеряны; следующий вызов начнёт с чистой песочницы]")
    elif res.get("interrupted"):
        parts.append(f"[прервано: дольше {run_timeout} с]")
    return "\n".join(parts)
