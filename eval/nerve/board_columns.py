# -*- coding: utf-8 -*-
"""IDEA-38: доска сказала ролям, что колонки изменились.

Колонка, переставшая быть финальной (или ставшая ею), делает заявку close_task
мёртвой, а handoff — устаревшим. Нерв читает колонки пространства доски раз в
проход (`boards` в config.json, собственный ключ установки T_BOARDS_PIPELINE_KEY)
и при изменении шлёт одно нервное событие всем ролям продукта. Первое чтение
только запоминает снимок: оно не будит роли историей.
"""
import hashlib
import json
import os
import urllib.parse

import guard_wire
import sources
from journal import ALL, NERVOUS

KEY_NAME = "T_BOARDS_PIPELINE_KEY"
TIMEOUT_S = 5
KNOWN_HOSTS = ("d4dev.admin.hrhelper.space", "localhost", "127.0.0.1", "::1")


def settings(cfg):
    """(url, workspace) блока boards или None, если доски в этой установке не заданы."""
    block = cfg.get("boards") or {}
    if not isinstance(block, dict):
        raise ValueError("boards — не объект")
    url = str(block.get("url") or "").strip().rstrip("/")
    workspace = str(block.get("workspace") or "").strip()
    if not url or not workspace:
        return None
    env_url = os.environ.get("T_BOARDS_URL", "").strip().rstrip("/")
    if env_url:
        url = env_url
    else:
        parts = urllib.parse.urlsplit(url)
        host = (parts.hostname or "").lower()
        allowed = set(KNOWN_HOSTS) | {h.strip().lower() for h in
                                      os.environ.get("T_BOARDS_ALLOWED_HOSTS", "").split(",") if h.strip()}
        if parts.scheme != "https" and not (parts.scheme == "http" and host in ("localhost", "127.0.0.1", "::1")):
            raise ValueError("boards.url: нужен https (http — только localhost)")
        if host not in allowed:
            raise ValueError(f"boards.url: хост {host!r} не доверенный — ключ туда не идёт")
    return url, workspace


def read_key(ctx):
    return guard_wire.read_key(ctx, KEY_NAME)


def fetch(ctx, url, workspace):
    """Колонки пространства как JSON ответа доски."""
    key = read_key(ctx)
    if not key:
        raise RuntimeError(f"нет ключа {KEY_NAME} (queue.secret_cmd)")
    endpoint = f"{url}/api/column/workspace/{urllib.parse.quote(workspace, safe='')}"
    code, out, err = sources.run(
        ["curl", "-sS", "-m", str(TIMEOUT_S), "-H", "@-", "-w", "\n%{http_code}", endpoint],
        stdin=f"x-api-key: {key}\n", timeout=TIMEOUT_S + 5)
    if code != 0:
        raise RuntimeError(f"доски: {err.strip()[:120] or 'нет ответа'}")
    text, _, status = out.rpartition("\n")
    if status != "200":
        raise RuntimeError(f"доски: HTTP {status}")
    try:
        return json.loads(text)
    except ValueError as e:
        raise RuntimeError(f"доски: ответ не JSON ({e})") from None


def snapshot(body):
    """{projectId: {slug, columns: {slug: {name, isFinal}}}} из ответа доски."""
    if not isinstance(body, dict) or not isinstance(body.get("projects"), list):
        raise ValueError("доски: ответ без projects")
    out = {}
    for project in body["projects"]:
        if not isinstance(project, dict):
            raise ValueError("доски: проект не объект")
        pid = str(project.get("id") or "")
        if not pid:
            raise ValueError("доски: проект без id")
        columns = {}
        for column in project.get("columns") or []:
            slug = str((column or {}).get("slug") or "") if isinstance(column, dict) else ""
            if not slug:
                raise ValueError("доски: колонка без slug")
            columns[slug] = {"name": str(column.get("name") or slug),
                             "isFinal": bool(column.get("isFinal"))}
        out[pid] = {"slug": str(project.get("slug") or pid), "columns": columns}
    return out


def diff(before, after):
    """Строки изменений между двумя снимками; пусто — колонки те же."""
    out = []
    for pid, project in sorted(after.items(), key=lambda kv: str(kv[1].get("slug"))):
        old = before.get(pid)
        name = project["slug"]
        if old is None:
            out.append(f"{name}: новый проект на доске")
            continue
        old_cols, new_cols = old["columns"], project["columns"]
        for slug, column in sorted(new_cols.items()):
            label = f"«{column['name']}» ({slug})"
            was = old_cols.get(slug)
            if was is None:
                out.append(f"{name}: новая колонка {label}"
                           + (" — финальная" if column["isFinal"] else ""))
            elif was["isFinal"] != column["isFinal"]:
                out.append(f"{name}: {label} стала финальной" if column["isFinal"]
                           else f"{name}: {label} больше не финальная")
            elif was["name"] != column["name"]:
                out.append(f"{name}: {label} переименована (было «{was['name']}»)")
        for slug, column in sorted(old_cols.items()):
            if slug not in new_cols:
                out.append(f"{name}: колонка «{column['name']}» ({slug}) удалена")
    for pid, project in sorted(before.items(), key=lambda kv: str(kv[1].get("slug"))):
        if pid not in after:
            out.append(f"{project['slug']}: проект убран с доски")
    return out


def _snapshot_key(now, snap):
    digest = hashlib.sha1(json.dumps(snap, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:12]
    return f"boards:columns:{now.strftime('%Y%m%dT%H%M%S')}:{digest}"


def poll_board_columns(ctx):
    s = settings(ctx.cfg)
    if s is None:
        return 0
    snap = snapshot(fetch(ctx, *s))
    before = ctx.state.get("boards_columns")
    ctx.state["boards_columns"] = snap
    if not isinstance(before, dict):
        return 0
    changes = diff(before, snap)
    if not changes:
        return 0
    text = ("колонки доски: " + "; ".join(changes)
            + " · статусы в handoff сверь по доске")[:1000]
    ctx.emit(_snapshot_key(ctx.now, snap), "board.columns", NERVOUS, [ALL], text, "boards")
    return len(changes)
