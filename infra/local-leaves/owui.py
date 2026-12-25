"""Client of the service ai.hrhrm-v2.com (Open WebUI build of the owner) for the leaf dispatcher.

Spec: docs/specs/local-leaves.md (§Модель, §Безопасность и данные). Python standard library + curl.

The key: Keychain service `hr-helper-mcp`, account `OWUI_ADMIN_API_KEY`, read through
`infra/scripts/dev-ai/mcp-secret.sh` once per process and kept only in memory. It goes to curl only through stdin (`-K -`): not in argv, not in the
environment of a child process, not in a log. Output shows only `key_hash()`. Python urllib gets 403 from
Cloudflare on this host, so the client uses curl.
"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile

BASE = os.environ.get("OWUI_BASE", "https://ai.hrhrm-v2.com")
KEY_NAME = "OWUI_ADMIN_API_KEY"
HELPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "dev-ai", "mcp-secret.sh")
CHILD_ENV = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"}

_TASKS_WARNED = []         # active_chats: the broken /api/tasks is logged once per process, not on every call


class ServiceError(RuntimeError):
    """The service answered with an error or did not answer. The message has the method, the path and the code."""


_KEY = []                    # the key, read once per process; only in memory, never on disk


def _key() -> str:
    if _KEY:
        return _KEY[0]
    r = subprocess.run(["bash", HELPER, KEY_NAME], capture_output=True, text=True,
                       env={**CHILD_ENV, "HOME": os.environ.get("HOME", "")})
    key = r.stdout.strip()
    if r.returncode != 0 or not key:
        raise ServiceError(f"no key {KEY_NAME} in env or Keychain (service hr-helper-mcp)")
    _KEY.append(key)
    return key


def key_hash() -> str:
    """First 12 hex chars of sha256 of the key: shows which key is in use without the key."""
    return hashlib.sha256(_key().encode()).hexdigest()[:12]


def request(method: str, path: str, body=None, timeout: int = 90):
    """Return (http code, parsed JSON or text). A network failure -> ServiceError. Never puts the key in a message."""
    cfg = 'header = "Authorization: Bearer %s"\n' % _key()
    args = ["curl", "-sS", "-K", "-", "-X", method, "-w", "\n%{http_code}", "--max-time", str(timeout),
            "-H", "Accept: application/json"]
    tmp = None
    try:
        if body is not None:
            fd, tmp = tempfile.mkstemp(prefix="owui-", suffix=".json")
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(body, fh, ensure_ascii=False)
            args += ["-H", "Content-Type: application/json", "--data-binary", "@" + tmp]
        r = subprocess.run(args + [BASE + path], input=cfg, capture_output=True, text=True, env=CHILD_ENV)
    finally:
        if tmp:
            os.unlink(tmp)
    out, _, code = r.stdout.rpartition("\n")
    if r.returncode != 0 or not code.isdigit():
        raise ServiceError(f"{method} {path}: curl exit {r.returncode}: {r.stderr.strip()[:200]}")
    try:
        return int(code), json.loads(out) if out else None
    except ValueError:
        return int(code), out[:500]


def upload(path: str, name: str, timeout: int = 300) -> dict:
    """Upload one file (multipart) and let the service extract its text. Return the file object (has "id")."""
    cfg = 'header = "Authorization: Bearer %s"\n' % _key()
    args = ["curl", "-sS", "-K", "-", "-X", "POST", "-w", "\n%{http_code}", "--max-time", str(timeout),
            "-H", "Accept: application/json", "-F", f"file=@{path};filename={name}",
            BASE + "/api/v1/files/?process=true&process_in_background=false"]
    r = subprocess.run(args, input=cfg, capture_output=True, text=True, env=CHILD_ENV)
    out, _, code = r.stdout.rpartition("\n")
    if code != "200":
        raise ServiceError(f"POST /api/v1/files/ {name}: HTTP {code}: {out[:200]}")
    return json.loads(out)


def _ok(method: str, path: str, body=None, timeout: int = 90) -> dict:
    """The JSON object of a 200 answer; any other answer -> ServiceError. A JSON list comes as {"items": list}."""
    code, data = request(method, path, body, timeout)
    if code != 200:
        raise ServiceError(f"{method} {path}: HTTP {code}: {str(data)[:200]}")
    if isinstance(data, list):
        return {"items": data}
    if not isinstance(data, dict):
        raise ServiceError(f"{method} {path}: not a JSON object: {str(data)[:200]}")
    return data


def whoami() -> dict:
    """Key hash, admin check and the models of the service (spec AC-1).

    `GET /api/v1/auths/` answers 403 «A human session is required» to an API key, so the admin check is
    `GET /ollama/config` = 200.
    """
    code, cfg = request("GET", "/ollama/config")
    models = _ok("GET", "/api/models")
    version = _ok("GET", "/ollama/api/version")
    urls = cfg.get("OLLAMA_BASE_URLS") if code == 200 and isinstance(cfg, dict) else None
    return {"key": key_hash(), "admin": code == 200, "ollama": version.get("version"), "ollama_urls": urls,
            "models": sorted(str(m.get("id")) for m in models.get("data", []))}


def loaded() -> list:
    """Names of the models that Ollama of the service holds in memory now (`/ollama/api/ps`)."""
    return [m.get("name") or m.get("model") for m in _ok("GET", "/ollama/api/ps").get("models") or []]


def unload(model: str) -> None:
    """Ask Ollama to drop the model from memory now (keep_alive 0, empty prompt: no inference)."""
    request("POST", "/ollama/api/generate", {"model": model, "keep_alive": 0}, timeout=60)


def active_chats() -> list:
    """Ids of the chat generations that run on the service now. Our raw Ollama calls are not there.

    OPS-124: Open WebUI 0.14 dropped `GET /api/tasks` and renamed the route to `GET /api/v1/runs`
    (`{"runs": [...]}`, the same redis store). Try the new route first, then the old one for older builds.
    A route that answers 200 with the SPA page logs once per process and answers no chats: preemption is off
    until the route returns; the call is retried every time, so a fixed service switches the priority back on."""
    last = None
    for path, key in (("/api/v1/runs", "runs"), ("/api/tasks", "tasks")):
        try:
            return list(_ok("GET", path).get(key) or [])
        except ServiceError as e:
            last = e
    if not _TASKS_WARNED:
        _TASKS_WARNED.append(1)
        print(f"owui: chat priority is off until /api/v1/runs returns: {last}", file=sys.stderr)
    return []


def wait_idle(max_s: int, poll_s: int = 15, sleep=None) -> bool:
    """Wait until no model is in memory and no chat generates. Return False if still busy after max_s.

    Chat first (owner 02.12): a model of a chat is not unloaded by force; we wait for its keep-alive to end, so the
    next message of the chat does not wait for a reload.
    """
    import time
    sleep = sleep or time.sleep
    deadline = time.time() + max_s
    while True:
        if not loaded() and not active_chats():
            return True
        if time.time() >= deadline:
            return False
        sleep(poll_s)


SLOT = os.path.expanduser("~/.local/state/taibe/owui-slot.lock")
WAIT_FRESH_S = 30            # a mark of a waiting PR review or council call stays fresh this long


class Busy(RuntimeError):
    """The service stays busy (chats, other models) longer than the wait limit: try later, no attempt is spent."""


def _touch(path: str) -> None:
    with open(path, "a"):
        os.utime(path)


def _waiters() -> list:
    """Fresh marks `<SLOT>.wait.<pid>` of callers with priority over the dispatcher; stale marks are removed."""
    import time
    d, prefix, out = os.path.dirname(SLOT), os.path.basename(SLOT) + ".wait.", []
    for name in os.listdir(d):
        if name.startswith(prefix):
            path = os.path.join(d, name)
            try:
                if time.time() - os.path.getmtime(path) < WAIT_FRESH_S:
                    out.append(path)
                else:
                    os.remove(path)
            except OSError:
                pass
    return out


def slot_holder() -> str:
    """Who holds the slot now ("<pid> <client> <model>"), or "" if nobody (for serve.status.json)."""
    try:
        with open(SLOT, encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def serial_call(model: str, messages: list, options: dict, timeout_s: int, think=True, max_wait_s: int = 900,
                preempt_tries: int = 6, log=None, extra=None, client: str = "review") -> dict:
    """The only way our clients (dispatcher, PR review, council) call a model of the service.

    1. One caller at a time on this Mac: flock on SLOT (dispatcher, review and council share it). The dispatcher
       (client "dispatcher") does not take the slot while a mark of another client is fresh: a PR review waits for
       one dispatcher call at most, not for a whole tree. The holder writes "<pid> <client> <model>" into SLOT.
    2. Wait until the service is idle: no model in memory, no chat generating (chat has priority).
    3. Stream the call with keep_alive 0; if a chat starts meanwhile, stop our call and go to 2 (max preempt_tries).
    4. Unload the model before the slot is free, unless a chat runs now (then the model is the chat's: keep it).
    Return chat_stream's dict plus "wall_s" and "preempted" (count). Busy if the service never became idle.
    """
    import fcntl
    import time
    os.makedirs(os.path.dirname(SLOT), mode=0o700, exist_ok=True)
    mark = "" if client == "dispatcher" else f"{SLOT}.wait.{os.getpid()}"
    with open(SLOT, "a+", encoding="utf-8") as lock:
        deadline = time.time() + max_wait_s
        while True:
            if mark:
                _touch(mark)
            if mark or not _waiters():
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except OSError:
                    pass
            if time.time() >= deadline:
                raise Busy(f"the slot {SLOT} is held longer than {max_wait_s} s ({slot_holder()})")
            time.sleep(5)
        lock.seek(0)
        lock.truncate()
        lock.write(f"{os.getpid()} {client} {model}")
        lock.flush()
        try:
            preempted, t0 = 0, time.time()
            while True:
                if not wait_idle(max_wait_s):
                    raise Busy(f"the service is busy longer than {max_wait_s} s: {loaded()} {active_chats()}")
                res = chat_stream(model, messages, options, timeout_s, think=think, extra=extra,
                                  stop_if=lambda: bool(active_chats()))
                if loaded() and not active_chats():
                    unload(model)
                if res["error"] != "preempted":
                    break
                preempted += 1
                if log:
                    log(f"{model}: a chat started, our call stops and waits ({preempted}/{preempt_tries})")
                if preempted >= preempt_tries:
                    break
            res["wall_s"], res["preempted"] = round(time.time() - t0), preempted
            return res
        finally:
            if mark:
                _touch(mark)                # the next call of this client keeps its priority for WAIT_FRESH_S
            lock.seek(0)
            lock.truncate()


def chat_stream(model: str, messages: list, options: dict, timeout_s: int, think=True, stop_if=None,
                extra=None) -> dict:
    """One call of the model through the Ollama proxy of the service, streamed, with keep_alive 0.

    Streaming sends bytes before Cloudflare's 100 s limit; keep_alive 0 unloads the model at the end of the call;
    `options` sets num_ctx and num_predict (an automation cannot). The raw Ollama endpoint has no tools and no skills
    of the service. `think`: True, False, "low" | "medium" | "high" (gpt-oss), or None to omit the field (a model
    without reasoning answers HTTP 400 to any value). Return {"content", "thinking", "stats", "error"}; "error" is
    None on success.
    """
    cfg = 'header = "Authorization: Bearer %s"\n' % _key()
    body = {"model": model, "messages": messages, "stream": True, "keep_alive": 0, "options": options, **(extra or {})}
    if think is not None:
        body["think"] = think
    fd, tmp = tempfile.mkstemp(prefix="owui-", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(body, fh, ensure_ascii=False)
    args = ["curl", "-sS", "-N", "-K", "-", "-X", "POST", "-w", "\n%{http_code}\n", "--max-time", str(timeout_s),
            "-H", "Content-Type: application/json", "--data-binary", "@" + tmp, BASE + "/ollama/api/chat"]
    out = {"content": "", "thinking": "", "stats": {}, "error": None}
    stopped = []
    try:
        proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, env=CHILD_ENV)
        assert proc.stdin and proc.stdout and proc.stderr
        proc.stdin.write(cfg)
        proc.stdin.close()
        if stop_if is not None:
            import threading

            def watch():
                while proc.poll() is None:
                    try:
                        if stop_if():
                            stopped.append(True)
                            proc.kill()
                            return
                    except Exception:  # a failed check never stops the call
                        pass
                    threading.Event().wait(15)        # chat priority within 15 s, as in wait_idle
            threading.Thread(target=watch, daemon=True).start()
        tail = []
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                part = json.loads(line)
            except ValueError:
                tail.append(line)
                continue
            if not isinstance(part, dict):
                tail.append(line)
                continue
            if part.get("error"):
                out["error"] = str(part["error"])[:300]
            msg = part.get("message") or {}
            out["content"] += msg.get("content") or ""
            out["thinking"] += msg.get("thinking") or ""
            if part.get("done"):
                out["stats"] = {k: part.get(k) for k in ("done_reason", "prompt_eval_count", "eval_count",
                                                         "total_duration", "load_duration", "prompt_eval_duration")}
        rc = proc.wait()
        err = proc.stderr.read()
    finally:
        os.unlink(tmp)
    code = tail[-1] if tail and tail[-1].isdigit() else "?"
    if stopped:
        out["error"] = "preempted"
    elif out["error"] is None and (rc != 0 or code != "200" or not out["stats"]):
        out["error"] = f"curl exit {rc}, HTTP {code}: {(err.strip() or ' '.join(tail[:-1]))[:200]}"
    return out


def model_stops(model: str) -> list:
    """The stop sequences of an Ollama model of the service (`parameters` of /ollama/api/show).

    A packet that contains one of them makes the model stop at the moment it repeats that text (pilot OPS-99 L1:
    Tiel-Coder stops at its reasoning tag), so the dispatcher does not send such a packet.
    """
    params = _ok("POST", "/ollama/api/show", {"model": model}).get("parameters") or ""
    stops = []
    for line in params.splitlines():
        key, _, value = line.strip().partition(" ")
        if key == "stop":
            stops.append(value.strip().strip('"'))
    return [s for s in stops if s]


def create_folder(name: str, meta: dict) -> str:
    return _ok("POST", "/api/v1/folders/", {"name": name, "meta": meta})["id"]


def create_note(folder_id: str, title: str, markdown: str) -> str:
    return _ok("POST", "/api/v1/notes/create",
               {"title": title, "folder_id": folder_id, "data": {"content": {"md": markdown}}})["id"]


def save_chat(folder_id: str, title: str, model: str, prompt: str, answer: str, stats: dict) -> str:
    """Store one model call as a chat in the folder of the tree: the owner sees the work of the group in the service.

    The automations of the service are not used for leaves (02.12): they cannot set num_ctx or num_predict, add a hidden
    skills tool (~16.7k tokens a call), and a timeout of the dispatcher does not stop their run.
    """
    import time
    import uuid
    ts = int(time.time())
    q, a = str(uuid.uuid4()), str(uuid.uuid4())
    user = {"id": q, "parentId": None, "childrenIds": [a], "role": "user", "content": prompt, "timestamp": ts,
            "models": [model]}
    bot = {"id": a, "parentId": q, "childrenIds": [], "role": "assistant", "content": answer, "model": model,
           "done": True, "timestamp": ts, "usage": stats}
    chat = {"title": title, "models": [model], "history": {"currentId": a, "messages": {q: user, a: bot}},
            "messages": [user, bot], "timestamp": ts * 1000}
    return _ok("POST", "/api/v1/chats/new", {"chat": chat, "folder_id": folder_id})["id"]
