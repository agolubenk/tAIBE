# -*- coding: utf-8 -*-
"""Общие подстановки тестов Нерва (test_nerve_*.py): конфиг продукта, поддельные Ctx и gh."""
import json
import os
import sys
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import tools_guard  # noqa: F401 — без eval/tools (выгрузка только eval/nerve) модуль пропускается
sys.path.append(os.path.join(HERE, os.pardir, "tools"))

import quorum  # noqa: E402
from journal import Journal  # noqa: E402

MSK = timezone(timedelta(hours=3))
# Окружение живой сессии роли (геном ставит продукт и линию): подпроцесс nerve.py без них, иначе журнал уходит в
# папку продукта, а тест читает NERVE_STATE_DIR (SE-129). Помощник общий — eval/tools/clean_env.py (SE-132).
from clean_env import clean_env  # noqa: E402


with open(os.path.join(HERE, "config.json"), encoding="utf-8") as _f:
    CFG = json.load(_f)
# Дельта /changes (OPS-50) ходит в консоль через sources.run — у неё свои тесты с фальшивой консолью
# (test_queue_delta.py). Здесь опрос очереди — прежним списком: тесты подменяют _oq_get и не идут в сеть.
CFG["queue"]["delta"] = False
# Повторная уборка worktree (OPS-81) зовёт wt_gc.py через sources.run раз в час — свои тесты в test_wt_sweep.py.
CFG["github"]["wt_sweep_minutes"] = 0


def wj(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)


LR, TEAM = CFG["github"]["lens_roles"], CFG["team"]["roles"]


def pv(body):
    return quorum.parse_verdict(body, LR, TEAM)


class FakeCtx:
    def __init__(self, d):
        self.cfg = CFG
        self.tz = MSK
        self.now = datetime(2026, 10, 28, 10, 53, tzinfo=MSK).astimezone(timezone.utc)
        self.projects_root = d
        self.journal = Journal(os.path.join(d, "j.jsonl"))
        self.deliver = False
        self.state = {}

    def emit(self, key, kind, cls, to, text, src="", **extra):
        return self.journal.emit(key, kind, cls, to, text, src, **extra)

    peers = None
    emit_account = emit

    def for_item(self, _id, _product=None):
        return self


