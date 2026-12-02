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
CHILD_ENV = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"}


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


def upsert_automation(automation_id, name: str, folder_id: str, model: str, prompt: str, meta: dict) -> str:
    """Create the one-shot automation of a leaf, or replace its prompt. Return its id.

    `model` is the id of a base Ollama model: a model preset of the service gives the run error «Model not found».
    """
    body = {"name": name, "folder_id": folder_id, "is_active": False, "meta": meta,
            "data": {"prompt": prompt, "model_id": model, "rrule": "", "target": {"type": "chat", "new_chat": True}}}
    if automation_id:
        return _ok("POST", f"/api/v1/automations/{automation_id}/update", body)["id"]
    return _ok("POST", "/api/v1/automations/create", body)["id"]


def run(automation_id: str) -> int:
    """Start one run; return `last_run_at` after the start. The run record appears only at the end of the call."""
    return int(_ok("POST", f"/api/v1/automations/{automation_id}/run", {}).get("last_run_at") or 0)


def runs(automation_id: str) -> list:
    """All run records of the automation, oldest first."""
    items = _ok("GET", f"/api/v1/automations/{automation_id}/runs").get("items") or []
    return sorted(items, key=lambda r: r.get("created_at", 0))


def chat_answer(chat_id: str):
    """Return (content, usage) of the last assistant message of the chat; ("", {}) if there is none."""
    data = _ok("GET", f"/api/v1/chats/{chat_id}")
    msgs = ((data.get("chat") or {}).get("history") or {}).get("messages") or {}
    answers = sorted((m for m in msgs.values() if m.get("role") == "assistant"), key=lambda m: m.get("timestamp", 0))
    if not answers:
        return "", {}
    return answers[-1].get("content") or "", answers[-1].get("usage") or {}
