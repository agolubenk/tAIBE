#!/usr/bin/env python3
"""forge migration — миграция с GitHub на GitLab CE (P3, FORGE-6).

Шаги карточки FORGE-6:
  inventory    — чтение репозиториев GitHub (манифест: id, имя, ветка, archived, issues);
  plan         — записать план импорта в состояние (github_id → target_namespace/имя);
  import       — импорт репозиториев и issues штатным GitHub-импортёром GitLab
                 (`POST /api/v4/import/github`: repo_id, personal_access_token, target_namespace);
  mirror       — GitHub становится зеркалом чтения: репозитории архивируются (`PATCH /repos/{o}/{r}`);
  verify       — сверка статуса импорта и числа issues GitHub ↔ GitLab;
  decommission — ворота отключения GitHub: только после verify и mirror (иначе список блокеров).

Состояние — общая sqlite контрольного пункта (`FORGE_STATE_DIR/forge.db`, таблицы `migration_repos` и
`migration_meta`); действия пишутся в журнал аудита (`forge/audit`, best-effort). Токены — только из
окружения (`GITHUB_TOKEN`, `GITLAB_TOKEN`), не в argv и не в выводе; редиректы не выполняются.

CLI:
  GITHUB_TOKEN=... GITLAB_TOKEN=... python3 migrate.py --state /var/lib/forge \\
    plan --owner acme --target-namespace forge
  ... import [--owner acme --target-namespace forge] [--wait] [--timeout 1800] [--poll-interval 5]
  ... mirror
  ... verify
  ... decommission [--confirm]
  ... status
"""
from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

