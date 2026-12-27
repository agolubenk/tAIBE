"""Модуль `board` (C-3): чтение REST t-boards (Q-3, план 17.11) через `net`. Карточка — одним
`GET /api/forest/{ws}/cards/{taskId}/context` (задача, поля карточки, аренда, запросы «да», связи, последние
комментарии — `context-routes.ts`), а не `get_task` + комментарии. Work state сессий —
`GET /api/forest/{ws}/work-state` (`work-state-routes.ts`).

Ключ агента — `T_BOARDS_API_KEY` (env или `secret_cmd`, как `apply-plan.mjs` и `mcp-t-boards.sh`), транспорт шлёт
его заголовком Authorization. Метка сессии — заголовок `x-t-boards-session` (`actor.ts`): доска различает сессии
по ней. Уведомления прочитанными не помечаются: этот модуль делает только GET (R-1)."""
import json
import os
import re
import subprocess
import sys
import urllib.parse

from . import SourceDown, keys, net

NERVE = os.path.join(net.ROOT, "eval", "nerve")
if NERVE not in sys.path:
    sys.path.append(NERVE)   # в конец: модули Нерва не подменяют stdlib
import products  # noqa: E402

KEY_NAME = "T_BOARDS_API_KEY"
TASK_ID = re.compile(r"^[a-z0-9]{16,40}$")
TICKET = re.compile(r"^[^\s/?#]{1,80}-\d{1,10}$")   # ключ доски: ПРОЕКТ-число (SE-237), путь не ломается


def base(root=net.ROOT, env=None):
    """Базовый URL доски: $T_BOARDS_URL, иначе `boards.url` из `instances/_shared.json` (тот же порядок, что у
    `net.allowed_hosts`). Нет — ProductError: ошибка конфигурации, не отказ источника."""
    env = os.environ if env is None else env
    url = env.get("T_BOARDS_URL")
    if not url:
        try:
            with open(os.path.join(root, "instances", "_shared.json"), encoding="utf-8") as f:
                url = (json.load(f).get("boards") or {}).get("url")
        except (OSError, ValueError):
            url = None
    if not isinstance(url, str) or not url:
        raise products.ProductError("нет boards.url — $T_BOARDS_URL или instances/_shared.json")
    return url.rstrip("/")


def workspace(root=net.ROOT):
    """id рабочего пространства из `boards.workspace` instances/_shared.json."""
    try:
        with open(os.path.join(root, "instances", "_shared.json"), encoding="utf-8") as f:
            ws = (json.load(f).get("boards") or {}).get("workspace")
    except (OSError, ValueError):
        ws = None
    if not isinstance(ws, str) or not ws:
        raise products.ProductError("нет boards.workspace — instances/_shared.json")
    return ws


def _auth(token, root, env, runner):
    """(session, token) для вызова: токен из параметра, иначе `T_BOARDS_API_KEY`; нет — отказ источника."""
    if not token:
        token = keys.token(KEY_NAME, root=root, env=env, runner=runner)
        if not token:
            raise SourceDown("board", f"нет {KEY_NAME} (env или secret_cmd)")
    return token


def card(task_id, *, session=None, token=None, workspace_id=None, get=net.get, timeout=net.TIMEOUT,
         root=net.ROOT, env=None, runner=subprocess.run):
    """Контекст карточки одним GET: `{task, meta, lease, approvals, links, comments, …}` как есть — приведение
    и чистку делает рецепт. taskId — только буквоцифры (path-сегмент). Схема ответа не та — отказ источника."""
    if not TASK_ID.match(task_id or ""):
        raise ValueError(f"board: taskId не в форме id: {str(task_id)[:40]!r}")
    token = _auth(token, root, env, runner)
    url = f"{base(root=root, env=env)}/api/forest/{workspace_id or workspace(root)}/cards/{task_id}/context"
    reply = get(url, source="board", session=session, token=token, timeout=timeout)
    if not isinstance(reply, dict) or not isinstance(reply.get("task"), dict):
        raise SourceDown("board", "схема ответа")
    return reply


def card_by_key(key, *, session=None, token=None, workspace_id=None, get=net.get, timeout=net.TIMEOUT,
                root=net.ROOT, env=None, runner=subprocess.run):
    """Карточка по ключу доски (SE-237): `GET /api/task/by-ticket-id/{key}?workspaceId={ws}` находит внутренний id
    (`task/index.ts:369`), затем отдаётся тот же контекст, что у `card(taskId)`. Ключ — `ПРОЕКТ-число`, в путь
    уходит в URL-кодировке; не в форме ключа — ValueError (ошибка вызывающего). Нет карточки или ключ неоднозначен —
    отказ источника (`HTTP 404`/`409`); схема без id — `схема ответа`."""
    if not isinstance(key, str) or len(key) > 128 or not TICKET.match(key):
        raise ValueError(f"board: ключ не в форме ПРОЕКТ-число: {str(key)[:40]!r}")
    token = _auth(token, root, env, runner)
    ws = workspace_id or workspace(root)
    url = (f"{base(root=root, env=env)}/api/task/by-ticket-id/{urllib.parse.quote(key, safe='')}"
           f"?workspaceId={urllib.parse.quote(ws, safe='')}")
    reply = get(url, source="board", session=session, token=token, timeout=timeout)
    task_id = reply.get("id") if isinstance(reply, dict) else None
    if not isinstance(task_id, str) or not TASK_ID.match(task_id):
        raise SourceDown("board", "схема ответа")
    return card(task_id, session=session, token=token, workspace_id=ws, get=get, timeout=timeout,
                root=root, env=env, runner=runner)


def work_state(*, session=None, token=None, workspace_id=None, get=net.get, timeout=net.TIMEOUT,
               root=net.ROOT, env=None, runner=subprocess.run):
    """Work state сессий (`listForestWorkState`): список строк `{actorName, actorKind, step, branch, waiting,
    updatedAt, taskId, number, title, projectId, projectName}`, свежие сверху."""
    token = _auth(token, root, env, runner)
    url = f"{base(root=root, env=env)}/api/forest/{workspace_id or workspace(root)}/work-state"
    reply = get(url, source="board", session=session, token=token, timeout=timeout)
    if not isinstance(reply, list) or not all(isinstance(r, dict) for r in reply):
        raise SourceDown("board", "схема ответа")
    return reply
