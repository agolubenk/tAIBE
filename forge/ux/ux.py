#!/usr/bin/env python3
"""forge ux — экраны ревью, проверок и дашборд агентской активности (P2, FORGE-5).

Дашборд: сводка журнала аудита (боты, действия, последние события), активные ключи,
очередь слияния и проверки. Экран ревью: MR, апрувы, проверки, допуск к мёржу и место
в очереди. Экран проверок: check runs по коммиту/MR. Дизайн-система и бренд —
`forge/ux/static/tokens.css` и `forge/ux/static/forge-mark.svg`. Чтение — из общей
sqlite контрольного пункта; сервер только читает.

Запуск:
  FORGE_STATE_DIR=/var/lib/forge FORGE_POLICY_RULES=forge/policy/policy.json \\
  python3 forge/ux/ux.py --port 8093
"""
from __future__ import annotations

import argparse
import html
import json
import os
import sqlite3
import sys
import urllib.parse
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_POLICY_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "policy")
if _POLICY_DIR not in sys.path:
    sys.path.insert(0, _POLICY_DIR)
import policy  # noqa: E402

_COMMON_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from cli import cli_main  # noqa: E402

BRAND = {
    "name": "tAIBE Forge",
    "short": "Forge",
    "tagline": "Код и задачи команды — на своей машине",
}
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
STATIC_FILES = {
    "tokens.css": "text/css; charset=utf-8",
    "forge-mark.svg": "image/svg+xml",
}
CHECK_LABEL = {
    "queued": ("в очереди", ""),
    "in_progress": ("идёт", "warn"),
    "completed": ("завершена", "info"),
    "success": ("успех", "ok"),
    "neutral": ("нейтрально", "info"),
    "skipped": ("пропущено", ""),
    "failure": ("провал", "fail"),
    "cancelled": ("отменена", "warn"),
    "timed_out": ("таймаут", "fail"),
    "action_required": ("нужно действие", "warn"),
}
STATE_LABEL = {"opened": ("открыт", "info"), "merged": ("слит", "ok"), "closed": ("закрыт", "")}


def esc(value) -> str:
    return html.escape("" if value is None else str(value), quote=True)


def _badge(text: str, kind: str = "") -> str:
    cls = f"badge {kind}".strip()
    return f'<span class="{cls}">{esc(text)}</span>'


def _check_badge(status: str, conclusion: str | None) -> str:
    if status == "completed" and conclusion:
        label, kind = CHECK_LABEL.get(conclusion, (conclusion, ""))
    else:
        label, kind = CHECK_LABEL.get(status, (status, ""))
    return _badge(label, kind)


def _layout(title: str, body: str, active: str = "") -> str:
    def nav_link(href: str, label: str, key: str) -> str:
        cls = ' class="active"' if active == key else ""
        return f'<a href="{href}"{cls}>{label}</a>'

    return f"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(title)} · {esc(BRAND["name"])}</title>
<link rel="stylesheet" href="/static/tokens.css">
</head>
<body>
<header class="topbar">
  <a class="brand" href="/"><img src="/static/forge-mark.svg" alt=""><span>{esc(BRAND["name"])}</span></a>
  <nav class="nav">
    {nav_link("/", "Дашборд", "dashboard")}
    {nav_link("/checks", "Проверки", "checks")}
  </nav>
