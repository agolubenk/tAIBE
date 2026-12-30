# -*- coding: utf-8 -*-
"""Итог деплоя и проба прода после мёржа (SE-60 S60-3, `docs/specs/merge-train.md` Ф3).

Блок `deploy` в `instances/<slug>.json`: `workflow`, `base_url`, `probes` [{path, codes}], `timeout_min`,
`start_wait_min`. У tAIBE блока нет (мёрж не деплоит) — модуль ничего не делает. У HR мёрж в main запускает
`deploy-contabo.yml`.

- После мёржа (`gh_source._gh_closed`) `record_merged` кладёт пункт в `ctx.state["deploy"]["items"]`: PR, sha мёржа.
- `poll` на каждом проходе Нерва ищет прогон workflow для sha мёржа. Нет прогона за `start_wait_min` — «без деплоя»
  (`paths-ignore`: документы, `.claude/**`).
- Прогон идёт — ждём. `timeout_min` считается от старта прогона (`in_progress`). Не кончился — красное событие.
- Прогон прошёл (`success`) — пробы прода: GET без редиректов, тайм-аут 10 с, ожидаемый код. До красного — 3 попытки
  за 2 мин (edge может ещё отдавать старый контейнер).
- Отменённый прогон не красное, если позже прошёл прогон для коммита-потомка: итог «выкачен прогоном `<sha>`».
- Итог пишется в пункт (`text`, `outcome`) и уходит одним событием: зелёное — `coord` (digest), красное — `release`
  (nervous) с причиной. Строка PR живёт в документе релиза, пока пункт есть в состоянии; итог старше `DONE_KEEP_S`
  убирается.
"""
import json
import time

import sources
from journal import DIGEST, NERVOUS

DEFAULT_TIMEOUT = 120
DEFAULT_START_WAIT = 10
PROBE_TRIES = 3
PROBE_DELAY_S = 60          # между пробами: 3 попытки за 2 мин в одном проходе, не завися от ночного интервала
DONE_KEEP_S = 3600
WORKFLOWS = ".github/workflows/"
MANUAL_EVENTS = ("workflow_dispatch", "schedule", "repository_dispatch", "workflow_call")
SLEEP = time.sleep


def config(cfg):
    """Нормализованный блок `deploy` или None (блока нет или он не разобран — деплой не отслеживается)."""
    d = (cfg or {}).get("deploy")
    if not isinstance(d, dict):
        return None
    wf, base, probes = d.get("workflow"), d.get("base_url"), d.get("probes")
    if not isinstance(wf, str) or not wf.strip() or not isinstance(base, str) or not base.startswith("http"):
        return None
    if not isinstance(probes, list) or not probes:
        return None
    out = []
    for p in probes:
        if not isinstance(p, dict) or not isinstance(p.get("path"), str) or not p["path"].startswith("/"):
            return None
        codes = p.get("codes")
        if not isinstance(codes, list) or not codes or not all(isinstance(c, int) for c in codes):
            return None
        out.append({"path": p["path"], "codes": list(codes)})
    return {"workflow": wf, "base_url": base.rstrip("/"), "probes": out,
            "timeout_min": int(d.get("timeout_min", DEFAULT_TIMEOUT)),
            "start_wait_min": int(d.get("start_wait_min", DEFAULT_START_WAIT))}


def _iso(ctx):
    return ctx.now.strftime("%Y-%m-%dT%H:%M:%SZ")


def record_merged(ctx, repo, n, p):
    """Запомнить мёрж PR n: sha мёржа для поиска прогона workflow. Сбой gh — исключение (PR остаётся в known)."""
    code, out, err = sources.run(["gh", "pr", "view", str(n), "--repo", repo, "--json", "mergeCommit,mergedAt"])
    if code != 0:
        raise RuntimeError(f"gh pr view {repo}#{n} mergeCommit: {err.strip()[:200]}")
    d = json.loads(out)
    sha = (d.get("mergeCommit") or {}).get("oid") or ""
    if not sha:
        raise RuntimeError(f"#{n}: нет sha мёржа")
    items = ctx.state.setdefault("deploy", {}).setdefault("items", {})
    items[str(n)] = {"pr": n, "sha": sha, "head": p.get("head") or "",
                     "merged_at": d.get("mergedAt") or _iso(ctx), "state": "waiting", "run_id": None}
    return items[str(n)]


def _runs(repo, workflow, sha=None):
    """Прогоны workflow (последние), только этого файла. sha — фильтр по голове (REST head_sha)."""
    q = f"repos/{repo}/actions/runs?per_page=30" + (f"&head_sha={sha}" if sha else "")
    code, out, err = sources.run(["gh", "api", q])
    if code != 0:
        raise RuntimeError(f"gh api actions/runs: {err.strip()[:200]}")
    runs = json.loads(out).get("workflow_runs") or []
    want = WORKFLOWS + workflow
    # ручной запуск (rollback) имеет head_sha ветки, а не выкаченный ref: доказательство деплоя только push
    return [r for r in runs if (r.get("path") or "").endswith(want)
            and (r.get("event") or "push") not in MANUAL_EVENTS]


def _latest(runs):
    return max(runs, key=lambda r: (r.get("created_at") or "", r.get("id") or 0)) if runs else None


def _descendant_ok(repo, workflow, sha, not_after):
    """Последний успешный прогон workflow на коммите-потомке sha (не позже not_after по created_at) или None."""
    for r in sorted(_runs(repo, workflow), key=lambda r: r.get("created_at") or "", reverse=True):
        other = r.get("head_sha") or ""
        if not other or other == sha or r.get("conclusion") != "success":
            continue
        code, out, _ = sources.run(["gh", "api", f"repos/{repo}/compare/{sha}...{other}", "--jq", ".status"])
        if code == 0 and out.strip() in ("ahead", "identical"):
            return r
    return None


