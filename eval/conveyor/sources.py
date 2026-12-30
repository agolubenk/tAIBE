"""Task sources of the conveyor: open t-boards cards of the product and one audit per subsystem.

Boards access is the product's t-boards REST API (the same host the boards MCP reads) with
T_BOARDS_API_KEY from env or the macOS Keychain (service hr-helper-mcp). Instance values — board url,
workspace id, host repo root — come from instances/ (the single place the layer keeps instance paths).
"""
from __future__ import annotations

import json
import urllib.parse
import urllib.request
from pathlib import Path

from capy import secret, tls_context

# Column slug → priority (lower goes first). In-review cards are checked after fresh work.
PRIORITY = {"in-progress": 10, "grilling": 15, "to-do": 20, "new": 30, "in-review": 40}
DEFAULT_PRIORITY = 35
MODULE_PRIORITY = 60
DESCRIPTION_CHARS = 1200


class SourceError(Exception):
    pass


def _load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def instance_info(root):
    root = Path(root)
    try:
        shared = _load(root / "instances" / "_shared.json")
    except (OSError, ValueError):
        shared = {}
    try:
        taibe = _load(root / "instances" / "taibe.json")
    except (OSError, ValueError):
        taibe = {}
    boards = shared.get("boards") or {}
    github = taibe.get("github") or {}
    return {
        "repo_root": taibe.get("repo_root", ""),
        "workspace": (github.get("guard") or {}).get("workspace") or boards.get("workspace", ""),
        "boards_url": (boards.get("url") or "").rstrip("/"),
        "product": boards.get("product", ""),
    }


def _get_json(url, key, timeout=25):
    return _request_json(url, key, timeout=timeout)