</header>
<main class="container">
{body}
</main>
<footer>{esc(BRAND["name"])} — {esc(BRAND["tagline"])} · <a href="/health">health</a></footer>
</body>
</html>"""


def _latest(runs: list[dict]) -> list[dict]:
    latest: dict[tuple, dict] = {}
    for run in runs:
        latest[(run["project"], run["ref"], run["name"])] = run
    return sorted(latest.values(), key=lambda r: (r["project"], r["ref"], r["name"]))


def dashboard_data(svc: policy.PolicyService) -> dict:
    now = int(svc.clock())
    with svc._read() as conn:
        total = conn.execute("SELECT COUNT(*) FROM audit").fetchone()[0]
        rows = conn.execute("SELECT seq, at, action, record FROM audit ORDER BY seq DESC LIMIT 500").fetchall()
        checks = [svc._check(r) for r in conn.execute("SELECT * FROM checks ORDER BY updated_at, rowid").fetchall()]
        queue_active = conn.execute(
            "SELECT COUNT(*) FROM merge_queue WHERE state IN ('queued', 'testing')").fetchone()[0]
    events = []
    bots: Counter = Counter()
    actions: Counter = Counter()
    recent = 0
    for row in rows:
        try:
            rec = json.loads(row["record"])
        except ValueError:
            rec = {}
        who = rec.get("bot") or rec.get("actor") or ""
        events.append({
            "seq": row["seq"], "at": policy.iso(row["at"]), "action": row["action"],
            "who": who, "session": rec.get("session", ""), "project": rec.get("project", ""),
            "outcome": rec.get("outcome", ""),
        })
        if who:
            bots[who] += 1
        actions[row["action"]] += 1
        if row["at"] >= now - 86400:
            recent += 1
    try:
        with svc._read() as conn:
            tokens_active = conn.execute(
                "SELECT COUNT(*) FROM tokens WHERE revoked_at IS NULL AND expires_at > ?", (now,)).fetchone()[0]
    except sqlite3.OperationalError:
        tokens_active = 0
    latest_checks = _latest(checks)
    return {
        "total": total,
        "recent_24h": recent,
        "events": events[:20],
        "bots": bots.most_common(6),
        "actions": actions.most_common(6),
        "active_tokens": tokens_active,
        "queue_active": queue_active,
        "checks_total": len(latest_checks),
        "checks_bad": sum(1 for c in latest_checks if c["status"] != "completed" or c["conclusion"] not in (
            "success", "neutral", "skipped")),
        "agents": sorted(svc.config.agents),
        "generated_at": policy.iso(now),
    }


def render_dashboard(data: dict) -> str:
    cards = f"""<h1>Дашборд агентской активности</h1>
<p class="sub">{esc(BRAND["name"])} · сводка на {esc(data["generated_at"])}</p>
<div class="grid cols-3">
  <div class="card stat"><span class="num">{data["total"]}</span><span class="label">событий аудита</span></div>
  <div class="card stat"><span class="num">{data["recent_24h"]}</span><span class="label">событий за 24 ч</span></div>
  <div class="card stat"><span class="num">{data["active_tokens"]}</span><span class="label">активных ключей</span></div>
  <div class="card stat"><span class="num">{data["queue_active"]}</span><span class="label">MR в очереди слияния</span></div>
  <div class="card stat"><span class="num">{data["checks_bad"]}</span><span class="label">проверок требуют внимания</span></div>
  <div class="card stat"><span class="num">{len(data["agents"])}</span><span class="label">ботов-ролей</span></div>
</div>
<div class="grid cols-2 section">
  <div class="card"><h2>Боты</h2>{_count_table(data["bots"], "бот")}</div>
  <div class="card"><h2>Действия</h2>{_count_table(data["actions"], "действие")}</div>
</div>
<div class="card section">
  <h2>Последние события</h2>
  {_events_table(data["events"])}
</div>"""
    return _layout("Дашборд", cards, "dashboard")


def _count_table(items: list[tuple], header: str) -> str:
    if not items:
        return '<p class="empty">Пока пусто.</p>'
    rows = "".join(f"<tr><td>{esc(name)}</td><td class='mono'>{count}</td></tr>" for name, count in items)
    return f'<table class="table"><thead><tr><th>{esc(header)}</th><th>событий</th></tr></thead><tbody>{rows}</tbody></table>'


def _events_table(events: list[dict]) -> str:
    if not events:
        return '<p class="empty">Событий нет.</p>'
    rows = []
    for e in events:
        rows.append(
            f"<tr><td class='mono'>{esc(e['at'])}</td><td>{esc(e['action'])}</td>"
            f"<td>{esc(e['who'])}</td><td class='mono'>{esc(e['outcome'])}</td>"
            f"<td>{esc(e['project'])}</td></tr>")
    return ('<table class="table"><thead><tr><th>время</th><th>действие</th><th>бот / актор</th>'
            f"<th>итог</th><th>проект</th></tr></thead><tbody>{''.join(rows)}</tbody></table>")


def render_review(status: dict, mr: dict | None) -> str:
    project, iid = status["project"], status["mr_iid"]
    if not status.get("tracked") or mr is None:
        body = f"""<h1>Ревью {esc(project)}#{iid}</h1>
