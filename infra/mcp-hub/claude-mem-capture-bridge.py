#!/usr/bin/env python3
"""Feed claude-mem from harnesses that have no native capture hooks.

Continue, Goose and VS Code Copilot Chat keep their own local session files. This bridge tails those
stores and forwards each new user/assistant exchange to the claude-mem worker over its local HTTP API,
so the observer sees the same kind of session it gets from harnesses with hooks.

  python3 -I infra/mcp-hub/claude-mem-capture-bridge.py [--once] [--interval 30] [--state PATH]

The first pass records the current positions and does not replay history.
"""
import argparse
import glob
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_WORKER = os.environ.get("CLAUDE_MEM_WORKER_URL", "http://127.0.0.1:37701")
DEFAULT_STATE = os.path.join(os.path.expanduser("~"), ".claude-mem", "capture-bridge-state.json")


def default_continue_dir(home=None, env=None):
    env = os.environ if env is None else env
    if env.get("CLAUDE_MEM_CONTINUE_DIR"):
        return env["CLAUDE_MEM_CONTINUE_DIR"]
    home = home or os.path.expanduser("~")
    return os.path.join(home, ".continue", "sessions")


def default_goose_db(platform=None, env=None, home=None):
    env = os.environ if env is None else env
    if env.get("CLAUDE_MEM_GOOSE_DB"):
        return env["CLAUDE_MEM_GOOSE_DB"]
    platform = platform or sys.platform
    home = home or os.path.expanduser("~")
    if platform == "win32":
        appdata = env.get("APPDATA") or os.path.join(home, "AppData", "Roaming")
        candidates = [
            os.path.join(appdata, "Block", "goose", "sessions", "sessions.db"),
            os.path.join(home, ".local", "share", "goose", "sessions", "sessions.db"),
        ]
    elif platform == "darwin":
        candidates = [
            os.path.join(home, ".local", "share", "goose", "sessions", "sessions.db"),
            os.path.join(home, "Library", "Application Support", "Block", "goose", "sessions", "sessions.db"),
        ]
    else:
        candidates = [
            os.path.join(home, ".local", "share", "goose", "sessions", "sessions.db"),
            os.path.join(home, ".config", "goose", "sessions", "sessions.db"),
        ]
    return next((candidate for candidate in candidates if os.path.exists(candidate)), candidates[0])


def default_vscode_storage(platform=None, env=None, home=None):
    env = os.environ if env is None else env
    if env.get("CLAUDE_MEM_VSCODE_STORAGE"):
        return env["CLAUDE_MEM_VSCODE_STORAGE"]
    platform = platform or sys.platform
    home = home or os.path.expanduser("~")
    if platform == "win32":
        appdata = env.get("APPDATA") or os.path.join(home, "AppData", "Roaming")
        return os.path.join(appdata, "Code", "User", "workspaceStorage")
    if platform == "darwin":
        return os.path.join(home, "Library", "Application Support", "Code", "User", "workspaceStorage")
    return os.path.join(home, ".config", "Code", "User", "workspaceStorage")


def worker_post(base_url, path, payload, timeout=15.0):
    url = base_url.rstrip("/") + path
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read().decode("utf-8", "replace")
        return json.loads(body) if body else {}


def worker_ready(base_url):
    try:
        with urllib.request.urlopen(base_url.rstrip("/") + "/api/health", timeout=3.0) as response:
            return 200 <= getattr(response, "status", response.getcode()) < 300
    except Exception:
        return False


def project_from_cwd(cwd):
    if not cwd:
        return "unknown"
    return os.path.basename(cwd.rstrip("/")) or "unknown"


def path_from_file_uri(value):
    if not value:
        return ""
    if value.startswith("file://"):
        path = urllib.parse.unquote(urllib.parse.urlparse(value).path)
        if os.name == "nt":
            path = urllib.request.url2pathname(path)
        return path
    return value


def extract_text(value):
    """Pull plain text out of Continue/Goose content blocks."""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = []
        for item in value:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                for key in ("text", "value", "content"):
                    text = item.get(key)
                    if isinstance(text, str):
                        parts.append(text)
                        break
        return "\n".join(p for p in parts if p)
    if isinstance(value, dict):
        for key in ("text", "value", "content"):
            text = value.get(key)
            if isinstance(text, str):
                return text
    return ""


