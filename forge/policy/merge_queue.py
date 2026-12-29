#!/usr/bin/env python3
"""forge merge queue — своя очередь слияния поверх GitLab CE (P2, FORGE-5).

В GitLab CE нет merge trains: очередь ведёт наш слой. MR встаёт в очередь только после
допуска политики (`policy.merge_status`: апрувы человека, проверки, состояние); очередь
сериализует мёржи проекта (FIFO), перед каждым мёржем заново проверяет допуск и
совпадение head SHA, затем зовёт адаптер (GitLab API `PUT .../merge`). Успех/отказ
пишутся в журнал аудита общей sqlite.

CLI:
  python3 merge_queue.py --state DIR --config policy.json queue list --project group/project
  python3 merge_queue.py --state DIR --config policy.json queue enqueue --project P --mr 12
  FORGE_GITLAB_TOKEN=... python3 merge_queue.py --state DIR --config policy.json \\
      queue process --project P --gitlab-url https://gitlab.example
"""
from __future__ import annotations

import argparse
import contextlib
import json
import os
import sqlite3
import sys
import urllib.error
import urllib.parse
import urllib.request

import policy


class MergeError(Exception):
    pass


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class GitLabAdapter:
    """Адаптер мёржа через GitLab REST API (токен — только из окружения/аргумента)."""

    def __init__(self, base_url: str, token: str, timeout: float = 15):
        if not isinstance(base_url, str) or not (base_url.startswith("http://") or base_url.startswith("https://")):
            raise ValueError("gitlab url must be http(s)")
        if not isinstance(token, str) or not token:
            raise ValueError("gitlab token is required")
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.opener = urllib.request.build_opener(_NoRedirect())

    def merge(self, project: str, mr_iid: int, head_sha: str, target_branch: str) -> dict:
        pid = urllib.parse.quote(project, safe="")
        url = f"{self.base_url}/api/v4/projects/{pid}/merge_requests/{mr_iid}/merge"
        body = json.dumps({"sha": head_sha, "should_remove_source_branch": False}).encode("utf-8")
        req = urllib.request.Request(url, data=body, method="PUT", headers={
            "Content-Type": "application/json", "PRIVATE-TOKEN": self.token})
        try:
            with self.opener.open(req, timeout=self.timeout) as resp:
                raw = resp.read(1_000_000)
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read(256).decode("utf-8", "replace").strip()
            except Exception:  # noqa: BLE001 — ответ об ошибке не обязателен
                pass
            raise MergeError(f"gitlab merge failed: {e.code} {detail}".strip())
        except (urllib.error.URLError, OSError) as e:
            raise MergeError(f"gitlab unreachable: {e!r}")
        try:
            data = json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            raise MergeError("gitlab merge returned bad json")
        if isinstance(data, dict) and data.get("state") not in (None, "merged"):
            raise MergeError(f"gitlab merge did not complete (state={data.get('state')})")
        return data if isinstance(data, dict) else {}