<div class="banner fail">MR не отслеживается: нет события merge_request по нему.</div>"""
        return _layout(f"Ревью {project}#{iid}", body)

    state_label, state_kind = STATE_LABEL.get(status["state"], (status["state"], ""))
    author_badge = _badge("бот", "bot") if status["agent_author"] else _badge("человек", "")
    if status["eligible"]:
        banner = '<div class="banner ok"><strong>Готов к слиянию</strong> — апрувы и проверки в порядке.</div>'
    else:
        reasons = "".join(f"<li>{esc(r)}</li>" for r in status["reasons"])
        banner = f'<div class="banner fail"><strong>Слияние заблокировано</strong><ul>{reasons}</ul></div>'
    appr = status["approvals"]
    reviewers = ", ".join(esc(r) for r in appr["reviewers"]) or "—"
    queue = status["queue"]
    queue_html = (f"#{queue['id']} · {esc(queue['state'])} · позиция {queue['position']}"
                  if queue else "не в очереди")
    runs = status["checks"]["runs"]
    if runs:
        check_rows = "".join(
            f"<tr><td class='mono'>{esc(r['name'])}</td><td>{_check_badge(r['status'], r['conclusion'])}</td>"
            f"<td>{esc(r['summary'])}</td><td class='mono'>{esc(r['updated_at'])}</td></tr>" for r in runs)
        checks_html = ('<table class="table"><thead><tr><th>проверка</th><th>итог</th><th>сводка</th>'
                       f"<th>обновлена</th></tr></thead><tbody>{check_rows}</tbody></table>")
    else:
        checks_html = '<p class="empty">Проверок нет.</p>'
    body = f"""<div class="row"><h1>Ревью {esc(project)}#{iid}</h1>{_badge(state_label, state_kind)}</div>
<p class="sub">Автор: {esc(status["author"])} {author_badge} · ветка <span class="mono">{esc(status["target_branch"] or "—")}</span>
· head <span class="mono">{esc((status["head_sha"] or "—")[:12])}</span></p>
{banner}
<div class="grid cols-2">
  <div class="card">
    <h2>Апрувы</h2>
    <dl class="kv">
      <dt>собрано</dt><dd><strong>{appr["count"]}</strong> / {appr["required"]}</dd>
      <dt>нужен человек</dt><dd>{"да" if appr["require_human"] else "нет"}</dd>
      <dt>апруверы</dt><dd>{reviewers}</dd>
    </dl>
  </div>
  <div class="card">
    <h2>Очередь слияния</h2>
    <dl class="kv">
      <dt>позиция</dt><dd>{esc(queue_html)}</dd>
      <dt>обязательные проверки</dt><dd>{esc(", ".join(status["checks"]["required"]) or "—")}</dd>
    </dl>
  </div>
</div>
<div class="card section">
  <h2>Проверки {_badge("пройдены" if status["checks"]["passed"] else "не пройдены",
                       "ok" if status["checks"]["passed"] else "fail")}</h2>
  {checks_html}
</div>"""
    return _layout(f"Ревью {project}#{iid}", body, "dashboard")


def render_checks(checks: list[dict], project: str = "", ref: str = "", mr_iid: int | None = None) -> str:
    title = "Проверки"
    if project and mr_iid:
        title = f"Проверки {project}#{mr_iid}"
    elif project and ref:
        title = f"Проверки {project}@{ref[:12]}"
    rows = []
    for c in _latest(checks)[-100:]:
        review = (f'<a href="/review?project={urllib.parse.quote(c["project"], safe="")}&mr={c["mr_iid"]}">'
                  f'{esc(c["project"])}#{c["mr_iid"]}</a>') if c["mr_iid"] else "—"
        rows.append(
            f"<tr><td class='mono'>{esc(c['name'])}</td><td>{_check_badge(c['status'], c['conclusion'])}</td>"
            f"<td>{esc(c['summary'])}</td><td class='mono'>{esc(c['ref'][:12])}</td><td>{review}</td>"
            f"<td class='mono'>{esc(c['updated_at'])}</td></tr>")
    if rows:
        table = ('<table class="table"><thead><tr><th>проверка</th><th>итог</th><th>сводка</th>'
                 '<th>коммит</th><th>MR</th><th>обновлена</th></tr></thead>'
                 f"<tbody>{''.join(rows)}</tbody></table>")
    else:
        table = '<p class="empty">Проверок нет.</p>'
    body = f"""<h1>{esc(title)}</h1>
