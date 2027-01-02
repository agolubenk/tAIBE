"""Merge train of the conveyor: merges green PRs into the base branch and records every merge.

Moved from the overnight /tmp script (28–29.12). Green = every check run completed with success/skipped/neutral,
no conflicts, not a draft, no do-not-merge label, and the role lenses approved exactly this head
(`lenses.quorum_gap`, SE-249). Each merged PR is recorded in the owner queue; every `health_every` merges a health
snapshot (CI on the base branch, boards, queue) is recorded, and every `check_every` merges a local `make check`
runs so base breakage is caught before CI catches up. Merging is an explicit command, never a tick side effect.
"""
from __future__ import annotations

import json
import subprocess
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import lenses
from capy import secret, tls_context

ROOT = str(Path(__file__).resolve().parents[2])
DEFAULT_REPO = "agolubenk/taibe"
DEFAULT_QUEUE_BASE = "https://ops.admin.hrhelper.space/api/oq/v1"


def now_date_suffix():
    return datetime.now(timezone.utc).strftime("%d%m")


def run_gh(args, timeout=120):
    """Run one gh command → (returncode, stdout, on failure with stderr); missing gh is a normal failure."""
    try:
        out = subprocess.run(["gh"] + list(args), capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as err:
        return 127, str(err)
    if out.returncode == 0:
        return 0, out.stdout or ""   # подсказка gh в stderr испортила бы JSON
    return out.returncode, (out.stdout or "") + (out.stderr or "")


def open_prs(repo, runner=run_gh):
    rc, out = runner([
        "pr", "list", "--repo", repo, "--state", "open", "--limit", "200",
        "--json", "number,title,headRefName,baseRefName,url,body,isDraft,headRefOid,mergeable,mergeStateStatus,labels",
    ])
    if rc != 0:
        raise RuntimeError("gh pr list: " + out[:300])
    try:
        return json.loads(out or "[]") or []
    except ValueError as err:
        raise RuntimeError("gh pr list: не разобрать JSON (%s)" % err)


def checks_state(checks):
    """(ok, bad): all check runs are completed with a green conclusion."""
    if not checks:
        return False, [("no checks", "missing", None)]
    bad = [
        (c.get("name"), c.get("status"), c.get("conclusion"))
        for c in checks
        if c.get("status") != "completed" or c.get("conclusion") not in ("success", "skipped", "neutral")
    ]
    return not bad, bad


def pr_checks(repo, sha, runner=run_gh):
    rc, out = runner(["api", "repos/%s/commits/%s/check-runs?per_page=100" % (repo, sha)])
    if rc != 0:
        return False, [("checks api error", rc, out[:160])]
    try:
        data = json.loads(out or "{}")
    except ValueError:
        return False, [("checks parse error", "unknown", None)]
    runs = data.get("check_runs") or []
    if int(data.get("total_count") or 0) > len(runs):
        return False, [("прочитаны не все проверки", "%d из %d" % (len(runs), data["total_count"]), None)]
    return checks_state(runs)


def merge_pr(repo, number, sha, method="merge", runner=run_gh):
    rc, out = runner(["pr", "merge", str(number), "--repo", repo, "--" + method,
                      "--match-head-commit", sha])
    return rc == 0, " ".join((out or "").split())[:300]


def _label_names(pr):
    """Label names of a PR, or None when the label list is absent/unreadable."""
    labels = pr.get("labels")
    if not isinstance(labels, list):
        return None
    names = []
    for label in labels:
        name = label.get("name") if isinstance(label, dict) else label
        if not isinstance(name, str):
            return None
        names.append(name.strip().lower())
    return names


def _pr_candidate(pr):
    if pr.get("isDraft") or pr.get("draft"):
        return "draft"
    labels = _label_names(pr)
    if labels is None:
        return "метки PR не прочитаны"
    if "do-not-merge" in labels:
        return "метка do-not-merge"
    if pr.get("mergeable") == "CONFLICTING" or pr.get("mergeStateStatus") == "DIRTY":
        return "конфликт с базой"
    if not ((pr.get("head") or {}).get("sha") or pr.get("headRefOid")):
        return "нет head.sha"
    return None


def head_block(repo, number, sha, base, rules, runner=run_gh):
    """Read the PR again right before the merge: why this head must not merge, or None.

    The list is read once per pass and a pass lasts for hours when a local check runs, so the head, the draft flag
    and the labels are taken from this answer too, not only the verdicts.
    """
    rc, out = runner(["pr", "view", str(number), "--repo", repo, "--json",
                      "headRefOid,baseRefName,isDraft,labels,body,comments"])
    if rc != 0:
        return "PR не прочитан: " + " ".join((out or "").split())[:160]
    try:
        view = json.loads(out or "{}")
    except ValueError:
        return "PR не прочитан: не разобрать JSON"
    if not isinstance(view, dict) or view.get("headRefOid") != sha:
        return "голова PR сменилась после чтения списка"
    if view.get("baseRefName") != base:
        return "база PR — %s, не %s" % (view.get("baseRefName") or "не прочитана", base)
    return _pr_candidate(view) or lenses.quorum_gap(view, sha, rules)


def merge_train(cfg, runner=run_gh, record=None, health=None, local_check=None,
                dry=False, limit=0, log=print, root=ROOT):
    """One merge-train pass: merge green PRs sorted by number, call health/local hooks periodically."""
    mt = cfg.get("merge_train") or {}
    repo = cfg.get("repo", DEFAULT_REPO)
    base = cfg.get("base_branch") or "board-agents"
    method = mt.get("merge_method") or "merge"
    health_every = int(mt.get("health_every") or 5)
    check_every = int(mt.get("check_every") or 20)
    result = {"merged": [], "eligible": [], "skipped": [], "health": [], "local_checks": []}
    rules = lenses.merge_rules(cfg, root)
    if rules is None:
        result["errors"] = ["правила кворума не прочитаны (instances/<продукт>.json) — мёржей нет"]
        return result
    count = 0
    for pr in sorted(open_prs(repo, runner=runner), key=lambda p: int(p.get("number") or 0)):
        number = int(pr.get("number") or 0)
        if not number:
            continue
        pr_base = pr.get("baseRefName")
        if pr_base and pr_base != base:
            result["skipped"].append({"pr": number, "why": "база PR — %s, не %s" % (pr_base, base)})
            continue
        why = _pr_candidate(pr)
        if why:
            result["skipped"].append({"pr": number, "why": why})
            continue
        sha = (pr.get("head") or {}).get("sha") or pr["headRefOid"]
        ok, bad = pr_checks(repo, sha, runner=runner)
        if not ok:
            result["skipped"].append({"pr": number, "why": "проверки не зелёные", "bad": bad[:5]})
            continue
        why = head_block(repo, number, sha, base, rules, runner=runner)
        if why:
            result["skipped"].append({"pr": number, "why": why})
            continue
        result["eligible"].append(number)
        if dry:
            continue
        if limit and count >= limit:
            break
        merged, message = merge_pr(repo, number, sha, method=method, runner=runner)
        if not merged:
            result["skipped"].append({"pr": number, "why": "gh pr merge: " + message})
            log("MERGE-FAIL %d %s" % (number, message))
            continue
        count += 1
        result["merged"].append(number)
        log("MERGED %d %s" % (number, str(pr.get("title") or "")[:90]))
        if record:
            try:
                record(pr)
            except Exception as err:  # noqa: BLE001 — queue outage must not stop the train
                result.setdefault("errors", []).append("record %d: %s" % (number, err))
        if health and health_every and count % health_every == 0:
            try:
                snap = health(count)
                result["health"].append({"after": count, "snapshot": snap})
            except Exception as err:  # noqa: BLE001
                result.setdefault("errors", []).append("health: %s" % err)
        if local_check and check_every and count % check_every == 0:
            try:
                check = local_check()
                result["local_checks"].append({"after": count, "result": check})
                if isinstance(check, dict) and check.get("ok") is False:
                    log("LOCAL-CHECK-FAIL after %d merges; train stops" % count)
                    break
            except Exception as err:  # noqa: BLE001
                result.setdefault("errors", []).append("local check: %s" % err)
    return result


def local_check(root, timeout=1800):
    """Run the repo's local make check (the whole point: catch base breakage before CI catches up)."""
    try:
        out = subprocess.run(["make", "check"], cwd=str(root), capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as err:
        return {"ok": False, "tail": str(err)[:300]}
    tail = "\n".join((out.stdout or "").splitlines()[-12:])
    return {"ok": out.returncode == 0, "tail": (tail + "\n" + (out.stderr or "")[-300:]).strip()[-800:]}


def _http_json(url, token, method="GET", body=None, timeout=25):
    headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout, context=tls_context()) as resp:
        raw = resp.read().decode("utf-8", "replace")
        return json.loads(raw) if raw else {}


def _queue_put(cfg, item_id, data, token):
    base = ((cfg.get("merge_train") or {}).get("queue_base") or DEFAULT_QUEUE_BASE).rstrip("/")
    return _http_json("%s/db/items/%s" % (base, urllib.parse.quote(item_id)), token, method="PUT",
                      body={"data": data})


def record_merge(cfg, pr, token, suffix=None):
    """Record one merged PR as a queue item (kind check)."""
    suffix = suffix or now_date_suffix()
    number = int(pr["number"])
    title = str(pr.get("title") or "").strip()
    id_ = "taibe-c-merge-%d-%s" % (number, suffix)
    url = pr.get("url") or "https://github.com/%s/pull/%d" % (cfg.get("repo", DEFAULT_REPO), number)
    data = {
        "kind": "check",
        "title": ("Влит PR #%d — %s" % (number, title))[:200],
        "body": "PR #%d влит мёрж-поездом конвейера в %s: проверки PR зелёные, мёрж-коммит в базе.\n\nPR: %s"
                % (number, cfg.get("base_branch") or "board-agents", url),
        "source": "конвейер tAIBE — мёрж-поезд",
        "priority": "normal",
        "added": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
    }
    return _queue_put(cfg, id_, data, token)


def health_check(cfg, runner=run_gh, token=None):
    """Base-branch CI, boards and queue reachability snapshot."""
    repo = cfg.get("repo", DEFAULT_REPO)
    base = cfg.get("base_branch") or "board-agents"
    snap = {}
    rc, out = runner(["run", "list", "--repo", repo, "--branch", base, "--limit", "12",
                      "--json", "name,conclusion,status,headSha,createdAt"])
    try:
        runs = json.loads(out) if rc == 0 else []
    except ValueError:
        runs = []
    snap["ci"] = [(r.get("name"), r.get("status"), r.get("conclusion")) for r in runs[:12]]
    mt = cfg.get("merge_train") or {}
    boards_key = secret((cfg.get("boards") or {}).get("key_name", "T_BOARDS_API_KEY"))
    b_url = mt.get("boards_check_url")
    if boards_key and b_url:
        try:
            _http_json(b_url, boards_key)
            snap["boards"] = "HTTP ok"
        except Exception as err:  # noqa: BLE001
            snap["boards"] = "ERR %s" % str(err)[:120]
    q_url = mt.get("queue_check_url")
    if token and q_url:
        try:
            _http_json(q_url, token)
            snap["queue"] = "HTTP ok"
        except Exception as err:  # noqa: BLE001
            snap["queue"] = "ERR %s" % str(err)[:120]
    return snap


def record_health(cfg, merged_count, token, runner=run_gh, suffix=None):
    """Record a health snapshot after `merged_count` merges."""
    suffix = suffix or now_date_suffix()
    snap = health_check(cfg, runner=runner, token=token)
    id_ = "taibe-c-health-%d-%s" % (int(merged_count), suffix)
    body = "Проверка после %d мёржей мёрж-поездом.\n\nCI на %s: %s\nДоска: %s\nОчередь: %s" % (
        int(merged_count), cfg.get("base_branch") or "board-agents",
        json.dumps(snap.get("ci"), ensure_ascii=False),
        snap.get("boards", "—"), snap.get("queue", "—"))
    data = {
        "kind": "check",
        "title": "Проверка после %d мёржей (мёрж-поезд)" % int(merged_count),
        "body": body,
        "source": "конвейер tAIBE — мёрж-поезд",
        "priority": "normal",
        "added": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
    }
    _queue_put(cfg, id_, data, token)
    return snap
