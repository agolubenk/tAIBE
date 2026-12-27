#!/usr/bin/env python3
"""Очередь задач и роудмап по версиям a.b.c.d — OPS-77.

Пересчёт очереди задач и номера версии без вызова моделей: два раза в сутки (12:00 и 00:00 МСК)
по расписанию (шаблон launchd — `space.hrhelper.task-queue.plist`). Документ очереди — `work/task-queue`
(HR) и `work/taibe-task-queue` (tAIBE), kind `taskqueue`; страница /queue читает его в «Ходе работ».

Порядок очереди — детерминированный вес карточки t-boards (решение владельца 15.11 на Q-2 OPS-77):
- вид: аллерт (60) > идея (50) > ошибка (40) > задача (30) > ревью (20);
- приоритет/severity: critical/urgent (5) > high (4) > medium (3) > low (2) > без приоритета (1);
- срок `dueDate`: просрочено (+10), в течение 3 дней (+6), в течение 7 дней (+3);
- возраст карточки: старше 30 дней (+1), старше 90 дней (+2).
Вес = вид·10 + приоритет·2 + срок + возраст; равные — по сроку, затем по ключу карточки.

Номер версии Lavaeon `v.a.b.c.d` (решения владельца 15.11):
- `a` — глобальная версия продукта (из текущей версии релиза, `/api/public/release`), поднимает только владелец;
- `b` — фичи (строки плана `work` целиком) версии `v{a}`, закрытые с начала счёта;
- `c` — фичи других версий, закрытые с начала счёта;
- `d` — ошибки (карточки-ошибки t-boards), закрытые с начала счёта, без дублей.
Начало счёта — день принятия (первый пересчёт); при подъёме `a` счёт начинается заново с нуля.
У tAIBE версионирования нет (решение владельца на Q-4): в документе только очередь и план по доскам.

Запуск (Mac, ключи — env или связка ключей `hr-helper-mcp`):
    python3 infra/ai-council/task_queue.py [--product hr-helper|taibe|all] [--write] [--at ISO]
Без `--write` — только печать. Токен очереди — `OQ_TOKEN`, ключ досок — `T_BOARDS_API_KEY`,
адрес очереди — `OQ_URL` (по умолчанию ops-консоль HR), адрес досок — `T_BOARDS_URL`.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import ssl
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import config as config_mod  # noqa: E402  — кладёт .claude/scripts слоя в sys.path
import pipeline_settings  # noqa: E402
import tboards  # noqa: E402

OQ_URL = os.environ.get("OQ_URL", "https://ops.admin.hrhelper.space/api/oq/v1").rstrip("/")
BOARDS_URL = os.environ.get("T_BOARDS_URL", "https://d4dev.admin.hrhelper.space").rstrip("/")
MSK = dt.timezone(dt.timedelta(hours=3))
FINAL_SLUGS = ("done", "closed", "выполненные", "завершённые", "закрыто")
REVIEW_SLUGS = ("in-review", "на-ревью", "review")
ALERT_WORDS = ("алерт", "алерт!", "alert", "алерты")
QUEUE_TOP = 50

PRODUCTS = {
    "hr-helper": {"ws": "hr-helper-lavaeon", "doc": "task-queue", "versioning": True},
    "taibe": {"ws": "aiboards-eval", "doc": "taibe-task-queue", "versioning": False},
}

KIND_WEIGHT = {"alert": 60, "idea": 50, "bug": 40, "task": 30, "review": 20}
PRIO_WEIGHT = {"critical": 5, "urgent": 5, "high": 4, "medium": 3, "low": 2}
DUE_OVERDUE, DUE_3D, DUE_7D = 10, 6, 3
AGE_30D, AGE_90D = 1, 2


# ── ключи и HTTP очереди ─────────────────────────────────────────────────────
def secret(name: str) -> str:
    """Секрет из env, иначе из связки ключей `hr-helper-mcp` (как mcp-secret.sh)."""
    value = os.environ.get(name, "").strip()
    if value:
        return value
    try:
        out = subprocess.run(["security", "find-generic-password", "-s", "hr-helper-mcp", "-a", name, "-w"],
                             capture_output=True, text=True, timeout=10, check=True)
    except (OSError, subprocess.SubprocessError):
        raise SystemExit(f"нет секрета {name}: env или связка ключей hr-helper-mcp") from None
    return out.stdout.strip()


def queue_call(method: str, path: str, token: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{OQ_URL}{path}", data=data, method=method,
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    try:
        ctx = pipeline_settings._tls_context() or ssl.create_default_context()
        with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
            return json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as exc:
        if exc.code == 404 and method == "GET":
            return {}
        raise SystemExit(f"очередь: {method} {path} → HTTP {exc.code} {exc.read()[:200]!r}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise SystemExit(f"очередь недоступна: {method} {path} — {reason}") from None


def public_release() -> str:
    """Текущая версия продукта в подвалах (`/api/public/release`) — источник глобальной версии `a`."""
    url = OQ_URL.removesuffix("/api/oq/v1") + "/api/public/release"
    try:
        ctx = pipeline_settings._tls_context() or ssl.create_default_context()
        with urllib.request.urlopen(url, timeout=15, context=ctx) as resp:
            data = json.loads(resp.read() or b"{}")
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return ""
    return str(data.get("version") or "") if isinstance(data, dict) else ""


# ── карточки досок ───────────────────────────────────────────────────────────
def _date(raw) -> str:
    s = str(raw or "")
    return s[:10] if len(s) >= 10 and s[4] == "-" and s[7] == "-" else ""


def card_kind(project_slug: str, labels: list, bug: bool, status: str) -> str:
    """Вид карточки по порядку веса владельца: аллерт → идея → ошибка → задача → ревью."""
    names = {str(lb.get("name") or "").strip().lower() for lb in labels if isinstance(lb, dict)}
    if names & set(ALERT_WORDS):
        return "alert"
    if not bug and str(project_slug).upper() == "IDEA":
        return "idea"
    if bug:
        return "bug"
    if status.lower() in REVIEW_SLUGS:
        return "review"
    return "task"


def weight_of(card: dict, today: dt.date) -> int:
    w = KIND_WEIGHT.get(card["k"], KIND_WEIGHT["task"]) + PRIO_WEIGHT.get(str(card.get("s") or "").lower(), 1) * 2
    due = dt.date.fromisoformat(card["due"]) if card.get("due") else None
    if due:
        left = (due - today).days
        w += DUE_OVERDUE if left < 0 else DUE_3D if left <= 3 else DUE_7D if left <= 7 else 0
    created = dt.date.fromisoformat(card["cr"]) if card.get("cr") else None
    if created and (today - created).days >= 90:
        w += AGE_90D
    elif created and (today - created).days >= 30:
        w += AGE_30D
    return w


def rank_cards(cards: list, today: dt.date) -> list:
    """Очередь по весу: вес убывает, затем срок (раньше — выше), затем ключ."""
    for c in cards:
        c["w"] = weight_of(c, today)
    return sorted(cards, key=lambda c: (-c["w"], c.get("due") or "9999-12-31", c["key"]))


def fetch_cards(client: tboards.Client, final_slugs: tuple, budget_floor: int = 2) -> list:
    """Все карточки пространства: открытые и закрытые (для счёта d нужны те, что закрылись после начала счёта)."""
    cards: list = []
    for pid, project in client.projects().items():
        slug = str(project.get("slug") or "")
        bugs = client.get("/api/forest/{}/bugs", client.workspace, query={"projectId": pid})
        severity = {str(b.get("taskId")): str(b.get("severity") or "") for b in bugs or [] if isinstance(b, dict)}
        page, pages, seen = 1, 1, set()
        while page <= pages:
            if client.calls >= client.budget - budget_floor:
                print(f"бюджет ключа: проект {slug} остановлен на странице {page}", file=sys.stderr)
                break
            data = client.get("/api/task/tasks/{}", pid, query={"limit": 100, "page": page})
            data = data if isinstance(data, dict) else {}
            for col in (data.get("data") or {}).get("columns") or []:
                if not isinstance(col, dict):
                    continue
                status = str(col.get("slug") or "")
                fin = bool(col.get("isFinal")) or status in final_slugs
                for t in col.get("tasks") or []:
                    if not isinstance(t, dict):
                        continue
                    tid = str(t.get("id") or "")
                    if not tid or tid in seen:
                        continue
                    seen.add(tid)
                    bug = tid in severity
                    priority = str(t.get("priority") or "").lower()
                    completed = _date(t.get("completedAt"))
                    closed = bool(completed) or fin
                    cards.append({
                        "key": f"{slug}-{t.get('number')}", "id": tid, "t": str(t.get("title") or "")[:160],
                        "k": card_kind(slug, t.get("labels") or [], bug, status),
                        "s": (severity.get(tid) or priority) if bug else priority,
                        "st": status, "cr": _date(t.get("createdAt")),
                        "due": _date(t.get("dueDate")), "end": completed, "closed": closed,
                    })
            try:
                pages = max(1, min(int((data.get("pagination") or {}).get("totalPages") or 1), 50))
            except (TypeError, ValueError):
                pages = 1
            page += 1
    return cards


# ── версии a.b.c.d ───────────────────────────────────────────────────────────
def version_a(release: str) -> int | None:
    """Глобальная версия `a` из `v.A.B.C.D` (`v.0.33.117.225` → 0)."""
    raw = str(release or "").strip()
    if raw.startswith("v"):
        raw = raw.lstrip("v").lstrip(".")
    parts = raw.split(".")
    try:
        return int(parts[0]) if parts and parts[0].isdigit() else None
    except ValueError:
        return None


def feature_rows(work_docs: list) -> list:
    """Строки плана `work` (фичи) — без служебных документов и архива."""
    rows = []
    for doc in work_docs or []:
        if not isinstance(doc, dict):
            continue
        d = doc.get("data") if isinstance(doc.get("data"), dict) else {}
        if d.get("kind") in ("track", "memo", "stats", "boards", "verplan") or d.get("archived"):
            continue
        rows.append({"id": str(doc.get("id") or ""), "status": str(d.get("status") or ""),
                     "ver": str(d.get("ver") or ""), "end": _date(d.get("end"))})
    return rows


def version_counts(rows: list, bugs_closed: set, a: int, since: str) -> dict:
    """b — закрытые с `since` фичи версии v{a}; c — прочие закрытые фичи; d — закрытые ошибки."""
    b = c = 0
    for r in rows:
        if r["status"] != "done" or not r["end"] or r["end"] < since:
            continue
        if r["ver"].lower() == f"v{a}":
            b += 1
        else:
            c += 1
    d = sum(1 for key in bugs_closed if key)
    return {"a": a, "b": b, "c": c, "d": d, "number": f"v.{a}.{b}.{c}.{d}", "since": since}


def closed_bug_keys(cards: list, since: str) -> set:
    return {c["key"] for c in cards if c["k"] == "bug" and c["closed"] and c.get("end") and c["end"] >= since}


# ── документ очереди ─────────────────────────────────────────────────────────
def build_doc(product: str, ws_slug: str, cards: list, rows: list, prev: dict, release: str,
              now: dt.datetime) -> dict:
    msk = now.astimezone(MSK)
    today = msk.date()
    since = today.isoformat()
    version = None
    if PRODUCTS[product]["versioning"]:
        a = version_a(release)
        if a is not None:
            pv = prev.get("version") if isinstance(prev.get("version"), dict) else {}
            same = pv.get("a") == a and isinstance(pv.get("since"), str) and len(str(pv["since"])) == 10
            since = pv["since"] if same else since
            version = version_counts(rows, closed_bug_keys(cards, since), a, since)
    open_cards = [c for c in cards if not c["closed"]]
    queue = rank_cards([{k: c[k] for k in ("key", "t", "k", "s", "st", "due", "cr")} for c in open_cards], today)
    items = [{"key": c["key"], "ws": ws_slug, "t": c["t"][:120], "k": c["k"], "s": c["s"], "st": c["st"],
              "due": c.get("due") or "", "w": c["w"]} for c in queue[:QUEUE_TOP]]
    kinds = {"alert": 0, "idea": 0, "bug": 0, "task": 0, "review": 0}
    for c in open_cards:
        kinds[c["k"]] = kinds.get(c["k"], 0) + 1
    return {
        "kind": "taskqueue", "product": product, "ws": ws_slug,
        "at": now.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "atMsk": msk.strftime("%d.%m %H:%M"),
        "version": version, "open": len(open_cards), "kinds": kinds, "items": items,
        "more": max(0, len(open_cards) - len(items)),
    }


def put_doc(token: str, doc_id: str, data: dict) -> int | None:
    prev = queue_call("GET", f"/db/work/{doc_id}", token) or {}
    body = {"data": data}
    if prev.get("version") is not None:
        body["ifVersion"] = prev["version"]
    return queue_call("PUT", f"/db/work/{doc_id}", token, body).get("version")


def board_client(workspace_slug: str, key: str) -> tboards.Client:
    tmp = tboards.Client(BOARDS_URL, key, "", workspace_slug, workspace_slug, budget=95)
    ws = [w for w in tmp.workspaces() if str(w.get("slug") or "") == workspace_slug]
    tmp.close()
    if not ws:
        raise SystemExit(f"пространство {workspace_slug} не найдено у ключа досок")
    return tboards.Client(BOARDS_URL, key, str(ws[0]["id"]), workspace_slug, str(ws[0].get("name") or workspace_slug),
                          budget=95)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Очередь задач и роувмап по версиям a.b.c.d (OPS-77)")
    ap.add_argument("--product", default="hr-helper", choices=[*PRODUCTS, "all"])
    ap.add_argument("--write", action="store_true", help="записать в очередь (без флага — только печать)")
    ap.add_argument("--at", default="", help="момент пересчёта (ISO), по умолчанию сейчас")
    args = ap.parse_args(argv)
    now = dt.datetime.fromisoformat(args.at).astimezone(dt.timezone.utc) if args.at else dt.datetime.now(dt.timezone.utc)
    token = secret("OQ_TOKEN")
    key = secret("T_BOARDS_API_KEY")
    meta = queue_call("GET", "/products", token)
    visible = {str(p.get("slug")) for p in (meta.get("products") or []) if isinstance(p, dict)} if isinstance(meta, dict) else set()
    work = queue_call("GET", "/db/work", token)
    docs = work.get("docs", work) if isinstance(work, dict) else work
    rows = feature_rows(docs if isinstance(docs, list) else [])
    release = public_release()
    products = [args.product] if args.product != "all" else list(PRODUCTS)
    for product in products:
        if visible and product not in visible:
            print(f"{product}: пропуск — токен очереди видит продукты {sorted(visible)}")
            continue
        conf = PRODUCTS[product]
        with board_client(conf["ws"], key) as client:
            cards = fetch_cards(client, FINAL_SLUGS)
        prev = queue_call("GET", f"/db/work/{conf['doc']}", token) or {}
        doc = build_doc(product, conf["ws"], cards, rows, prev.get("data") or {}, release, now)
        if args.write:
            ver = put_doc(token, conf["doc"], doc)
            print(f"{product}: {conf['doc']} v{ver}, открытых {doc['open']}"
                  + (f", версия {doc['version']['number']}" if doc["version"] else ""))
        else:
            print(json.dumps(doc, ensure_ascii=False)[:2000])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
