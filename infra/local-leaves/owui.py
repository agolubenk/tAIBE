"""Client of the service ai.hrhrm-v2.com (Open WebUI build of the owner) for the leaf dispatcher.

Spec: docs/specs/local-leaves.md (§Модель, §Безопасность и данные). Python standard library + curl.

The key: Keychain service `hr-helper-mcp`, account `OWUI_ADMIN_API_KEY`, read through
`infra/scripts/dev-ai/mcp-secret.sh` on each call. It goes to curl only through stdin (`-K -`): not in argv, not in the
environment of a child process, not in a log. Output shows only `key_hash()`. Python urllib gets 403 from
Cloudflare on this host, so the client uses curl.
"""
import hashlib
import json
import os
import subprocess
import tempfile

BASE = os.environ.get("OWUI_BASE", "https://ai.hrhrm-v2.com")
KEY_NAME = "OWUI_ADMIN_API_KEY"
HELPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "dev-ai", "mcp-secret.sh")
CHILD_ENV = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"}


class ServiceError(RuntimeError):
    """The service answered with an error or did not answer. The message has the method, the path and the code."""


def _key() -> str:
    r = subprocess.run(["bash", HELPER, KEY_NAME], capture_output=True, text=True,
                       env={**CHILD_ENV, "HOME": os.environ.get("HOME", "")})
    key = r.stdout.strip()
    if r.returncode != 0 or not key:
        raise ServiceError(f"no key {KEY_NAME} in env or Keychain (service hr-helper-mcp)")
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


def wait_idle(max_s: int, poll_s: int = 15, sleep=None) -> bool:
    """Wait until no model is in memory. Return False if a model is still there after max_s.

    One model at a time on the GPU of the service: a model of another client (the owner in a chat) is not unloaded by
    force; the dispatcher waits for its keep-alive to end.
    """
    import time
    sleep = sleep or time.sleep
    deadline = time.time() + max_s
    while True:
        if not loaded():
            return True
        if time.time() >= deadline:
            return False
        sleep(poll_s)


def chat_stream(model: str, messages: list, options: dict, timeout_s: int, think=True) -> dict:
    """One call of the model through the Ollama proxy of the service, streamed, with keep_alive 0.

    Streaming sends bytes before Cloudflare's 100 s limit; keep_alive 0 unloads the model at the end of the call;
    `options` sets num_ctx and num_predict (an automation cannot). The raw Ollama endpoint has no tools and no skills
    of the service. `think`: True, False, "low" | "medium" | "high" (gpt-oss), or None to omit the field (a model
    without reasoning answers HTTP 400 to any value). Return {"content", "thinking", "stats", "error"}; "error" is
    None on success.
    """
    cfg = 'header = "Authorization: Bearer %s"\n' % _key()
    body = {"model": model, "messages": messages, "stream": True, "keep_alive": 0, "options": options}
    if think is not None:
        body["think"] = think
    fd, tmp = tempfile.mkstemp(prefix="owui-", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(body, fh, ensure_ascii=False)
    args = ["curl", "-sS", "-N", "-K", "-", "-X", "POST", "-w", "\n%{http_code}\n", "--max-time", str(timeout_s),
            "-H", "Content-Type: application/json", "--data-binary", "@" + tmp, BASE + "/ollama/api/chat"]
    out = {"content": "", "thinking": "", "stats": {}, "error": None}
    try:
        proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, env=CHILD_ENV)
        assert proc.stdin and proc.stdout and proc.stderr
        proc.stdin.write(cfg)
        proc.stdin.close()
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
    if out["error"] is None and (rc != 0 or code != "200" or not out["stats"]):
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