<p class="sub">Check runs, которые агенты и CI пишут через forge policy (Checks API в GitLab нет).</p>
<div class="card">{table}</div>"""
    return _layout(title, body, "checks")


def review_page(svc: policy.PolicyService, project: str | None, mr_raw: str | None) -> tuple[int, str]:
    if not project or not mr_raw:
        return 400, _layout("Ошибка", '<div class="banner fail">Нужны параметры project и mr.</div>')
    try:
        iid = policy._validate_iid(int(mr_raw), "mr")
        policy._validate_project(project)
    except (ValueError, policy.PolicyError) as e:
        message = getattr(e, "error", "mr must be a positive integer")
        return 400, _layout("Ошибка", f'<div class="banner fail">{esc(message)}</div>')
    mr = svc.get_mr(project, iid)
    status = svc.merge_status(project, iid)
    return (200 if mr else 404), render_review(status, mr)


def checks_page(svc: policy.PolicyService, query: dict) -> tuple[int, str]:
    project, ref, mr_raw = query.get("project") or None, query.get("ref") or None, query.get("mr") or None
    try:
        mid = policy._validate_iid(int(mr_raw), "mr") if mr_raw else None
        checks = svc.list_checks(project=project, ref=ref, mr_iid=mid)
    except (ValueError, policy.PolicyError) as e:
        message = getattr(e, "error", "bad query")
        return 400, _layout("Ошибка", f'<div class="banner fail">{esc(message)}</div>')
    return 200, render_checks(checks, project or "", ref or "", mid)


def make_handler(svc: policy.PolicyService):
    class Handler(BaseHTTPRequestHandler):
        timeout = 10

        def _headers(self, code: int, ctype: str, length: int) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(length))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' data:")
            self.end_headers()

        def _send(self, code: int, body: bytes, ctype: str) -> None:
            self._headers(code, ctype, len(body))
            self.wfile.write(body)

        def _html(self, code: int, page: str) -> None:
            self._send(code, page.encode("utf-8"), "text/html; charset=utf-8")

        def _json(self, code: int, payload: dict) -> None:
            self._send(code, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json")

        def _dispatch(self, fn) -> None:
            try:
                fn()
            except sqlite3.OperationalError as e:
                print(f"forge ux: database error: {e}", file=sys.stderr)
                self._html(503, _layout("Ошибка", '<div class="banner fail">База занята, повторите.</div>'))
            except Exception as e:  # noqa: BLE001 — страница получает HTML, не обрыв
                print(f"forge ux: internal error: {e!r}", file=sys.stderr)
                self._html(500, _layout("Ошибка", '<div class="banner fail">Внутренняя ошибка.</div>'))

        def _get(self) -> None:
            path = self.path.split("?", 1)[0]
            raw_query = urllib.parse.urlsplit(self.path).query
            query = {k: v[-1] for k, v in urllib.parse.parse_qs(raw_query, keep_blank_values=True).items()}
            if path == "/health":
                self._json(200, {"ok": True, "brand": BRAND["name"]})
            elif path == "/":
                self._html(200, render_dashboard(dashboard_data(svc)))
            elif path == "/review":
                code, page = review_page(svc, query.get("project"), query.get("mr"))
                self._html(code, page)
            elif path == "/checks":
                code, page = checks_page(svc, query)
                self._html(code, page)
            elif path.startswith("/static/"):
                name = path[len("/static/"):]
                if name not in STATIC_FILES:
                    self._html(404, _layout("Не найдено", '<div class="banner fail">Нет такого файла.</div>'))
                    return
                with open(os.path.join(STATIC_DIR, name), "rb") as f:
                    self._send(200, f.read(), STATIC_FILES[name])
            else:
                self._html(404, _layout("Не найдено", '<div class="banner fail">Страница не найдена.</div>'))

        def do_GET(self):  # noqa: N802
            self._dispatch(self._get)

        def _not_allowed(self) -> None:
            self._json(405, {"ok": False, "error": "method not allowed"})

        do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _not_allowed

        def log_message(self, *args):  # тишина в stderr
            pass

    return Handler


class ForgeUXHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16


def make_server(host: str, port: int, svc: policy.PolicyService) -> ThreadingHTTPServer:
    return ForgeUXHTTPServer((host, port), make_handler(svc))


@cli_main("ux")
def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge ux: дашборд, экраны ревью и проверок")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=int(os.environ.get("FORGE_UX_PORT", "8093")))
    p.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    p.add_argument("--config", default=os.environ.get("FORGE_POLICY_RULES", "policy.json"))
    args = p.parse_args(argv)
    svc = policy.PolicyService(args.state, policy.load_rules(args.config))
    server = make_server(args.host, args.port, svc)
    print(f"forge ux: http://{args.host}:{args.port} (state {args.state})", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
