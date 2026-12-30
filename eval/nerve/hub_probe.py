# -*- coding: utf-8 -*-
"""Проба initialize MCP-хаба :3050 в Нерве (IDEA-50): раз в 5 минут, после ответа — DELETE сессии.

05.11 хаб отвечал 500 на initialize ~12 ч, а HTTP /health оставался 200 — Нерв тревогу не поднимал. Здесь
проверяется сам вызов MCP: initialize → (DELETE). Три пробы подряд без ответа — событие release и coord и один
s-пункт владельцу на поломку; хаб ожил — сводка им же. Закрытая сессия не копится в хабе.
Сбой очереди — nerve.error release, следующий проход пробует снова.
"""
import json
import urllib.error
import urllib.request
from datetime import datetime, timedelta

from journal import DIGEST, NERVOUS

EVERY_S = 300
FAILS = 3
TIMEOUT = 10
INIT = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                   "clientInfo": {"name": "nerve-hub-probe", "version": "1"}}}
HINT = "в папке tAIBE: npm run mcp-hub:status"


def _parse(raw, req_id=1):
    """Ответ JSON-RPC: обычный JSON или событие SSE с id запроса."""
    text = raw.strip()
    if not text:
        raise ValueError("пустое тело")
    if text.startswith("{"):
        return json.loads(text)
    buf, events = [], []
    for line in text.splitlines():
        if line.startswith("data:"):
            buf.append(line[5:].lstrip())
        elif not line.strip() and buf:
            events.append(json.loads("\n".join(buf)))
            buf = []
    if buf:
        events.append(json.loads("\n".join(buf)))
    for event in events:
        if isinstance(event, dict) and str(event.get("id")) == str(req_id):
            return event
    raise ValueError("в ответе нет события с id запроса")


def _close(url, sid, timeout):
    req = urllib.request.Request(url, headers={"mcp-session-id": sid}, method="DELETE")
    try:
        urllib.request.urlopen(req, timeout=timeout).close()
    except Exception:  # noqa: BLE001 — сессию хаб уберёт сам по TTL
        pass


def initialize(url, timeout=TIMEOUT):
    """initialize + DELETE. (ok, detail)."""
    req = urllib.request.Request(
        url, data=json.dumps(INIT).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            sid = resp.headers.get("mcp-session-id")
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        exc.close()  # HTTPError wraps a temp file: an unclosed error object leaks it
        return False, f"HTTP {exc.code}"
    except Exception as exc:  # noqa: BLE001 — сеть, таймаут, соединение
        return False, f"{type(exc).__name__}: {exc}"[:200]
    if sid:
        _close(url, sid, timeout)
    if status != 200:
        return False, f"HTTP {status}"
    try:
        res = _parse(raw)
    except ValueError as exc:
        return False, f"ответ не JSON-RPC: {exc}"[:200]
    if "error" in res:
        return False, f"initialize: {res['error']}"[:200]
    if "result" not in res:
        return False, "initialize: в ответе нет result"
    return True, ""


def poll(ctx):
    url = (ctx.cfg.get("system") or {}).get("hub_mcp") or "http://127.0.0.1:3050/mcp"
    st = ctx.state.setdefault("hub_mcp", {"at": "", "fails": 0, "down_since": "", "alarmed": False})
    now = ctx.now
    last = datetime.fromisoformat(st["at"]) if st.get("at") else None
    if last and now - last < timedelta(seconds=EVERY_S):
        return
    st["at"] = now.isoformat(timespec="seconds")
    ok, detail = initialize(url)
    if ok:
        if st.get("alarmed"):
            ctx.emit(f"sys:hub-mcp:up:{st['down_since']}", "sys.hub", DIGEST, ["release", "coord"],
                     f"хаб MCP :3050 снова отвечает на initialize (лежал с {st['down_since'][11:16]})", "system")
        st.update(fails=0, down_since="", alarmed=False)
        return
    st["fails"] = st.get("fails", 0) + 1
    if not st.get("down_since"):
        st["down_since"] = now.astimezone(ctx.tz).isoformat(timespec="minutes")
    if st["fails"] < FAILS or st.get("alarmed"):
        return
    st["alarmed"] = True
    ctx.emit(f"sys:hub-mcp:down:{st['down_since']}", "sys.hub", NERVOUS, ["release", "coord"],
             f"хаб MCP :3050 не отвечает на initialize {FAILS} проб подряд ({detail}) — {HINT}", "system")
    _owner_item(ctx, st, detail)


def _owner_item(ctx, st, detail):
    if not (ctx.deliver and (ctx.cfg.get("queue") or {}).get("owner_items")):
        return
    when = datetime.fromisoformat(st["down_since"])
    iid = f"s-mcp-hub-{when:%d%m-%H%M}"
    try:
        import actions  # actions импортирует wake: импорт здесь, не в начале
        actions.owner_item(
            ctx, iid,
            "Нерв: хаб MCP :3050 не отвечает на initialize — 3 пробы подряд",
            f"Проба initialize раз в 5 мин три раза подряд получила отказ ({detail}). Сессии MCP с хабом сейчас не "
            f"подключаются.\n\nЧто сделать: в папке tAIBE `npm run mcp-hub:status`; если хаб лежит — "
            f"`npm run mcp-hub:restart hub`, затем `/mcp` в живых сессиях. Потом отметить «сделано».",
            cmd="npm run mcp-hub:status")
    except Exception as e:  # noqa: BLE001 — очередь недоступна: событие в журнале уже есть
        ctx.emit(f"sys:hub-mcp:item:{iid}", "nerve.error", DIGEST, ["release"],
                 f"пункт {iid} не создан: {type(e).__name__}: {e}"[:200], "system")
