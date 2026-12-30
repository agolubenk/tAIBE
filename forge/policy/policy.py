#!/usr/bin/env python3
"""forge policy — правила апрувов, проверок и допуска к мёржу (P2, FORGE-5).

Ядро политики мёржа поверх GitLab CE (в CE нет обязательных апрувов и Checks API):
агент не вливает сам — MR агента требует апрува человека; апрувы привязаны к head SHA
и гаснут при новом пуше; проверки (check runs) — свой `checks`-журнал; решение
`merge_status` собрано из MR-состояния, апрувов и проверок. Состояние — в общей sqlite
контрольного пункта (`FORGE_STATE_DIR/forge.db`), события — в журнал аудита.

Запуск сервера — `server.py`; очередь слияния — `merge_queue.py`.
"""
from __future__ import annotations

import contextlib
import importlib
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone

PROJECT_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
SHA_RE = re.compile(r"^[0-9a-f]{7,64}$")
CHECK_STATUSES = ("queued", "in_progress", "completed")
CHECK_CONCLUSIONS = ("success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required")
PASS_CONCLUSIONS = {"success", "neutral"}
FAILING_CONCLUSIONS = {"failure", "cancelled", "timed_out", "action_required"}
ACTIVE_QUEUE_STATES = ("queued", "testing")
MAX_TEXT = 1000
MAX_URL = 500

BASE_RULE = {
    "required_approvals": 1,
    "require_human": True,
    "require_checks": True,
    "required_checks": [],
    "allowed_approvers": [],
    "allow_agent_merge": False,
}
RULE_KEYS = set(BASE_RULE)

SCHEMA = """
CREATE TABLE IF NOT EXISTS mr_state (
    project TEXT NOT NULL,
    mr_iid INTEGER NOT NULL,
    author TEXT NOT NULL,
    agent_author INTEGER NOT NULL DEFAULT 0,
    target_branch TEXT NOT NULL DEFAULT '',
    head_sha TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'opened',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project, mr_iid)
);
CREATE TABLE IF NOT EXISTS approvals (
    project TEXT NOT NULL,
    mr_iid INTEGER NOT NULL,
    reviewer TEXT NOT NULL,
    sha TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project, mr_iid, reviewer, sha)
);
CREATE TABLE IF NOT EXISTS checks (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    ref TEXT NOT NULL,
    mr_iid INTEGER,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    conclusion TEXT,
    summary TEXT NOT NULL DEFAULT '',
    details_url TEXT NOT NULL DEFAULT '',
    started_at INTEGER,
    completed_at INTEGER,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS checks_project_ref ON checks(project, ref);
CREATE TABLE IF NOT EXISTS merge_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    mr_iid INTEGER NOT NULL,
    sha TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    target_branch TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL,
    enqueued_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS merge_queue_active
    ON merge_queue(project, mr_iid) WHERE state IN ('queued', 'testing');
"""


class PolicyError(Exception):
    def __init__(self, code: int, error: str):
        super().__init__(error)
        self.code = code
        self.error = error


@dataclass(frozen=True)
class Rule:
    required_approvals: int
    require_human: bool
    require_checks: bool
    required_checks: tuple[str, ...]
    allowed_approvers: tuple[str, ...]
    allow_agent_merge: bool


@dataclass(frozen=True)
class PolicyConfig:
    defaults: Rule
    agents: frozenset[str]
    projects: dict[str, Rule]

    def rule_for(self, project: str) -> Rule:
        return self.projects.get(project, self.defaults)

    def is_agent(self, username: str | None) -> bool:
        return bool(username) and username in self.agents


