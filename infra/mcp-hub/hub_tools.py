#!/usr/bin/env python3
"""Сколько tools хаб 1mcp отдаёт от каждого сервера — для status и check (lib/mcp-hub-health.sh).

AUTO-97: /health/mcp называл OAuth-сервер «готов» при 0 его tools в tools/list (Notion без входа), check
выходил с кодом 0. Здесь — разбор ответа tools/list и поиск готовых серверов без tools; сеть — только в
fetch_tool_names (initialize → tools/list по страницам → DELETE сессии).

    python3 -I infra/mcp-hub/hub_tools.py --url http://127.0.0.1:3050/mcp --ready notion,t-boards

Код 1 — у готового сервера 0 tools или хаб не ответил. Тесты — test_hub_tools.py.
"""
from __future__ import annotations

import argparse
import json
import sys
import urllib.request

SEP = "_1mcp_"


def parse_rpc(raw: str) -> dict:
    """Ответ JSON-RPC: обычный JSON или SSE (последнее событие data:). Пустой ответ — {}."""
    text = raw.strip()
    if not text:
        return {}
    if text.startswith("{"):
        return json.loads(text)
    events = [line[5:].strip() for line in text.splitlines() if line.startswith("data:") and line[5:].strip()]
    return json.loads(events[-1]) if events else {}


def tool_names(response: dict) -> list[str]:
    """Имена tools из ответа tools/list. Ошибка JSON-RPC — RuntimeError."""
    if "error" in response:
        raise RuntimeError(f"tools/list: {response['error']}")
    return [t["name"] for t in (response.get("result") or {}).get("tools", []) if isinstance(t, dict) and t.get("name")]


def tool_counts(names: list[str], servers: list[str]) -> dict[str, int]:
    """Число tools каждого сервера по префиксу `<server>_1mcp_`."""
    return {s: sum(1 for n in names if n.startswith(s + SEP)) for s in servers}


def zero_tool_servers(ready: list[str], names: list[str]) -> list[str]:
    """Готовые по /health/mcp серверы, у которых в tools/list нет ни одного tool."""
    return sorted(s for s, n in tool_counts(names, ready).items() if n == 0)


class Session:
    def __init__(self, url: str, timeout: float) -> None:
        self.url, self.timeout, self.sid, self.seq = url, timeout, None, 0

    def _request(self, method: str, body: dict | None = None) -> str:
        headers = {"Accept": "application/json, text/event-stream"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        if self.sid:
            headers["mcp-session-id"] = self.sid
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.url, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            self.sid = resp.headers.get("mcp-session-id") or self.sid
            return resp.read().decode()

    def rpc(self, method: str, params: dict) -> dict:
        self.seq += 1
        return parse_rpc(self._request("POST", {"jsonrpc": "2.0", "id": self.seq, "method": method, "params": params}))

    def notify(self, method: str) -> None:
        self._request("POST", {"jsonrpc": "2.0", "method": method})

    def close(self) -> None:
        if self.sid:
            try:
                self._request("DELETE")
            except Exception:  # noqa: BLE001 — сессию хаб уберёт сам по таймауту
                pass


def fetch_tool_names(url: str, timeout: float = 30) -> list[str]:
    """initialize, затем tools/list по всем страницам (nextCursor). Только чтение."""
    s = Session(url, timeout)
    try:
        init = s.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                    "clientInfo": {"name": "mcp-hub-status", "version": "1"}})
        if "error" in init:
            raise RuntimeError(f"initialize: {init['error']}")
        s.notify("notifications/initialized")
        names: list[str] = []
        cursor = None
        for _ in range(50):
            res = s.rpc("tools/list", {"cursor": cursor} if cursor else {})
            names += tool_names(res)
            cursor = (res.get("result") or {}).get("nextCursor")
            if not cursor:
                break
        return names
    finally:
        s.close()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--url", default="http://127.0.0.1:3050/mcp")
    ap.add_argument("--ready", default="", help="готовые серверы через запятую (из /health/mcp)")
    ap.add_argument("--timeout", type=float, default=30)
    args = ap.parse_args()
    ready = [s.strip() for s in args.ready.split(",") if s.strip()]
    try:
        names = fetch_tool_names(args.url, args.timeout)
    except Exception as exc:  # noqa: BLE001
        print(f"  ✗ хаб tools/list: {exc}")
        return 1
    zero = zero_tool_servers(ready, names)
    for server in zero:
        print(f"  ✗ {server}: подключён, но инструментов 0 — npm run mcp-hub:auth")
    return 1 if zero else 0


if __name__ == "__main__":
    sys.exit(main())