def http_code(url):
    """HTTP GET без редиректов, тайм-аут 10 с. Код ответа или 0 (сеть, тайм-аут)."""
    import urllib.error
    import urllib.request

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **kw):
            return None

    opener = urllib.request.build_opener(NoRedirect)
    try:
        with opener.open(urllib.request.Request(url, method="GET"), timeout=10) as resp:
            return resp.status
    except urllib.error.HTTPError as e:
        e.close()  # HTTPError wraps a temp file: an unclosed error object leaks it
        return e.code
    except Exception:  # noqa: BLE001 — сеть Mac, тайм-аут: проба не прошла
        return 0


def _finish(ctx, item, outcome, text, key):
    """Итог пункта: одно событие (зелёное — coord digest, красное — release nervous)."""
    item.update(state="done", outcome=outcome, text=text, finished_at=_iso(ctx))
    cls, to = (DIGEST, ["coord"]) if outcome == "ok" else (NERVOUS, ["release"])
    ctx.emit(key, "deploy.result", cls, to, f"#{item['pr']} {text}", "release", pr=item["pr"], sha=item["sha"])


def _probe(ctx, cfg, item):
    """Один круг проб. Все прошли — True; иначе False."""
    bad = []
    for p in cfg["probes"]:
        code = http_code(cfg["base_url"] + p["path"])
        if code not in p["codes"]:
            bad.append(f"{p['path']} → {code or 'нет ответа'}")
    if not bad:
        return True, ""
    return False, "; ".join(bad)


def poll(ctx, known):
    """Один проход по пунктам деплоя. → {номер PR: {"text", "outcome"}} для строк документа релиза."""
    cfg = config(ctx.cfg)
    if cfg is None:
        return {}
    repo = ctx.cfg["github"]["repo"]
    items = ctx.state.setdefault("deploy", {}).setdefault("items", {})
    for num in list(items):
        item = items[num]
        if item.get("state") == "done":
            at = sources._ts(item.get("finished_at") or "")
            if at is None or (ctx.now - at).total_seconds() > DONE_KEEP_S:
                del items[num]
            continue
        try:
            _step(ctx, cfg, repo, item)
        except Exception as e:  # noqa: BLE001 — один пункт не обрывает проход; повтор на следующем
            print(f"deploy #{item['pr']}: {e}", flush=True)
    out = {}
    for num, item in items.items():
        out[num] = {"text": item.get("text") or ("ждёт деплой" if item["state"] == "waiting" else "деплой идёт"),
                    "outcome": item.get("outcome") or ""}
    return out


def _step(ctx, cfg, repo, item):
    sha = item["sha"]
    if item["state"] == "waiting":
        run = _latest(_runs(repo, cfg["workflow"], sha))
        if run is None:
            merged = sources._ts(item.get("merged_at") or "")
            if merged and (ctx.now - merged).total_seconds() > cfg["start_wait_min"] * 60:
                _finish(ctx, item, "ok", "без деплоя", f"deploy:ok:{item['pr']}:{sha}:none")
            return
        item.update(state="running", run_id=run.get("id"))
        _step(ctx, cfg, repo, item)
        return
    if item["state"] == "running":
        run = _latest(_runs(repo, cfg["workflow"], sha)) or {}
        if item.get("run_id") is None:
            item["run_id"] = run.get("id")
        if run.get("status") != "completed":
            started = sources._ts(run.get("run_started_at") or run.get("created_at") or "")
            if started and (ctx.now - started).total_seconds() > cfg["timeout_min"] * 60:
                _finish(ctx, item, "red", f"деплой не кончился за {cfg['timeout_min']} мин (прогон {run.get('id')})",
                        f"deploy:red:{item['pr']}:{sha}:{run.get('id')}:timeout")
            return
        conclusion = run.get("conclusion") or "unknown"
        if conclusion == "success":
            item["state"] = "probes"
            item["probe_tries"] = 0
            item["probe_first"] = ""
            _step(ctx, cfg, repo, item)
            return
        if conclusion == "cancelled":
            later = _descendant_ok(repo, cfg["workflow"], sha, ctx.now)
            if later:
                _finish(ctx, item, "ok", f"выкачен прогоном {str(later.get('head_sha'))[:9]}",
                        f"deploy:ok:{item['pr']}:{sha}:{later.get('id')}")
                return
            # ждущий прогон могли отменить новым ждущим: потомок ещё может пройти — не красное до тайм-аута
            started = sources._ts(run.get("run_started_at") or run.get("created_at") or "")
            if not started or (ctx.now - started).total_seconds() <= cfg["timeout_min"] * 60:
                return
        _finish(ctx, item, "red", f"прогон {run.get('id')} {conclusion}",
                f"deploy:red:{item['pr']}:{sha}:{run.get('id')}:{conclusion}")
        return
    if item["state"] == "probes":
        ok, why = False, ""
        for attempt in range(PROBE_TRIES):
            ok, why = _probe(ctx, cfg, item)
            if ok or attempt + 1 == PROBE_TRIES:
                break
            SLEEP(PROBE_DELAY_S)
        if ok:
            _finish(ctx, item, "ok", f"деплой + {len(cfg['probes'])} пробы",
                    f"deploy:ok:{item['pr']}:{sha}:{item.get('run_id')}")
            return
        _finish(ctx, item, "red", f"проба не прошла: {why}",
                f"deploy:red:{item['pr']}:{sha}:{item.get('run_id')}:probe")