def send_session(base_url, source, session_id, cwd, prompt):
    if not prompt:
        return
    worker_post(base_url, "/api/sessions/init", {
        "contentSessionId": f"{source}-{session_id}",
        "project": project_from_cwd(cwd),
        "prompt": prompt,
        "cwd": cwd,
        "platformSource": source,
    })


def send_observation(base_url, source, session_id, cwd, prompt, response):
    if not response:
        return
    payload = {
        "contentSessionId": f"{source}-{session_id}",
        "tool_name": "Conversation",
        "tool_input": {"prompt": prompt} if prompt else {},
        "tool_response": response,
        "cwd": cwd,
        "platformSource": source,
    }
    worker_post(base_url, "/api/sessions/observations", payload)


def process_continue(base_url, state, sessions_dir):
    first_run = "continue" not in state
    current = state.setdefault("continue", {})
    changed = False
    for path in sorted(glob.glob(os.path.join(sessions_dir, "*.json"))):
        if os.path.basename(path) == "sessions.json":
            continue
        try:
            with open(path, encoding="utf-8") as handle:
                session = json.load(handle)
        except Exception:
            continue
        session_id = str(session.get("sessionId") or os.path.splitext(os.path.basename(path))[0])
        history = session.get("history") or []
        entry = current.get(session_id)
        if first_run:
            current[session_id] = {"count": len(history)}
            changed = True
            continue
        if entry is None:
            entry = current[session_id] = {"count": 0}
            changed = True
        start = entry.get("count", 0)
        if start > len(history):
            start = 0
        cwd = path_from_file_uri(session.get("workspaceDirectory", ""))
        for item in history[start:]:
            message = item.get("message") if isinstance(item, dict) else None
            if not isinstance(message, dict):
                message = item if isinstance(item, dict) else {}
            role = message.get("role")
            text = extract_text(message.get("content"))
            if not text.strip():
                continue
            try:
                if role == "user":
                    send_session(base_url, "continue", session_id, cwd, text)
                elif role == "assistant":
                    send_observation(base_url, "continue", session_id, cwd, "", text)
            except Exception:
                return changed
        entry["count"] = len(history)
        changed = True
    return changed


def process_goose(base_url, state, db_path):
    if not os.path.exists(db_path):
        return False
    changed = False
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            max_id = con.execute("select coalesce(max(id), 0) from messages").fetchone()[0]
            goose = state.setdefault("goose", {})
            if goose.pop("error", None) is not None:
                changed = True
            if goose.get("last_id") is None:
                goose["last_id"] = max_id
                return True
            rows = con.execute(
                "select m.id, m.session_id, m.role, m.content_json, s.working_dir "
                "from messages m left join sessions s on s.id = m.session_id "
                "where m.id > ? order by m.id limit 50",
                (goose["last_id"],),
            ).fetchall()
        finally:
            con.close()
    except sqlite3.Error as exc:
        # Битый/заблокированный Goose DB на каждом цикле: пишем и сохраняем ошибку только при её смене.
        goose = state.setdefault("goose", {})
        message = f"claude-mem-capture-bridge: goose: {exc}"
        if goose.get("error") == message:
            return False
        goose["error"] = message
        print(message, file=sys.stderr)
        return True
    for row_id, session_id, role, content_json, cwd in rows:
        try:
            content = json.loads(content_json) if content_json else ""
        except Exception:
            content = content_json or ""
        text = extract_text(content)
        if not text.strip():
            goose["last_id"] = row_id
            changed = True
            continue
        try:
            if role == "user":
                send_session(base_url, "goose", session_id, cwd or "", text)
            elif role == "assistant":
                send_observation(base_url, "goose", session_id, cwd or "", "", text)
        except Exception:
            return changed
        goose["last_id"] = row_id
        changed = True
    return changed


def vscode_workspace_dir(chat_file):
    workspace_dir = os.path.dirname(os.path.dirname(chat_file))
    try:
        with open(os.path.join(workspace_dir, "workspace.json"), encoding="utf-8") as handle:
            workspace = json.load(handle)
        folder = workspace.get("folder") or workspace.get("workspace")
        if folder:
            return path_from_file_uri(folder)
    except Exception:
        pass
    return ""