class FakeGh:
    """Подмена sources.run для gh: пишет argv, отвечает по репозиторию и номеру; broken — номера с отказом."""
    REPO = CFG["github"]["repo"]

    FILES = ["apps/backend/src/x.ts"]

    def __init__(self, open_prs, merged=(), broken=(), comments=None, closed=(), ci=None, mute=(), files=None,
                 bodies=None, heads=None, mergeable=None, default_branch=None, behind=None):
        self.open_prs, self.merged, self.broken = open_prs, set(merged), set(broken)
        self.mergeable = mergeable or {}        # номер → mergeable в gh pr view; по умолчанию MERGEABLE (S60-1)
        self.default_branch = default_branch    # origin/HEAD копии; None — git symbolic-ref падает
        self.behind = behind or {}              # голова → behind_by сравнения с базой; по умолчанию 1 (squash базы), -1 — сбой
        self.files, self.bodies = files or {}, bodies or {}   # номер → пути файлов, тело PR
        self.heads = heads or {}    # номер → голова в gh pr view, если она новее списка (push между запросами)
        self.mute = set(mute)       # номера, у которых падает чтение комментариев
        self.ci = ci or {}          # номер → статус CI (или кортеж статусов) в gh pr view; по умолчанию SUCCESS
        self.closed = set(closed)   # закрыты без мёржа; остальные номера вне merged — OPEN
        self.comments = comments or {}
        self.calls = []

    def __call__(self, cmd, stdin=None, timeout=30):
        self.calls.append(list(cmd))
        if cmd[:3] == ["gh", "pr", "list"]:
            if cmd[cmd.index("--repo") + 1] != self.REPO:
                return 1, "", "GraphQL: Could not resolve to a Repository"
            limit = int(cmd[cmd.index("--limit") + 1])
            fields = cmd[cmd.index("--json") + 1].split(",")
            out = []
            for p in self.open_prs[:limit]:
                d = {"number": p["number"], "title": p["title"], "updatedAt": p["updated_at"],
                     "createdAt": p["created_at"], "headRefOid": p["head"]["sha"]}
                # ветка, база и форк — только если проход их спросил (уборка worktree, OPS-52)
                for k, v in (("headRefName", p.get("branch")), ("baseRefName", p.get("base")),
                             ("isCrossRepository", p.get("fork"))):
                    if k in fields and v is not None:
                        d[k] = v
                out.append(d)
            return 0, json.dumps(out), ""
        if cmd[:2] == ["gh", "api"] and cmd[-1].startswith(f"repos/{self.REPO}/compare/"):
            head = cmd[-1].rsplit("...", 1)[1]
            if self.behind.get(head, 1) < 0:
                return 1, "", "HTTP 502"     # behind -1 — сравнение не прочиталось
            return 0, f"{self.behind.get(head, 1)}\n", ""
        if cmd[:2] == ["gh", "api"] and cmd[-1].startswith(f"repos/{self.REPO}/issues/"):
            url, _, query = cmd[-1].partition("?")
            n = int(url.split("/")[4])
            if n in self.mute:
                return 1, "", "HTTP 502"
            items = [{"id": i, "body": b} for i, b in enumerate(self.comments.get(n, []))]
            args = dict(kv.split("=", 1) for kv in query.split("&") if "=" in kv)
            if "per_page" in args:
                per, page = int(args["per_page"]), int(args.get("page", 1))
                items = items[(page - 1) * per:page * per]
            return 0, json.dumps(items), ""
        if cmd[:1] == ["git"] and "symbolic-ref" in cmd:
            if self.default_branch is None:
                return 128, "", "fatal: ref refs/remotes/origin/HEAD is not a symbolic ref"
            return 0, f"origin/{self.default_branch}\n", ""
        if cmd[:3] == ["gh", "pr", "view"]:
            n = int(cmd[3])
            if "--repo" not in cmd or cmd[cmd.index("--repo") + 1] != self.REPO:
                return 1, "", f"GraphQL: Could not resolve to a PullRequest with the number of {n}."
            if n in self.broken:
                return 1, "", "HTTP 502"
            state = "MERGED" if n in self.merged else "CLOSED" if n in self.closed else "OPEN"
            ci = self.ci.get(n, "SUCCESS")          # "" — у головы ещё нет ни одной проверки (SE-126)
            d = {"files": [{"path": f} for f in self.files.get(n, self.FILES)],
                 "statusCheckRollup": [{"conclusion": c} for c in ((ci,) if isinstance(ci, str) else ci)] if ci else [],
                 "state": state, "mergedAt": "2026-11-04T15:55:00Z" if state == "MERGED" else None,
                 "closedAt": None if state == "OPEN" else "2026-11-04T15:55:00Z"}
            if "body" in cmd[cmd.index("--json") + 1].split(","):
                d["body"] = self.bodies.get(n, "")
            if "mergeable" in cmd[cmd.index("--json") + 1].split(","):
                m = self.mergeable.get(n, "MERGEABLE")
                d.update(mergeable=m, mergeStateStatus={"MERGEABLE": "CLEAN", "CONFLICTING": "DIRTY"}.get(m, "UNKNOWN"),
                         changedFiles=len(d["files"]))
            if "headRefOid" in cmd[cmd.index("--json") + 1].split(","):
                d["headRefOid"] = self.heads.get(n) or next((p["head"]["sha"] for p in self.open_prs
                                                             if p["number"] == n), None)
            if "mergeCommit" in cmd[cmd.index("--json") + 1].split(","):
                d["mergeCommit"] = {"oid": self.heads.get(n) or "c" * 40}
            return 0, json.dumps(d), ""
        raise AssertionError(f"неожиданный вызов: {cmd}")


def _pr(n, sha, upd="2026-11-04T10:00:00Z", created=""):
    return {"number": n, "title": f"PR {n}", "updated_at": upd, "head": {"sha": sha}, "created_at": created}