def iso(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat(timespec="seconds")


def _as_dict(value) -> dict:
    return value if isinstance(value, dict) else {}


def _no_duplicate_keys(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(f"duplicate key in policy file: {key!r}")
        out[key] = value
    return out


def _str_list(value, where: str, limit: int = 100) -> tuple[str, ...]:
    if not isinstance(value, list) or not all(isinstance(v, str) and v.strip() and len(v) <= limit for v in value):
        raise ValueError(f"{where} must be a list of non-empty strings")
    if len(set(value)) != len(value):
        raise ValueError(f"{where} has duplicates")
    return tuple(value)


def _rule(raw: dict, base: dict, where: str) -> Rule:
    if not isinstance(raw, dict):
        raise ValueError(f"{where} must be an object")
    unknown = set(raw) - RULE_KEYS
    if unknown:
        raise ValueError(f"{where}: unknown fields {sorted(unknown)}")
    merged = {**base, **raw}
    approvals = merged["required_approvals"]
    if isinstance(approvals, bool) or not isinstance(approvals, int) or approvals < 0 or approvals > 100:
        raise ValueError(f"{where}: required_approvals must be an int in 0..100")
    for key in ("require_human", "require_checks", "allow_agent_merge"):
        if not isinstance(merged[key], bool):
            raise ValueError(f"{where}: {key} must be a boolean")
    return Rule(
        required_approvals=approvals,
        require_human=merged["require_human"],
        require_checks=merged["require_checks"],
        required_checks=_str_list(merged["required_checks"], f"{where}.required_checks"),
        allowed_approvers=_str_list(merged["allowed_approvers"], f"{where}.allowed_approvers"),
        allow_agent_merge=merged["allow_agent_merge"],
    )


def load_config(data) -> PolicyConfig:
    if not isinstance(data, dict):
        raise ValueError("policy file must be an object")
    unknown = set(data) - {"defaults", "agents", "projects"}
    if unknown:
        raise ValueError(f"policy file: unknown fields {sorted(unknown)}")
    defaults_raw = data.get("defaults", {})
    defaults_rule = _rule(defaults_raw, BASE_RULE, "defaults")
    effective = {**BASE_RULE, **(defaults_raw if isinstance(defaults_raw, dict) else {})}
    agents = _str_list(data.get("agents", []), "agents")
    projects_raw = data.get("projects", {})
    if not isinstance(projects_raw, dict):
        raise ValueError("projects must be an object project -> rule")
    projects: dict[str, Rule] = {}
    for project, raw in projects_raw.items():
        if not isinstance(project, str) or not PROJECT_RE.match(project):
            raise ValueError(f"bad project name: {project!r}")
        projects[project] = _rule(raw, effective, f"projects[{project}]")
    return PolicyConfig(defaults_rule, frozenset(agents), projects)


def load_rules(path: str) -> PolicyConfig:
    with open(path, encoding="utf-8") as f:
        data = json.load(f, object_pairs_hook=_no_duplicate_keys)
    return load_config(data)


def _load_audit_module():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    audit_dir = os.path.join(root, "audit")
    if audit_dir not in sys.path:
        sys.path.insert(0, audit_dir)
    return importlib.import_module("audit")


def _validate_project(project) -> str:
    if not isinstance(project, str) or not PROJECT_RE.match(project):
        raise PolicyError(400, "project must be 'group/project'")
    return project


def _validate_iid(value, field: str = "mr_iid") -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise PolicyError(400, f"{field} must be a positive integer")
    return value


def _validate_text(value, field: str, limit: int = MAX_TEXT, required: bool = False) -> str:
    if value is None and not required:
        return ""
    if not isinstance(value, str) or (required and not value.strip()):
        raise PolicyError(400, f"{field} must be a {'non-empty ' if required else ''}string")
    if len(value) > limit:
        raise PolicyError(400, f"{field} is too long")
    return value


def _validate_url(value) -> str:
    text = _validate_text(value, "details_url", MAX_URL)
    if text and not (text.startswith("http://") or text.startswith("https://")):
        raise PolicyError(400, "details_url must be http(s)")
    return text


class PolicyService:
    """Ядро политики: MR, апрувы, проверки, решение о мёрже. Без HTTP."""

    def __init__(self, state_dir: str, config: PolicyConfig, clock=time.time):
        self.state_dir = state_dir
        self.config = config
        self.clock = clock
        os.makedirs(state_dir, mode=0o700, exist_ok=True)
        self.db_path = os.path.join(state_dir, "forge.db")
        self._lock = threading.RLock()
        with contextlib.closing(self._open()) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
        for path in (self.db_path, self.db_path + "-wal", self.db_path + "-shm"):
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
        audit_mod = _load_audit_module()
        self.audit_log = audit_mod.AuditLog(state_dir, clock=clock)

    def _open(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=5, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    @contextlib.contextmanager
    def _read(self):
        conn = self._open()
        try:
            yield conn
        finally:
            conn.close()

    @contextlib.contextmanager
    def _write(self):
        conn = self._open()
        try:
            conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
            raise
        finally:
            conn.close()

    @contextlib.contextmanager
    def locked(self):
        with self._lock:
            yield

    def record_audit(self, action: str, **fields) -> None:
        self.audit_log.record(action, source="policy", **fields)

    @staticmethod
    def _mr(row: sqlite3.Row) -> dict:
        return {
            "project": row["project"],
            "mr_iid": row["mr_iid"],
            "author": row["author"],
            "agent_author": bool(row["agent_author"]),
            "target_branch": row["target_branch"],
            "head_sha": row["head_sha"],
            "state": row["state"],
            "updated_at": iso(row["updated_at"]),
        }

    @staticmethod
    def _check(row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "project": row["project"],
            "ref": row["ref"],
            "mr_iid": row["mr_iid"],
            "name": row["name"],
            "status": row["status"],
            "conclusion": row["conclusion"],
            "summary": row["summary"],
            "details_url": row["details_url"],
            "started_at": iso(row["started_at"]) if row["started_at"] else None,
            "completed_at": iso(row["completed_at"]) if row["completed_at"] else None,
            "updated_at": iso(row["updated_at"]),
        }

    def ingest_event(self, event: dict) -> dict | None:
        """Событие шины/вебхука GitLab: обновляет MR-состояние (merge_request)."""
        if not isinstance(event, dict):
            raise PolicyError(400, "event must be an object")
        kind = event.get("kind") or event.get("object_kind") or ""
        if kind not in ("merge_request", "merge_request_event"):
            return None
        payload = event.get("payload") if isinstance(event.get("payload"), dict) else event
        attrs = payload.get("object_attributes") if isinstance(payload.get("object_attributes"), dict) else {}
        ev_project = event.get("project")
        project = ev_project if isinstance(ev_project, str) else _as_dict(ev_project).get("path_with_namespace")
        project = project or _as_dict(payload.get("project")).get("path_with_namespace") \
            or _as_dict(attrs.get("target_project")).get("path_with_namespace")
        project = _validate_project(project)
        iid = _validate_iid(event.get("iid") if event.get("iid") is not None else attrs.get("iid"))
        user = payload.get("user") if isinstance(payload.get("user"), dict) else {}
        author = attrs.get("author_username") or event.get("author") or user.get("username") \
            or _as_dict(attrs.get("author")).get("username")
        author = _validate_text(author, "author", 100, required=True)
        raw_state = str(attrs.get("state") or "").lower()
        action = str(attrs.get("action") or event.get("action") or "").lower()
        if raw_state == "merged" or action in ("merge", "merged"):
            state = "merged"
        elif raw_state == "closed" or action in ("close", "closed"):
            state = "closed"
        else:
            state = "opened"
        head_sha = ((attrs.get("last_commit") or {}).get("id") if isinstance(attrs.get("last_commit"), dict) else None) \
            or attrs.get("sha") or event.get("sha") or event.get("commit") or ""
        head_sha = _validate_text(head_sha, "head_sha", 64)
        if head_sha and not SHA_RE.match(head_sha):
            raise PolicyError(400, "head_sha must be hex 7..64")
        target_branch = _validate_text(attrs.get("target_branch") or event.get("target_branch"), "target_branch", 200)
        agent = self.config.is_agent(author)
        now = int(self.clock())
        with self._write() as conn:
            old = conn.execute("SELECT * FROM mr_state WHERE project = ? AND mr_iid = ?",
                               (project, iid)).fetchone()
            if old is not None:
                head_sha = head_sha or old["head_sha"]
                target_branch = target_branch or old["target_branch"]
            conn.execute(
                "INSERT INTO mr_state (project, mr_iid, author, agent_author, target_branch, head_sha, state,"
                " updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project, mr_iid) DO UPDATE SET"
                " author=excluded.author, agent_author=excluded.agent_author, target_branch=excluded.target_branch,"
                " head_sha=excluded.head_sha, state=excluded.state, updated_at=excluded.updated_at",
                (project, iid, author, int(agent), target_branch, head_sha, state, now),
            )
            row = conn.execute("SELECT * FROM mr_state WHERE project = ? AND mr_iid = ?",
                               (project, iid)).fetchone()
        mr = self._mr(row)
        self.record_audit("mr.updated", actor=author, project=project, task=f"{project}#{iid}",
                          outcome=f"{state}:{head_sha[:12] or 'n/a'}")
        return mr

    def get_mr(self, project: str, mr_iid: int) -> dict | None:
        project = _validate_project(project)
        iid = _validate_iid(mr_iid)
        with self._read() as conn:
            row = conn.execute("SELECT * FROM mr_state WHERE project = ? AND mr_iid = ?",
                               (project, iid)).fetchone()
        return self._mr(row) if row else None

    def record_approval(self, project: str, mr_iid: int, reviewer: str, sha: str | None = None) -> dict:
        project = _validate_project(project)
        iid = _validate_iid(mr_iid)
        reviewer = _validate_text(reviewer, "reviewer", 100, required=True)
        rule = self.config.rule_for(project)
        if self.config.is_agent(reviewer):
            raise PolicyError(403, "agent cannot approve: human approval required")
        mr = self.get_mr(project, iid)
        if mr is None:
            raise PolicyError(404, "merge request not tracked")
        if mr["author"] == reviewer:
            raise PolicyError(403, "author cannot approve own merge request")
        if rule.allowed_approvers and reviewer not in rule.allowed_approvers:
            raise PolicyError(403, "reviewer is not in allowed_approvers")
        sha = sha if sha is not None else mr["head_sha"]
        if not isinstance(sha, str) or not SHA_RE.match(sha):
            raise PolicyError(400, "approval needs a valid head sha")
        now = int(self.clock())
        with self._write() as conn:
            cur = conn.execute(
                "INSERT OR IGNORE INTO approvals (project, mr_iid, reviewer, sha, created_at) VALUES (?, ?, ?, ?, ?)",
                (project, iid, reviewer, sha, now),
            )
            recorded = cur.rowcount == 1
        if recorded:
            self.record_audit("approval.recorded", actor=reviewer, project=project, task=f"{project}#{iid}",
                              commit=sha, outcome="recorded")
        return {"project": project, "mr_iid": iid, "reviewer": reviewer, "sha": sha, "recorded": recorded}

    def revoke_approval(self, project: str, mr_iid: int, reviewer: str) -> dict:
        project = _validate_project(project)
        iid = _validate_iid(mr_iid)
        reviewer = _validate_text(reviewer, "reviewer", 100, required=True)
        with self._write() as conn:
            removed = conn.execute("DELETE FROM approvals WHERE project = ? AND mr_iid = ? AND reviewer = ?",
                                   (project, iid, reviewer)).rowcount
        if removed:
            self.record_audit("approval.revoked", actor=reviewer, project=project, task=f"{project}#{iid}",
                              outcome=f"removed:{removed}")
        return {"project": project, "mr_iid": iid, "reviewer": reviewer, "removed": removed}

    def create_check(self, project: str, ref: str, name: str, status: str = "queued", conclusion=None,
                     summary: str = "", details_url: str = "", mr_iid: int | None = None) -> dict:
        project = _validate_project(project)
        if not isinstance(ref, str) or not SHA_RE.match(ref):
            raise PolicyError(400, "ref must be a commit sha (hex 7..64)")
        name = _validate_text(name, "name", 128, required=True)
        summary = _validate_text(summary, "summary")
        details_url = _validate_url(details_url)
        if mr_iid is not None:
            mr_iid = _validate_iid(mr_iid)
        if status not in CHECK_STATUSES:
            raise PolicyError(400, f"status must be one of {list(CHECK_STATUSES)}")
        if conclusion is not None and conclusion not in CHECK_CONCLUSIONS:
            raise PolicyError(400, f"conclusion must be one of {list(CHECK_CONCLUSIONS)}")
        if status == "completed" and conclusion is None:
            raise PolicyError(400, "conclusion is required when completed")
        if status != "completed" and conclusion is not None:
            raise PolicyError(400, "conclusion is allowed only when completed")
        now = int(self.clock())
        check_id = secrets.token_hex(8)
        started = now if status in ("in_progress", "completed") else None
        completed = now if status == "completed" else None
        with self._write() as conn:
            conn.execute(
                "INSERT INTO checks (id, project, ref, mr_iid, name, status, conclusion, summary, details_url,"
                " started_at, completed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (check_id, project, ref, mr_iid, name, status, conclusion, summary, details_url, started,
                 completed, now),
            )
        self.record_audit("check.created", project=project, task=f"{project}@{ref[:12]}", commit=ref,
                          outcome=status)
        return self.get_check(check_id)

    def get_check(self, check_id: str) -> dict:
        with self._read() as conn:
            row = conn.execute("SELECT * FROM checks WHERE id = ?", (check_id,)).fetchone()
        if row is None:
            raise PolicyError(404, "check not found")
        return self._check(row)

    def update_check(self, check_id: str, status=None, conclusion=None, summary=None, details_url=None) -> dict:
        if not isinstance(check_id, str) or not check_id:
            raise PolicyError(404, "check not found")
        old = self.get_check(check_id)
        new_status = old["status"] if status is None else status
        if new_status not in CHECK_STATUSES:
            raise PolicyError(400, f"status must be one of {list(CHECK_STATUSES)}")
        new_conclusion = old["conclusion"] if conclusion is None else conclusion
        if new_conclusion is not None and new_conclusion not in CHECK_CONCLUSIONS:
            raise PolicyError(400, f"conclusion must be one of {list(CHECK_CONCLUSIONS)}")
        if new_status == "completed" and new_conclusion is None:
            raise PolicyError(400, "conclusion is required when completed")
        if new_status != "completed":
            new_conclusion = None
        new_summary = old["summary"] if summary is None else _validate_text(summary, "summary")
        new_url = old["details_url"] if details_url is None else _validate_url(details_url)
        now = int(self.clock())

        def epoch(value):
            return int(datetime.fromisoformat(value).timestamp()) if value else None

        if new_status != "completed":
            completed = None
        else:
            completed = old["completed_at"] or iso(now)
        started = old["started_at"] or (iso(now) if new_status in ("in_progress", "completed") else None)
        with self._write() as conn:
            conn.execute(
                "UPDATE checks SET status=?, conclusion=?, summary=?, details_url=?, started_at=?,"
                " completed_at=?, updated_at=? WHERE id=?",
                (new_status, new_conclusion, new_summary, new_url, epoch(started), epoch(completed), now, check_id),
            )
        if status is not None or conclusion is not None:
            self.record_audit("check.completed" if new_status == "completed" else "check.updated",
                              project=old["project"], task=f"{old['project']}@{old['ref'][:12]}",
                              commit=old["ref"], outcome=new_conclusion or new_status)
        return self.get_check(check_id)

    def list_checks(self, project: str | None = None, ref: str | None = None, mr_iid: int | None = None) -> list[dict]:
        clauses, params = [], []
        if project is not None:
            clauses.append("project = ?")
            params.append(_validate_project(project))
        if ref is not None:
            if not isinstance(ref, str) or not SHA_RE.match(ref):
                raise PolicyError(400, "ref must be a commit sha (hex 7..64)")
            clauses.append("ref = ?")
            params.append(ref)
        if mr_iid is not None:
            clauses.append("mr_iid = ?")
            params.append(_validate_iid(mr_iid))
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self._read() as conn:
            rows = conn.execute(f"SELECT * FROM checks{where} ORDER BY updated_at, rowid", params).fetchall()
        return [self._check(r) for r in rows]

    def _latest_checks(self, checks: list[dict]) -> dict[str, dict]:
        latest: dict[str, dict] = {}
        for run in checks:
            latest[run["name"]] = run
        return latest

    def _check_health(self, project: str, ref: str, rule: Rule) -> tuple[list[str], list[dict]]:
        low: list[str] = []
        runs = self.list_checks(project=project, ref=ref)
        latest = self._latest_checks(runs)
        ordered = sorted(latest.values(), key=lambda r: r["name"])
        if not rule.require_checks:
            return low, ordered
        if rule.required_checks:
            for name in rule.required_checks:
                run = latest.get(name)
                if run is None:
                    low.append(f"required check missing: {name}")
                elif run["status"] != "completed":
                    low.append(f"required check pending: {name} ({run['status']})")
                elif run["conclusion"] not in PASS_CONCLUSIONS:
                    low.append(f"required check failed: {name} ({run['conclusion']})")
        elif not ordered:
            low.append("no checks reported")
        else:
            for run in ordered:
                if run["status"] != "completed":
                    low.append(f"check pending: {run['name']} ({run['status']})")
                elif run["conclusion"] not in PASS_CONCLUSIONS and run["conclusion"] != "skipped":
                    low.append(f"check failed: {run['name']} ({run['conclusion']})")
        return low, ordered

    def merge_status(self, project: str, mr_iid: int) -> dict:
        project = _validate_project(project)
        iid = _validate_iid(mr_iid)
        mr = self.get_mr(project, iid)
        if mr is None:
            return {"project": project, "mr_iid": iid, "tracked": False, "eligible": False,
                    "reasons": ["merge request is not tracked"], "approvals": {"count": 0, "required": 0,
                    "reviewers": []}, "checks": {"required": [], "passed": False, "runs": []}, "queue": None}
        rule = self.config.rule_for(project)
        reasons: list[str] = []
        head_sha = mr["head_sha"]
        agent_author = mr["agent_author"] or self.config.is_agent(mr["author"])
        if mr["state"] != "opened":
            reasons.append(f"merge request is {mr['state']}")
        with self._read() as conn:
            rows = conn.execute(
                "SELECT reviewer FROM approvals WHERE project = ? AND mr_iid = ? AND sha = ? ORDER BY created_at",
                (project, iid, head_sha),
            ).fetchall() if head_sha else []
        reviewers = [r["reviewer"] for r in rows]
        human_reviewers = [r for r in reviewers if not self.config.is_agent(r)]
        countable = human_reviewers if rule.require_human else reviewers
        if rule.allowed_approvers:
            countable = [r for r in countable if r in rule.allowed_approvers]
        required = rule.required_approvals
        if agent_author and not rule.allow_agent_merge:
            required = max(required, 1)
        if len(countable) < required:
            reasons.append(f"{len(countable)}/{required} approvals required")
        if head_sha:
            check_reasons, runs = self._check_health(project, head_sha, rule)
        else:
            check_reasons, runs = (["no head sha"] if rule.require_checks else []), []
        reasons.extend(check_reasons)
        queue_entry = None
        with self._read() as conn:
            qrow = conn.execute(
                "SELECT * FROM merge_queue WHERE project = ? AND mr_iid = ? AND state IN ('queued', 'testing')"
                " ORDER BY id LIMIT 1", (project, iid),
            ).fetchone()
            if qrow is not None:
                position = conn.execute(
                    "SELECT COUNT(*) FROM merge_queue WHERE project = ? AND id <= ?"
                    " AND state IN ('queued', 'testing')", (project, qrow["id"]),
                ).fetchone()[0]
                queue_entry = {"id": qrow["id"], "state": qrow["state"], "position": position}
        return {
            "project": project,
            "mr_iid": iid,
            "tracked": True,
            "state": mr["state"],
            "author": mr["author"],
            "agent_author": agent_author,
            "head_sha": head_sha,
            "target_branch": mr["target_branch"],
            "eligible": not reasons,
            "reasons": reasons,
            "approvals": {
                "count": len(countable),
                "required": required,
                "reviewers": countable,
                "require_human": rule.require_human,
                "allowed_approvers": list(rule.allowed_approvers),
            },
            "checks": {
                "required": list(rule.required_checks),
                "passed": not check_reasons,
                "runs": runs,
            },
            "queue": queue_entry,
        }