GITHUB_API = "https://api.github.com"
GITLAB_DEFAULT_URL = "http://localhost:8929"
MAX_RESPONSE = 4 * 1024 * 1024
IMPORT_TERMINAL = {"finished", "failed", "canceled"}
IMPORT_STAGES = {
    "attachments_import": True,
    "collaborators_import": True,
    "single_endpoint_notes_import": True,
}
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
OWNER_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")
NAMESPACE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}(/[A-Za-z0-9_.-]{1,100})*$")
NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS migration_repos (
    github_id INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL,
    name TEXT NOT NULL,
    target_namespace TEXT NOT NULL,
    new_name TEXT NOT NULL,
    gitlab_project_id INTEGER,
    import_status TEXT NOT NULL DEFAULT 'planned',
    import_error TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    github_issues INTEGER,
    gitlab_issues INTEGER,
    verified_at INTEGER,
    imported_at INTEGER,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS migration_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


class ApiError(RuntimeError):
    def __init__(self, status: int, message: str):
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.message = message


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _error_message(raw: bytes) -> str:
    text = raw.decode("utf-8", "replace")[:500].strip()
    try:
        data = json.loads(text)
    except ValueError:
        return text or "empty response"
    if isinstance(data, dict):
        for key in ("message", "error", "error_description"):
            if isinstance(data.get(key), str) and data[key]:
                return data[key][:500]
    return text or "empty response"


class Client:
    """Тонкий JSON-клиент REST (stdlib); редиректы не выполняются, токен — только в заголовке."""

    def __init__(self, base_url: str, headers: dict, timeout: float = 30, opener=None):
        if not isinstance(base_url, str) or not base_url.strip():
            raise ValueError("base_url must be a non-empty string")
        self.base_url = base_url.rstrip("/")
        self.headers = dict(headers)
        self.timeout = timeout
        self._opener = opener or urllib.request.build_opener(_NoRedirect)

    def request(self, method: str, path: str, payload=None, query: dict | None = None):
        if not isinstance(path, str) or not path.startswith("/"):
            raise ValueError("path must start with /")
        url = self.base_url + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        data = None
        headers = dict(self.headers)
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with self._opener.open(req, timeout=self.timeout) as r:
                status = r.status
                raw = r.read(MAX_RESPONSE + 1)
        except urllib.error.HTTPError as e:
            raw = (e.read(MAX_RESPONSE + 1) or b"")
            raise ApiError(e.code, _error_message(raw)) from e
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            raise ApiError(0, f"network error: {type(e).__name__}") from e
        if len(raw) > MAX_RESPONSE:
            raise ApiError(0, "response too large")
        if status < 200 or status >= 300:
            raise ApiError(status, _error_message(raw))
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as e:
            raise ApiError(status, "invalid JSON response") from e


def github_client(token: str, api: str = GITHUB_API, timeout: float = 30) -> Client:
    if not isinstance(token, str) or not token:
        raise ValueError("GITHUB_TOKEN is required")
    return Client(api, {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }, timeout=timeout)


def gitlab_client(token: str, url: str = GITLAB_DEFAULT_URL, timeout: float = 30) -> Client:
    if not isinstance(token, str) or not token:
        raise ValueError("GITLAB_TOKEN is required")
    base = url.rstrip("/")
    if not base.endswith("/api/v4"):
        base += "/api/v4"
    return Client(base, {"PRIVATE-TOKEN": token}, timeout=timeout)


def _normalize_repo(item) -> dict:
    if not isinstance(item, dict):
        raise ApiError(0, "github: repo entry is not an object")
    rid = item.get("id")
    full_name = item.get("full_name")
    if not isinstance(rid, int) or isinstance(rid, bool):
        raise ApiError(0, "github: repo has no integer id")
    if not isinstance(full_name, str) or not REPO_RE.match(full_name):
        raise ApiError(0, "github: repo has invalid full_name")
    branch = item.get("default_branch")
    html_url = item.get("html_url")
    open_issues = item.get("open_issues_count")
    return {
        "id": rid,
        "full_name": full_name,
        "name": full_name.split("/", 1)[1],
        "default_branch": branch if isinstance(branch, str) else "",
        "archived": bool(item.get("archived")),
        "private": bool(item.get("private")),
        "has_issues": bool(item.get("has_issues", True)),
        "open_issues": open_issues if isinstance(open_issues, int) and not isinstance(open_issues, bool) else 0,
        "html_url": html_url if isinstance(html_url, str) else "",
    }


def list_repos(github: Client, owner: str, per_page: int = 100) -> list[dict]:
    """Репозитории организации (`/orgs/{owner}/repos`), иначе пользователя (`/users/{owner}/repos`)."""
    if not isinstance(owner, str) or not OWNER_RE.match(owner):
        raise ValueError("github owner is invalid")
    for prefix in ("orgs", "users"):
        page, out = 1, []
        try:
            while True:
                items = github.request("GET", f"/{prefix}/{owner}/repos",
                                       query={"per_page": per_page, "page": page})
                if not isinstance(items, list):
                    raise ApiError(0, "github: repos response is not a list")
                out.extend(_normalize_repo(i) for i in items)
                if len(items) < per_page:
                    return sorted(out, key=lambda r: r["full_name"])
                page += 1
        except ApiError as e:
            if prefix == "orgs" and e.status == 404:
                continue
            raise
    raise ApiError(404, "github owner not found")


def github_issue_count(github: Client, full_name: str, per_page: int = 100) -> int:
    """Число issues GitHub без pull request (issues API отдаёт и PR)."""
    if not isinstance(full_name, str) or not REPO_RE.match(full_name):
        raise ValueError("github repo full_name is invalid")
    count, page = 0, 1
    while True:
        items = github.request("GET", f"/repos/{full_name}/issues",
                               query={"state": "all", "per_page": per_page, "page": page})
        if not isinstance(items, list):
            raise ApiError(0, "github: issues response is not a list")
        count += sum(1 for i in items if isinstance(i, dict) and "pull_request" not in i)
        if len(items) < per_page:
            return count
        page += 1


def start_github_import(gitlab: Client, github_token: str, repo_id: int, target_namespace: str,
                        new_name: str) -> dict:
    payload = {
        "personal_access_token": github_token,
        "repo_id": repo_id,
        "target_namespace": target_namespace,
        "new_name": new_name,
        "optional_stages": dict(IMPORT_STAGES),
    }
    project = gitlab.request("POST", "/import/github", payload=payload)
    if not isinstance(project, dict):
        raise ApiError(0, "gitlab: import response is not an object")
    return project


def find_gitlab_project(gitlab: Client, full_path: str):
    try:
        project = gitlab.request("GET", f"/projects/{urllib.parse.quote(full_path, safe='')}")
    except ApiError as e:
        if e.status == 404:
            return None
        raise
    return project if isinstance(project, dict) else None


def gitlab_import_status(gitlab: Client, project_id: int) -> tuple[str, str]:
    data = gitlab.request("GET", f"/projects/{project_id}/import")
    if not isinstance(data, dict):
        raise ApiError(0, "gitlab: import status response is not an object")
    status = data.get("import_status")
    if not isinstance(status, str) or not status:
        raise ApiError(0, "gitlab: import status missing")
    error = data.get("import_error")
    return status, error if isinstance(error, str) else ""


def gitlab_issue_count(gitlab: Client, project_id: int, per_page: int = 100) -> int:
    count, page = 0, 1
    while True:
        items = gitlab.request("GET", f"/projects/{project_id}/issues",
                               query={"scope": "all", "state": "all", "per_page": per_page, "page": page})
        if not isinstance(items, list):
            raise ApiError(0, "gitlab: issues response is not a list")
        count += len(items)
        if len(items) < per_page:
            return count
        page += 1


class MigrationState:
    """Состояние миграции в общей sqlite контрольного пункта (`FORGE_STATE_DIR/forge.db`)."""

    def __init__(self, state_dir: str, clock=time.time):
        if not isinstance(state_dir, str) or not state_dir:
            raise ValueError("state_dir must be a non-empty string")
        self.state_dir = state_dir
        self.clock = clock
        os.makedirs(state_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(state_dir, 0o700)
        except OSError:
            pass
        self.db_path = os.path.join(state_dir, "forge.db")
        conn = sqlite3.connect(self.db_path, timeout=5, isolation_level=None)
        try:
            conn.executescript(SCHEMA)
        finally:
            conn.close()
        for path in (self.db_path, self.db_path + "-wal", self.db_path + "-shm"):
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass

    @contextlib.contextmanager
    def _write(self):
        conn = sqlite3.connect(self.db_path, timeout=5, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=5000")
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
    def _read(self):
        conn = sqlite3.connect(self.db_path, timeout=5, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=5000")
        try:
            yield conn
        finally:
            conn.close()

    def plan(self, repos: list[dict], target_namespace: str) -> int:
        if not isinstance(target_namespace, str) or not NAMESPACE_RE.match(target_namespace):
            raise ValueError("target namespace is invalid")
        now = int(self.clock())
        with self._write() as conn:
            for repo in repos:
                new_name = repo["name"]
                if not NAME_RE.match(new_name):
                    raise ValueError(f"repo name is not a valid GitLab path: {new_name!r}")
                conn.execute(
                    "INSERT INTO migration_repos (github_id, full_name, name, target_namespace, new_name,"
                    " updated_at) VALUES (?, ?, ?, ?, ?, ?)"
                    " ON CONFLICT(github_id) DO UPDATE SET full_name=excluded.full_name,"
                    " name=excluded.name, target_namespace=excluded.target_namespace,"
                    " new_name=excluded.new_name, updated_at=excluded.updated_at",
                    (repo["id"], repo["full_name"], repo["name"], target_namespace, new_name, now))
        return len(repos)

    def rows(self) -> list[dict]:
        with self._read() as conn:
            return [dict(r) for r in conn.execute(
                "SELECT * FROM migration_repos ORDER BY full_name")]

    def row(self, github_id: int) -> dict | None:
        with self._read() as conn:
            found = conn.execute("SELECT * FROM migration_repos WHERE github_id = ?",
                                 (github_id,)).fetchone()
        return dict(found) if found else None

    def pending_rows(self) -> list[dict]:
        return [r for r in self.rows()
                if r["gitlab_project_id"] and r["import_status"] not in IMPORT_TERMINAL]

    def record_import(self, github_id: int, project_id: int, status: str, at: int, error: str = "") -> None:
        now = int(self.clock())
        with self._write() as conn:
            conn.execute(
                "UPDATE migration_repos SET gitlab_project_id = ?, import_status = ?, import_error = ?,"
                " imported_at = COALESCE(imported_at, ?), updated_at = ? WHERE github_id = ?",
                (project_id, status, error[:1000], at, now, github_id))

    def set_status(self, github_id: int, status: str, error: str = "") -> None:
        now = int(self.clock())
        with self._write() as conn:
            conn.execute(
                "UPDATE migration_repos SET import_status = ?, import_error = ?, updated_at = ?"
                " WHERE github_id = ?", (status, error[:1000], now, github_id))

    def set_archived(self, github_id: int, archived: bool) -> None:
        now = int(self.clock())
        with self._write() as conn:
            conn.execute("UPDATE migration_repos SET archived = ?, updated_at = ? WHERE github_id = ?",
                         (1 if archived else 0, now, github_id))

    def set_verified(self, github_id: int, github_issues, gitlab_issues, verified_at) -> None:
        now = int(self.clock())
        with self._write() as conn:
            conn.execute(
                "UPDATE migration_repos SET github_issues = ?, gitlab_issues = ?, verified_at = ?,"
                " updated_at = ? WHERE github_id = ?",
                (github_issues, gitlab_issues, verified_at, now, github_id))

    def meta_get(self, key: str):
        with self._read() as conn:
            found = conn.execute("SELECT value FROM migration_meta WHERE key = ?", (key,)).fetchone()
        return found["value"] if found else None

    def meta_set(self, key: str, value: str) -> None:
        with self._write() as conn:
            conn.execute("INSERT INTO migration_meta (key, value) VALUES (?, ?)"
                         " ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))


def _audit(state_dir: str, action: str, **fields) -> None:
    try:
        try:
            import audit as audit_mod  # noqa: PLC0415
        except ImportError:
            path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "audit")
            if path not in sys.path:
                sys.path.insert(0, path)
            import audit as audit_mod  # noqa: PLC0415
        audit_mod.AuditLog(state_dir).record(action, **fields)
    except Exception as e:  # журнал аудита best-effort, сбой не отменяет миграцию
        print(f"audit: {type(e).__name__}", file=sys.stderr)


def plan_repos(state: MigrationState, github: Client, owner: str, target_namespace: str) -> dict:
    repos = list_repos(github, owner)
    state.plan(repos, target_namespace)
    return {"github_owner": owner, "target_namespace": target_namespace, "repos": repos}


def import_repos(state: MigrationState, gitlab: Client, github_token: str, *, wait: bool = False,
                 timeout: float = 1800, poll_interval: float = 5, sleep=time.sleep) -> dict:
    rows = state.rows()
    if not rows:
        raise ValueError("nothing planned — run `plan --owner <owner> --target-namespace <ns>` first")
    started = []
    for row in rows:
        if row["gitlab_project_id"]:
            continue
        try:
            project = start_github_import(gitlab, github_token, row["github_id"],
                                          row["target_namespace"], row["new_name"])
        except ApiError as e:
            if e.status not in (400, 409, 422):
                raise
            existing = find_gitlab_project(gitlab, f"{row['target_namespace']}/{row['new_name']}")
            if not existing or not isinstance(existing.get("id"), int) or isinstance(existing.get("id"), bool):
                raise
            project = existing
        project_id = project.get("id")
        if not isinstance(project_id, int) or isinstance(project_id, bool):
            raise ApiError(0, "gitlab: import response has no project id")
        raw_status = project.get("import_status")
        status = raw_status if isinstance(raw_status, str) and raw_status else "scheduled"
        state.record_import(row["github_id"], project_id, status, int(state.clock()))
        started.append({"repo": row["full_name"], "project_id": project_id, "status": status})
        _audit(state.state_dir, "migration.import", source="migration",
               project=f"{row['target_namespace']}/{row['new_name']}"[:255],
               task=row["full_name"], outcome="started")

    def refresh() -> None:
        for row in state.pending_rows():
            status, error = gitlab_import_status(gitlab, row["gitlab_project_id"])
            if status != row["import_status"] or error != row["import_error"]:
                state.set_status(row["github_id"], status, error)
                if status in IMPORT_TERMINAL:
                    _audit(state.state_dir, "migration.import", source="migration",
                           project=f"{row['target_namespace']}/{row['new_name']}"[:255],
                           task=row["full_name"], outcome=status)

    refresh()
    if wait:
        deadline = state.clock() + timeout
        while state.pending_rows():
            if state.clock() >= deadline:
                raise TimeoutError("GitLab import did not finish in time")
            sleep(poll_interval)
            refresh()
    return {"started": started, "repos": state.rows()}


def mirror_readonly(state: MigrationState, github: Client) -> dict:
    results, ok = [], True
    for row in state.rows():
        if row["import_status"] != "finished":
            results.append({"repo": row["full_name"], "ok": False,
                            "error": f"not imported (status {row['import_status']})"})
            ok = False
            continue
        try:
            repo = github.request("PATCH", f"/repos/{row['full_name']}", payload={"archived": True})
            archived = isinstance(repo, dict) and repo.get("archived") is True
            if not archived:
                check = github.request("GET", f"/repos/{row['full_name']}")
                archived = isinstance(check, dict) and check.get("archived") is True
        except ApiError as e:
            results.append({"repo": row["full_name"], "ok": False, "error": str(e)})
            ok = False
            continue
        if not archived:
            results.append({"repo": row["full_name"], "ok": False, "error": "GitHub did not archive the repo"})
            ok = False
            continue
        state.set_archived(row["github_id"], True)
        _audit(state.state_dir, "migration.mirror", source="migration",
               project=f"{row['target_namespace']}/{row['new_name']}"[:255],
               task=row["full_name"], outcome="archived")
        results.append({"repo": row["full_name"], "ok": True})
    return {"ok": ok, "repos": results}


def verify_migration(state: MigrationState, github: Client, gitlab: Client) -> dict:
    results, ok = [], True
    for row in state.rows():
        item = {"repo": row["full_name"]}
        if not row["gitlab_project_id"]:
            item.update(ok=False, error="not imported")
            ok = False
            results.append(item)
            continue
        try:
            status, error = gitlab_import_status(gitlab, row["gitlab_project_id"])
        except ApiError as e:
            item.update(ok=False, error=str(e))
            ok = False
            results.append(item)
            continue
        state.set_status(row["github_id"], status, error)
        item["import_status"] = status
        if status != "finished":
            item.update(ok=False, error=error or f"import status {status}")
            ok = False
            results.append(item)
            continue
        try:
            gh_count = github_issue_count(github, row["full_name"])
            gl_count = gitlab_issue_count(gitlab, row["gitlab_project_id"])
        except ApiError as e:
            item.update(ok=False, error=str(e))
            ok = False
            results.append(item)
            continue
        equal = gh_count == gl_count
        state.set_verified(row["github_id"], gh_count, gl_count,
                           int(state.clock()) if equal else None)
        item.update(ok=equal, github_issues=gh_count, gitlab_issues=gl_count)
        if not equal:
            item["error"] = "issue count mismatch"
            ok = False
        results.append(item)
    _audit(state.state_dir, "migration.verify", source="migration", outcome="ok" if ok else "mismatch")
    return {"ok": ok, "repos": results}


def readiness_blockers(state: MigrationState) -> list[str]:
    rows = state.rows()
    if not rows:
        return ["nothing planned"]
    blockers = []
    for row in rows:
        name = row["full_name"]
        if not row["gitlab_project_id"]:
            blockers.append(f"{name}: not imported")
            continue
        if row["import_status"] != "finished":
            blockers.append(f"{name}: import status {row['import_status']}")
        if not row["archived"]:
            blockers.append(f"{name}: not archived as read-only mirror")
        if not row["verified_at"]:
            blockers.append(f"{name}: not verified")
    return blockers


def decommission(state: MigrationState, *, confirm: bool = False) -> dict:
    blockers = readiness_blockers(state)
    if blockers:
        return {"ready": False, "blockers": blockers, "decommissioned": False}
    checklist = [
        "Обновить remote в рабочих копиях: git remote set-url origin <FORGE_EXTERNAL_URL>/<namespace>/<repo>.git",
        "Отозвать GitHub-токены (GITHUB_TOKEN) и секреты вебхуков, которые смотрели на GitHub.",
        "Отключить CI/интеграции, которые ещё обращаются к GitHub; перевести их на GitLab.",
        "GitHub-репозитории остаются archived (зеркало чтения) до отдельного решения об удалении.",
    ]
    decommissioned_at = None
    if confirm:
        decommissioned_at = int(state.clock())
        state.meta_set("decommissioned_at", str(decommissioned_at))
        _audit(state.state_dir, "migration.decommission", source="migration", outcome="confirmed")
    return {"ready": True, "blockers": [], "checklist": checklist,
            "decommissioned": confirm, "decommissioned_at": decommissioned_at}


def status_report(state: MigrationState) -> dict:
    meta = state.meta_get("decommissioned_at")
    return {"repos": state.rows(), "blockers": readiness_blockers(state),
            "decommissioned_at": int(meta) if meta else None}


def _tokens_needed(cmd: str) -> bool:
    return cmd in {"inventory", "plan", "import", "mirror", "verify"}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="forge migration: GitHub → GitLab CE (FORGE-6)")
    parser.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    parser.add_argument("--github-api", default=os.environ.get("FORGE_GITHUB_API", GITHUB_API))
    parser.add_argument("--gitlab-url", default=os.environ.get("FORGE_GITLAB_URL", GITLAB_DEFAULT_URL))
    parser.add_argument("--timeout", type=float, default=30, help="HTTP timeout, seconds")
    sub = parser.add_subparsers(dest="cmd", required=True)

    inv = sub.add_parser("inventory", help="read GitHub repositories into a manifest")
    inv.add_argument("--owner", required=True)
    inv.add_argument("--per-page", type=int, default=100)

    plan = sub.add_parser("plan", help="record import plan in state")
    plan.add_argument("--owner", required=True)
    plan.add_argument("--target-namespace", required=True)
    plan.add_argument("--per-page", type=int, default=100)

    imp = sub.add_parser("import", help="start GitLab GitHub import for planned repos")
    imp.add_argument("--owner", help="plan this GitHub owner first")
    imp.add_argument("--target-namespace", help="with --owner")
    imp.add_argument("--per-page", type=int, default=100)
    imp.add_argument("--wait", action="store_true")
    imp.add_argument("--import-timeout", type=float, default=1800)
    imp.add_argument("--poll-interval", type=float, default=5)

    sub.add_parser("mirror", help="archive GitHub repositories (read-only mirror)")
    sub.add_parser("verify", help="check import status and GitHub ↔ GitLab issue counts")

    dec = sub.add_parser("decommission", help="gate GitHub shutdown on verify + mirror")
    dec.add_argument("--confirm", action="store_true")

    sub.add_parser("status", help="show migration state")
    return parser


def main(argv=None, env=None) -> int:
    env = os.environ if env is None else env
    args = build_parser().parse_args(argv)
    try:
        state = MigrationState(args.state)
        github = gitlab = None
        if _tokens_needed(args.cmd):
            github = github_client(env.get("GITHUB_TOKEN", ""), args.github_api, timeout=args.timeout)
        if args.cmd in {"import", "verify"}:
            gitlab = gitlab_client(env.get("GITLAB_TOKEN", ""), args.gitlab_url, timeout=args.timeout)

        if args.cmd == "inventory":
            result = {"github_owner": args.owner,
                      "repos": list_repos(github, args.owner, per_page=args.per_page)}
            code = 0
        elif args.cmd == "plan":
            result = plan_repos(state, github, args.owner, args.target_namespace)
            code = 0
        elif args.cmd == "import":
            if args.owner:
                if not args.target_namespace:
                    raise ValueError("--target-namespace is required with --owner")
                repos = list_repos(github, args.owner, per_page=args.per_page)
                state.plan(repos, args.target_namespace)
            result = import_repos(state, gitlab, env.get("GITHUB_TOKEN", ""), wait=args.wait,
                                  timeout=args.import_timeout, poll_interval=args.poll_interval)
            code = 0
        elif args.cmd == "mirror":
            result = mirror_readonly(state, github)
            code = 0 if result["ok"] else 2
        elif args.cmd == "verify":
            result = verify_migration(state, github, gitlab)
            code = 0 if result["ok"] else 2
        elif args.cmd == "decommission":
            result = decommission(state, confirm=args.confirm)
            code = 0 if result["ready"] else 2
        else:
            result = status_report(state)
            code = 0
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        return code
    except (ApiError, ValueError, TimeoutError, sqlite3.Error) as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False, indent=2))
        return 1


if __name__ == "__main__":
    sys.exit(main())