class MergeQueue:
    """Очередь слияния: один активный слот на проект, FIFO, повторная проверка допуска."""

    def __init__(self, svc: policy.PolicyService):
        self.svc = svc
        self.state_dir = svc.state_dir
        self.clock = svc.clock
        self._lock = svc._lock

    def _open(self) -> sqlite3.Connection:
        return self.svc._open()

    @staticmethod
    def _entry(row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "project": row["project"],
            "mr_iid": row["mr_iid"],
            "sha": row["sha"],
            "author": row["author"],
            "target_branch": row["target_branch"],
            "actor": row["actor"],
            "state": row["state"],
            "enqueued_at": policy.iso(row["enqueued_at"]),
            "started_at": policy.iso(row["started_at"]) if row["started_at"] else None,
            "finished_at": policy.iso(row["finished_at"]) if row["finished_at"] else None,
            "attempts": row["attempts"],
            "last_error": row["last_error"],
        }

    def entries(self, project: str | None = None, active_only: bool = False) -> list[dict]:
        clauses, params = [], []
        if project is not None:
            clauses.append("project = ?")
            params.append(policy._validate_project(project))
        if active_only:
            clauses.append("state IN ('queued', 'testing')")
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with contextlib.closing(self._open()) as conn:
            rows = conn.execute(f"SELECT * FROM merge_queue{where} ORDER BY id", params).fetchall()
        out: list[dict] = []
        positions: dict[str, int] = {}
        for row in rows:
            item = self._entry(row)
            if row["state"] in policy.ACTIVE_QUEUE_STATES:
                positions[row["project"]] = positions.get(row["project"], 0) + 1
                item["position"] = positions[row["project"]]
            else:
                item["position"] = None
            out.append(item)
        return out

    def get(self, queue_id: int) -> dict:
        with contextlib.closing(self._open()) as conn:
            row = conn.execute("SELECT * FROM merge_queue WHERE id = ?", (queue_id,)).fetchone()
            position = None
            if row is not None and row["state"] in policy.ACTIVE_QUEUE_STATES:
                position = conn.execute(
                    "SELECT COUNT(*) FROM merge_queue WHERE project = ? AND id <= ?"
                    " AND state IN ('queued', 'testing')", (row["project"], row["id"]),
                ).fetchone()[0]
        if row is None:
            raise policy.PolicyError(404, "queue entry not found")
        item = self._entry(row)
        item["position"] = position
        return item

    def enqueue(self, project: str, mr_iid: int, actor: str = "") -> dict:
        project = policy._validate_project(project)
        mr_iid = policy._validate_iid(mr_iid)
        actor = policy._validate_text(actor or "operator", "actor", 100)
        with self._lock:
            status = self.svc.merge_status(project, mr_iid)
            if not status.get("tracked"):
                raise policy.PolicyError(404, "merge request not tracked")
            with contextlib.closing(self._open()) as conn:
                existing = conn.execute(
                    "SELECT * FROM merge_queue WHERE project = ? AND mr_iid = ?"
                    " AND state IN ('queued', 'testing')", (project, mr_iid),
                ).fetchone()
            if existing is not None:
                return self.get(existing["id"])
            if not status["eligible"]:
                raise policy.PolicyError(409, "not eligible: " + "; ".join(status["reasons"]))
            now = int(self.clock())
            with self.svc._write() as conn:
                cur = conn.execute(
                    "INSERT INTO merge_queue (project, mr_iid, sha, author, target_branch, actor, state,"
                    " enqueued_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)",
                    (project, mr_iid, status["head_sha"], status.get("author", ""),
                     status.get("target_branch", ""), actor, now),
                )
                queue_id = cur.lastrowid
            self.svc.record_audit("merge.enqueued", actor=actor, project=project,
                                  task=f"{project}#{mr_iid}", commit=status["head_sha"], outcome="queued")
            return self.get(queue_id)

    def cancel(self, project: str, queue_id: int, actor: str = "") -> dict:
        project = policy._validate_project(project)
        entry = self.get(queue_id)
        if entry["project"] != project:
            raise policy.PolicyError(404, "queue entry not found")
        if entry["state"] != "queued":
            raise policy.PolicyError(409, f"queue entry is {entry['state']}, only queued can be cancelled")
        now = int(self.clock())
        with self.svc._write() as conn:
            changed = conn.execute(
                "UPDATE merge_queue SET state = 'cancelled', finished_at = ? WHERE id = ? AND state = 'queued'",
                (now, queue_id),
            ).rowcount
        if changed != 1:
            raise policy.PolicyError(409, "queue entry changed concurrently")
        self.svc.record_audit("merge.cancelled", actor=actor or "operator", project=project,
                              task=f"{project}#{entry['mr_iid']}", commit=entry["sha"], outcome="cancelled")
        return self.get(queue_id)

    def _finish(self, queue_id: int, project: str, mr_iid: int, sha: str, state: str,
                error: str = "") -> None:
        now = int(self.clock())
        with self.svc._write() as conn:
            conn.execute(
                "UPDATE merge_queue SET state = ?, finished_at = ?, last_error = ? WHERE id = ?",
                (state, now, error[:300], queue_id),
            )
            if state == "merged":
                conn.execute("UPDATE mr_state SET state = 'merged', updated_at = ? WHERE project = ? AND mr_iid = ?",
                             (now, project, mr_iid))

    def process_next(self, project: str, adapter, actor: str = "queue") -> dict | None:
        """Взять первый MR очереди проекта и слить его через адаптер (или пометить failed)."""
        project = policy._validate_project(project)
        actor = policy._validate_text(actor or "queue", "actor", 100)
        with self._lock:
            with contextlib.closing(self._open()) as conn:
                row = conn.execute(
                    "SELECT * FROM merge_queue WHERE project = ? AND state = 'queued' ORDER BY id LIMIT 1",
                    (project,),
                ).fetchone()
            if row is None:
                return None
            entry = self._entry(row)
            now = int(self.clock())
            with self.svc._write() as conn:
                claimed = conn.execute(
                    "UPDATE merge_queue SET state = 'testing', started_at = ?, attempts = attempts + 1"
                    " WHERE id = ? AND state = 'queued'", (now, entry["id"]),
                ).rowcount
            if claimed != 1:
                return None
            status = self.svc.merge_status(project, entry["mr_iid"])
            error = ""
            if not status.get("tracked"):
                error = "merge request is not tracked"
            elif not status.get("head_sha"):
                error = "merge request has no head sha"
            elif status["head_sha"] != entry["sha"]:
                error = f"head changed since enqueue: {entry['sha'][:12]} -> {status['head_sha'][:12]}"
            elif not status["eligible"]:
                error = "not eligible: " + "; ".join(status["reasons"])
            if not error:
                try:
                    adapter.merge(project, entry["mr_iid"], entry["sha"], entry["target_branch"])
                except MergeError as e:
                    error = str(e)
                except Exception as e:  # noqa: BLE001 — сбой адаптера не должен оставить запись в testing
                    error = f"adapter error: {e!r}"
            if error:
                self._finish(entry["id"], project, entry["mr_iid"], entry["sha"], "failed", error)
                self.svc.record_audit("merge.failed", actor=actor, project=project,
                                      task=f"{project}#{entry['mr_iid']}", commit=entry["sha"],
                                      outcome=error[:50])
            else:
                self._finish(entry["id"], project, entry["mr_iid"], entry["sha"], "merged")
                self.svc.record_audit("merge.merged", actor=actor, project=project,
                                      task=f"{project}#{entry['mr_iid']}", commit=entry["sha"],
                                      outcome="merged")
            return self.get(entry["id"])

    def process_all(self, project: str, adapter, actor: str = "queue", limit: int = 10) -> list[dict]:
        done: list[dict] = []
        for _ in range(limit):
            item = self.process_next(project, adapter, actor=actor)
            if item is None:
                break
            done.append(item)
            if item["state"] != "merged":
                break
        return done


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="forge merge queue")
    ap.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    ap.add_argument("--config", default=os.environ.get("FORGE_POLICY_RULES", "policy.json"))
    sub = ap.add_subparsers(dest="cmd", required=True)
    queue_p = sub.add_parser("queue")
    qsub = queue_p.add_subparsers(dest="action", required=True)
    lst = qsub.add_parser("list")
    lst.add_argument("--project")
    lst.add_argument("--active", action="store_true")
    enq = qsub.add_parser("enqueue")
    enq.add_argument("--project", required=True)
    enq.add_argument("--mr", type=int, required=True)
    enq.add_argument("--actor", default="")
    proc = qsub.add_parser("process")
    proc.add_argument("--project", required=True)
    proc.add_argument("--gitlab-url", default=os.environ.get("FORGE_GITLAB_URL", ""))
    proc.add_argument("--limit", type=int, default=1)
    cancel = qsub.add_parser("cancel")
    cancel.add_argument("--project", required=True)
    cancel.add_argument("--id", type=int, required=True)
    args = ap.parse_args(argv)
    try:
        svc = policy.PolicyService(args.state, policy.load_rules(args.config))
        mq = MergeQueue(svc)
        if args.action == "list":
            print(json.dumps(mq.entries(args.project, active_only=args.active), ensure_ascii=False, indent=2))
        elif args.action == "enqueue":
            print(json.dumps(mq.enqueue(args.project, args.mr, args.actor or "cli"), ensure_ascii=False, indent=2))
        elif args.action == "cancel":
            print(json.dumps(mq.cancel(args.project, args.id, "cli"), ensure_ascii=False, indent=2))
        else:
            token = os.environ.get("FORGE_GITLAB_TOKEN", "")
            adapter = GitLabAdapter(args.gitlab_url, token)
            print(json.dumps(mq.process_all(args.project, adapter, "cli", args.limit), ensure_ascii=False, indent=2))
    except policy.PolicyError as e:
        print(json.dumps({"ok": False, "error": e.error}, ensure_ascii=False), file=sys.stderr)
        return 3 if e.code == 409 else 2
    except (ValueError, OSError, sqlite3.Error) as e:
        print(f"forge merge queue: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