def _request_json(url, key, timeout=25, method="GET", body=None, headers=None):
    merged = {"Authorization": "Bearer " + key, "Accept": "application/json"}
    if headers:
        merged.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        merged["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=merged)
    with urllib.request.urlopen(req, timeout=timeout, context=tls_context()) as resp:
        raw = resp.read().decode("utf-8", "replace")
        return json.loads(raw) if raw else {}


def _short_description(text, limit=DESCRIPTION_CHARS):
    text = (text or "").strip()
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + "…"


def parse_board(payload, project_slug):
    """Board answer (`data.columns[].tasks[]`) → conveyor items for non-final columns."""
    items = []
    data = payload.get("data") or payload
    for col in data.get("columns") or []:
        if col.get("isFinal"):
            continue
        col_slug = col.get("slug") or col.get("id") or ""
        for task in col.get("tasks") or []:
            if task.get("permanence"):
                continue  # постоянная карточка (check/periodic/focus/accepted): её ведёт сторож или планировщик, не работник
            number = task.get("number")
            code = "%s-%s" % (project_slug, number) if number is not None else (task.get("ticketId") or task.get("id"))
            if not code:
                continue
            items.append({
                "key": "card:%s" % code,
                "source": "boards",
                "kind": "card",
                "title": ("%s — %s" % (code, task.get("title") or "")).strip()[:200],
                "module": None,
                "priority": PRIORITY.get(col_slug, DEFAULT_PRIORITY),
                "payload": {
                    "code": code,
                    "project": project_slug,
                    "column": col_slug,
                    "task_id": task.get("id"),
                    "description": _short_description(task.get("description") or ""),
                },
            })
    return items


def _boards_conn(cfg, root):
    info = instance_info(root)
    boards = cfg.get("boards") or {}
    url = (boards.get("url") or info["boards_url"]).rstrip("/")
    ws = boards.get("workspace") or info["workspace"]
    if not url or not ws:
        raise SourceError("нет адреса или воркспейса доски: instances/_shared.json boards, instances/taibe.json github.guard.workspace")
    key = secret(boards.get("key_name", "T_BOARDS_API_KEY"), boards.get("keychain_service", "hr-helper-mcp"))
    if not key:
        raise SourceError("нет ключа t-boards (env T_BOARDS_API_KEY или Keychain hr-helper-mcp)")
    return url, ws, key


def fetch_cards(cfg, root):
    url, ws, key = _boards_conn(cfg, root)
    boards = cfg.get("boards") or {}
    limit = int(boards.get("page_limit") or 100)
    projects = _get_json("%s/api/project?workspaceId=%s" % (url, urllib.parse.quote(ws)), key)
    out = []
    for project in projects or []:
        slug = project.get("slug") or project.get("id") or ""
        page = 1
        while True:
            d = _get_json("%s/api/task/tasks/%s?limit=%d&page=%d" % (url, urllib.parse.quote(project["id"]), limit, page), key)
            out.extend(parse_board(d, slug))
            pg = d.get("pagination") or {}
            if page >= int(pg.get("totalPages") or 1):
                break
            page += 1
            if page > 50:
                break
    return out


def module_items(cfg):
    items = []
    for mod in cfg.get("modules") or []:
        key = mod.get("key")
        if not key:
            continue
        items.append({
            "key": "module:%s" % key,
            "source": "modules",
            "kind": "module",
            "title": ("Аудит модуля: %s" % (mod.get("title") or key))[:200],
            "module": key,
            "priority": MODULE_PRIORITY,
            "payload": {"paths": mod.get("paths") or [], "hint": mod.get("hint") or ""},
        })
    return items


def sync(store, cfg, root, cycle):
    """Upsert source items into the store. A source failure is recorded, never raised."""
    summary = {"cards": 0, "modules": 0, "new": 0, "closed": 0, "reopened": 0, "errors": []}
    cards = None
    try:
        cards = fetch_cards(cfg, root)
    except Exception as err:  # noqa: BLE001 — a board outage must not stop the cycle
        summary["errors"].append("boards: %s" % err)
    if cards is not None:
        keys = set()
        for it in cards:
            keys.add(it["key"])
            cur = store.item(it["key"])
            if cur is None:
                store.insert_item(cycle=cycle, **it)
                summary["new"] += 1
            else:
                store.refresh_item(it["key"], title=it["title"], priority=it["priority"], payload=it["payload"])
                if cur.get("status") == "done" and cur.get("note") == "закрыта на доске":
                    store.update_item(it["key"], status="queued", note=None, attempts=0, cycle=cycle)
                    summary["reopened"] += 1
        summary["cards"] = len(cards)
        for cur in store.items(source="boards"):
            if cur["key"] not in keys and cur["status"] != "done":
                store.update_item(cur["key"], status="done", note="закрыта на доске")
                summary["closed"] += 1
    for it in module_items(cfg):
        if store.item(it["key"]) is None:
            store.insert_item(cycle=cycle, **it)
            summary["new"] += 1
        else:
            store.refresh_item(it["key"], title=it["title"], priority=it["priority"], payload=it["payload"])
        summary["modules"] += 1
    return summary


def final_column_slug(cfg, root, project_slug):
    """The slug of the final column of a board project."""
    url, _, key = _boards_conn(cfg, root)
    projects = _get_json("%s/api/project?workspaceId=%s" % (url, urllib.parse.quote(_workspace(cfg, root))), key)
    project = next((p for p in projects or []
                    if str(p.get("slug") or "") == str(project_slug) or str(p.get("id") or "") == str(project_slug)), None)
    if not project:
        raise SourceError("проект доски %r не найден" % project_slug)
    board = _get_json("%s/api/task/tasks/%s?limit=1&page=1" % (url, urllib.parse.quote(project["id"])), key)
    data = board.get("data") or board
    for col in data.get("columns") or []:
        if col.get("isFinal"):
            return col.get("slug") or col.get("id")
    raise SourceError("у проекта %r нет финальной колонки" % project_slug)


def _workspace(cfg, root):
    return (cfg.get("boards") or {}).get("workspace") or instance_info(root)["workspace"]


def move_card_to_final(cfg, root, item):
    """Ask the owner's «да» to close the board card after its PR merged (a token caller is an agent on t-boards,
    so a closing status is applied by the server on the owner's answer, not by this call)."""
    payload = item.get("payload") or {}
    task_id = payload.get("task_id")
    project = payload.get("project")
    if not task_id or not project:
        return {"moved": False, "why": "в payload нет task_id/project"}
    url, workspace, key = _boards_conn(cfg, root)
    task = _get_json("%s/api/task/%s" % (url, urllib.parse.quote(task_id)), key)
    if (task or {}).get("permanence"):
        return {"moved": False, "why": "перманентная карточка не закрывается (R-100)"}
    slug = final_column_slug(cfg, root, project)
    pr_url = item.get("pr_url") or ""
    body = {"action": "close_task", "targetId": task_id, "value": slug,
            "reason": "PR влит: %s" % (pr_url or item.get("key"))}
    if pr_url.startswith("https://github.com/agolubenk/") and ("/pull/" in pr_url or "/commit/" in pr_url):
        body["doneRef"] = pr_url
    else:
        body["doneReason"] = "import"
    approval = _request_json("%s/api/forest/%s/approvals" % (url, urllib.parse.quote(workspace)), key,
                             method="POST", body=body, headers={"x-t-boards-session": "conveyor"})
    return {"moved": False, "approval": (approval or {}).get("id"), "column": slug}