def parse_vscode_chat(path):
    state = None
    def set_path(obj, keys, value):
        for key in keys[:-1]:
            obj = obj[key]
        obj[keys[-1]] = value

    def get_path(obj, keys):
        for key in keys:
            obj = obj[key]
        return obj

    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                op = json.loads(line)
                if state is None and op.get("kind") == 0:
                    state = op.get("v")
                elif isinstance(state, dict) and op.get("kind") == 1:
                    try:
                        set_path(state, op["k"], op.get("v"))
                    except Exception:
                        pass
                elif isinstance(state, dict) and op.get("kind") == 2:
                    try:
                        target = get_path(state, op["k"])
                        value = op.get("v")
                        if isinstance(target, list):
                            target.extend(value if isinstance(value, list) else [value])
                    except Exception:
                        pass
    except Exception:
        return []
    if not isinstance(state, dict):
        return []
    requests = []
    for request in state.get("requests") or []:
        if not isinstance(request, dict):
            continue
        if request.get("result") is None and not request.get("responseTimestamp"):
            continue
        prompt = ""
        message = request.get("message")
        if isinstance(message, dict):
            prompt = message.get("text") or ""
        elif isinstance(message, str):
            prompt = message
        response_parts = []
        for item in request.get("response") or []:
            if not isinstance(item, dict):
                continue
            if item.get("kind") in (None, "", "markdownContent"):
                text = item.get("value") or item.get("content") or ""
                if isinstance(text, str) and text.strip():
                    response_parts.append(text)
        requests.append({
            "id": str(request.get("requestId") or request.get("timestamp") or len(requests)),
            "prompt": prompt,
            "response": "\n\n".join(response_parts),
            "cwd": vscode_workspace_dir(path),
        })
    return requests


def process_vscode(base_url, state, storage_root):
    first_run = "vscode" not in state
    files_state = state.setdefault("vscode", {})
    changed = False
    pattern = os.path.join(storage_root, "**", "chatSessions", "*.jsonl")
    for path in sorted(glob.glob(pattern, recursive=True)):
        try:
            st = os.stat(path)
        except OSError:
            continue
        mtime, size = st.st_mtime, st.st_size
        entry = files_state.get(path)
        # Размер нужен вместе с mtime: на грубом клоке (jiffies/секунды) два изменения в одном тике дают тот же mtime.
        if entry is not None and entry.get("mtime") == mtime and entry.get("size") == size:
            continue
        requests = parse_vscode_chat(path)
        if first_run:
            files_state[path] = {
                "mtime": mtime,
                "size": size,
                "seen": [r["id"] for r in requests],
            }
            changed = True
            continue
        if entry is None:
            entry = files_state[path] = {"mtime": 0, "size": -1, "seen": []}
            changed = True
        seen = set(entry.get("seen") or [])
        try:
            for request in requests:
                if request["id"] in seen:
                    continue
                cwd = request.get("cwd") or ""
                if request.get("prompt"):
                    send_session(base_url, "vscode-copilot", request["id"], cwd, request["prompt"])
                if request.get("response"):
                    send_observation(base_url, "vscode-copilot", request["id"], cwd, request["prompt"], request["response"])
                seen.add(request["id"])
                entry["seen"] = sorted(seen)
                entry["mtime"] = mtime
                entry["size"] = size
                changed = True
        except Exception:
            return changed
        entry["mtime"] = mtime
        entry["size"] = size
        changed = True
    return changed


def load_state(path):
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_state(path, state):
    temp = path + ".tmp"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(temp, "w", encoding="utf-8") as handle:
        json.dump(state, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(temp, path)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--interval", type=float, default=30.0)
    ap.add_argument("--url", default=DEFAULT_WORKER)
    ap.add_argument("--state", default=DEFAULT_STATE)
    ap.add_argument("--continue-dir", default=default_continue_dir())
    ap.add_argument("--goose-db", default=default_goose_db())
    ap.add_argument("--vscode-storage", default=default_vscode_storage())
    args = ap.parse_args(argv)

    while True:
        if worker_ready(args.url):
            state = load_state(args.state)
            changed = False
            for label, fn, path in (("continue", process_continue, args.continue_dir),
                                    ("goose", process_goose, args.goose_db),
                                    ("vscode", process_vscode, args.vscode_storage)):
                try:
                    changed |= fn(args.url, state, path)
                except Exception as exc:
                    # Один сломанный источник не должен ронять демон и остальные источники.
                    # Источник мог успеть изменить state до исключения — сохраняем его.
                    changed = True
                    print(f"claude-mem-capture-bridge: {label}: {exc}", file=sys.stderr)
            if changed:
                save_state(args.state, state)
        if args.once:
            return 0
        time.sleep(max(5.0, args.interval))


if __name__ == "__main__":
    sys.exit(main())
