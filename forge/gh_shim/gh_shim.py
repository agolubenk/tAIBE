#!/usr/bin/env python3
"""forge gh-shim — read-only совместимость `gh` (вариант A из docs/specs/taibe-forge-gh-shim.md).

Чтение: `gh pr view/list/checks/diff`, `gh issue list/view`, `gh run list/view`, `gh repo view`,
`gh api` (GET нужных маршрутов), `gh auth status`. Запись: `pr comment/edit/create/close/merge`
(`merge` — с проверкой head SHA и, если задан `FORGE_POLICY_URL`, допуска политики апрувов P2),
`issue comment`. `gh api` пишущие методы и `run rerun` — не поддерживаются (код 2).

Конфигурация — только из окружения:
  FORGE_GITLAB_URL   адрес GitLab (или GITLAB_URL); по умолчанию http://localhost:8929
  FORGE_TOKEN / GH_TOKEN / GITLAB_TOKEN   PAT (первый заданный)
  GH_REPO / FORGE_PROJECT   репозиторий `owner/repo` по умолчанию (иначе — из git remote origin)
  FORGE_TARGET_NAMESPACE    если проект в GitLab лежит в другом namespace: `owner/repo` → `ns/repo`
  FORGE_REPO_MAP            точечная карта `owner/repo=group/project,...`
  FORGE_POLICY_URL          адрес HTTP API политики (forge/policy/server.py): `pr merge` спрашивает
                            `/merge-status?project=&mr=` и не вливает без допуска

В ответах повторяются поля GitHub, которые читают потребители (Нерв, очередь, хуки, консилиум):
`headRefOid`, `headRefName`, `baseRefName`, `labels`, `statusCheckRollup`, `mergeable`, `mergeStateStatus`,
`files`, `state`/`mergedAt`/`closedAt`, `--jq` для простых путей.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

MAX_RESPONSE = 8 * 1024 * 1024
DEFAULT_URL = "http://localhost:8929"

PR_FIELDS = {
    "number", "title", "body", "state", "isDraft", "mergedAt", "closedAt", "createdAt", "updatedAt",
    "headRefName", "headRefOid", "baseRefName", "url", "author", "labels", "files", "comments",
    "statusCheckRollup", "mergeable", "mergeStateStatus", "changedFiles", "reviewDecision",
    "isCrossRepository", "headRepository", "headRepositoryOwner", "mergeCommit",
}
ISSUE_FIELDS = {
    "number", "title", "body", "state", "url", "author", "labels", "createdAt", "updatedAt", "comments",
    "closedAt",
}
RUN_FIELDS = {
    "databaseId", "displayTitle", "status", "conclusion", "workflowName", "headBranch", "headSha",
    "url", "createdAt", "updatedAt", "event",
}
REPO_FIELDS = {"nameWithOwner", "name", "owner", "url", "description", "defaultBranchRef"}
CHECK_JOB_STATE = {
    "success": ("COMPLETED", "SUCCESS"),
    "failed": ("COMPLETED", "FAILURE"),
    "canceled": ("COMPLETED", "CANCELLED"),
    "skipped": ("COMPLETED", "SKIPPED"),
    "manual": ("COMPLETED", "SKIPPED"),
    "created": ("IN_PROGRESS", None),
    "waiting_for_resource": ("IN_PROGRESS", None),
    "preparing": ("IN_PROGRESS", None),
    "pending": ("IN_PROGRESS", None),
    "running": ("IN_PROGRESS", None),
}
RUN_STATUS = {
    "created": ("queued", None),
    "waiting_for_resource": ("queued", None),
    "preparing": ("queued", None),
    "pending": ("queued", None),
    "manual": ("queued", None),
    "running": ("in_progress", None),
    "success": ("completed", "success"),
    "failed": ("completed", "failure"),
    "canceled": ("completed", "cancelled"),
    "skipped": ("completed", "skipped"),
}
def _check_bucket(conclusion: str | None) -> str:
    if conclusion in ("SUCCESS", "NEUTRAL"):
        return "pass"
    if conclusion == "SKIPPED":
        return "skipping"
    if conclusion in ("FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STALE"):
        return "fail"
    return "pending"


MR_STATE = {"opened": "OPEN", "closed": "CLOSED", "locked": "OPEN", "merged": "MERGED"}
ISSUE_STATE = {"opened": "OPEN", "closed": "CLOSED"}


class ShimError(Exception):
    def __init__(self, message: str, code: int = 1):
        super().__init__(message)
        self.code = code


class ApiError(ShimError):
    def __init__(self, status: int, message: str):
        super().__init__(f"gitlab: HTTP {status} {message}".strip())
        self.status = status


def _iso(ts) -> str | None:
    if not isinstance(ts, str) or not ts:
        return None
    raw = ts.strip()
    try:
        if raw.endswith("Z"):
            dt = datetime.fromisoformat(raw[:-1] + "+00:00")
        else:
            dt = datetime.fromisoformat(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return raw[:19] + "Z" if len(raw) >= 19 else raw


def _labels(names) -> list[dict]:
    return [{"name": n} for n in names or [] if isinstance(n, str)]


def _mr_sha(mr: dict) -> str:
    sha = mr.get("sha")
    if isinstance(sha, str) and sha:
        return sha
    refs = mr.get("diff_refs")
    if isinstance(refs, dict):
        head = refs.get("head_sha")
        if isinstance(head, str):
            return head
    return ""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class GitLab:
    def __init__(self, base_url: str, token: str, timeout: float = 30):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self._opener = urllib.request.build_opener(_NoRedirect)

    def call(self, path: str, params=None) -> object:
        url = f"{self.base_url}/api/v4{path}"
        if params:
            clean = {k: v for k, v in params.items() if v not in (None, "")}
            if clean:
                url += "?" + urllib.parse.urlencode(clean, doseq=True)
        req = urllib.request.Request(url, method="GET")
        if self.token:
            req.add_header("PRIVATE-TOKEN", self.token)
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                raw = resp.read(MAX_RESPONSE + 1)
        except urllib.error.HTTPError as e:
            body = e.read(512)
            message = ""
            try:
                parsed = json.loads(body.decode("utf-8"))
                if isinstance(parsed, dict):
                    message = str(parsed.get("message") or parsed.get("error") or "")
            except (UnicodeDecodeError, ValueError):
                pass
            raise ApiError(e.code, message[:200])
        except (urllib.error.URLError, OSError):
            raise ShimError(f"gitlab unreachable: {self.base_url}")
        if len(raw) > MAX_RESPONSE:
            raise ShimError("gitlab response too large")
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ShimError("bad gitlab response")

    def write(self, method: str, path: str, payload=None, params=None) -> object:
        method = method.upper()
        if method not in ("POST", "PUT", "PATCH", "DELETE"):
            raise ShimError(f"unsupported write method: {method}", code=2)
        url = f"{self.base_url}/api/v4{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params, doseq=True)
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        if self.token:
            req.add_header("PRIVATE-TOKEN", self.token)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                raw = resp.read(MAX_RESPONSE + 1)
        except urllib.error.HTTPError as e:
            body = e.read(512)
            message = ""
            try:
                parsed = json.loads(body.decode("utf-8"))
                if isinstance(parsed, dict):
                    message = str(parsed.get("message") or parsed.get("error") or "")
            except (UnicodeDecodeError, ValueError):
                pass
            raise ApiError(e.code, message[:200])
        except (urllib.error.URLError, OSError):
            raise ShimError(f"gitlab unreachable: {self.base_url}")
        if len(raw) > MAX_RESPONSE:
            raise ShimError("gitlab response too large")
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ShimError("bad gitlab response")

    def paginate(self, path: str, params=None, limit: int = 30) -> list:
        out: list = []
        page = 1
        page_size = max(1, min(100, limit if limit < 100 else 100))
        while len(out) < limit:
            batch = self.call(path, {**(params or {}), "per_page": page_size, "page": page})
            if not isinstance(batch, list):
                raise ShimError("bad list response")
            out.extend(batch)
            if len(batch) < page_size:
                break
            page += 1
            if page > 50:
                break
        return out[:limit]


def _parse_repo_ref(ref: str) -> str:
    ref = (ref or "").strip()
    if not ref:
        return ""
    if "://" in ref or ref.startswith("git@"):
        tail = ref.rsplit(":", 1)[-1] if ref.startswith("git@") else urllib.parse.urlsplit(ref).path
        tail = tail.strip("/")
        if tail.endswith(".git"):
            tail = tail[:-4]
        parts = [p for p in tail.split("/") if p]
        return "/".join(parts[-2:]) if len(parts) >= 2 else tail
    if ref.endswith(".git"):
        ref = ref[:-4]
    parts = [p for p in ref.strip("/").split("/") if p]
    if len(parts) >= 2:
        return "/".join(parts[-2:])
    return ref


def _git_remote_repo() -> str:
    try:
        out = subprocess.run(["git", "remote", "get-url", "origin"], capture_output=True, text=True,
                             timeout=10)
    except (OSError, subprocess.SubprocessError):
        return ""
    if out.returncode != 0:
        return ""
    return _parse_repo_ref(out.stdout.strip())


def _repo_map() -> dict[str, str]:
    raw = os.environ.get("FORGE_REPO_MAP", "")
    out = {}
    for part in raw.split(","):
        if "=" in part:
            key, value = part.split("=", 1)
            if key.strip() and value.strip():
                out[key.strip().lower()] = value.strip()
    return out


class Context:
    def __init__(self, repo: str = ""):
        self.gitlab = GitLab(os.environ.get("FORGE_GITLAB_URL") or os.environ.get("GITLAB_URL") or DEFAULT_URL,
                             os.environ.get("FORGE_TOKEN") or os.environ.get("GH_TOKEN")
                             or os.environ.get("GITLAB_TOKEN") or "")
        repo = repo or os.environ.get("GH_REPO") or os.environ.get("FORGE_PROJECT") or _git_remote_repo()
        if not repo:
            raise ShimError("no repository: pass --repo owner/repo or set GH_REPO", code=4)
        self.repo = _parse_repo_ref(repo)
        self._project = None

    def project(self) -> dict:
        if self._project is not None:
            return self._project
        mapped = _repo_map().get(self.repo.lower())
        candidates = []
        if mapped:
            candidates.append(mapped)
        else:
            candidates.append(self.repo)
            namespace = os.environ.get("FORGE_TARGET_NAMESPACE", "").strip("/")
            name = self.repo.split("/")[-1]
            if namespace:
                fallback = f"{namespace}/{name}"
                if fallback not in candidates:
                    candidates.append(fallback)
        last_error = None
        for path in candidates:
            try:
                self._project = self.gitlab.call(f"/projects/{urllib.parse.quote(path, safe='')}")
                return self._project
            except ApiError as e:
                last_error = e
                if e.status != 404:
                    raise
        raise ShimError(f"project not found in GitLab: {self.repo}"
                        + (f" ({last_error})" if last_error else ""), code=1)

    def project_id(self) -> int:
        project = self.project()
        pid = project.get("id") if isinstance(project, dict) else None
        if not isinstance(pid, int):
            raise ShimError("bad project response")
        return pid


def _project_names(project: dict, repo: str) -> tuple[str, str]:
    owners = repo.split("/")
    name = project.get("name") or (owners[-1] if owners else "")
    owner = owners[0] if len(owners) > 1 else (project.get("namespace", {}) or {}).get("path", "")
    return owner, name


def _mr_url(project: dict, mr: dict) -> str:
    return mr.get("web_url") or f"{project.get('web_url', '').rstrip('/')}/-/merge_requests/{mr.get('iid')}"


def _mr_author(mr: dict):
    author = mr.get("author")
    login = author.get("username") if isinstance(author, dict) else None
    return {"login": login} if login else None


def _check_runs(ctx: Context, pid: int, sha: str, pipeline_cache: dict) -> list[dict]:
    if not sha:
        return []
    if sha in pipeline_cache:
        return pipeline_cache[sha]
    try:
        pipelines = ctx.gitlab.call(f"/projects/{pid}/pipelines",
                                    {"sha": sha, "per_page": 5, "order_by": "id", "sort": "desc"})
    except ApiError:
        pipelines = []
    if not isinstance(pipelines, list) or not pipelines:
        pipeline_cache[sha] = []
        return []
    pipeline = pipelines[0]
    pipeline_id = pipeline.get("id") if isinstance(pipeline, dict) else None
    jobs = []
    if pipeline_id is not None:
        try:
            jobs = ctx.gitlab.call(f"/projects/{pid}/pipelines/{pipeline_id}/jobs",
                                   {"per_page": 100, "include_retried": "false"})
        except ApiError:
            jobs = []
    rollup = []
    for job in jobs if isinstance(jobs, list) else []:
        if not isinstance(job, dict):
            continue
        status, conclusion = CHECK_JOB_STATE.get(str(job.get("status")), ("IN_PROGRESS", None))
        rollup.append({
            "__typename": "CheckRun",
            "name": job.get("name") or f"job-{job.get('id')}",
            "workflowName": "gitlab",
            "status": status,
            "conclusion": conclusion,
            "startedAt": _iso(job.get("started_at")),
            "completedAt": _iso(job.get("finished_at")),
            "detailsUrl": job.get("web_url") or "",
        })
    pipeline_cache[sha] = rollup
    return rollup


def _mr_files(ctx: Context, pid: int, iid: int) -> list[dict]:
    try:
        changes = ctx.gitlab.call(f"/projects/{pid}/merge_requests/{iid}/changes")
    except ApiError:
        return []
    items = changes.get("changes") if isinstance(changes, dict) else None
    out = []
    for item in items or []:
        if isinstance(item, dict):
            path = item.get("new_path") or item.get("old_path")
            if path:
                out.append({"path": path, "changeType": _change_type(item)})
    return out


def _change_type(item: dict) -> str:
    if item.get("new_file"):
        return "ADDED"
    if item.get("deleted_file"):
        return "DELETED"
    if item.get("renamed_file"):
        return "RENAMED"
    return "MODIFIED"


NOTES_PER_PAGE = 100
MAX_NOTE_PAGES = 50


def _gh_note_json(note: dict) -> dict:
    author = note.get("author")
    login = author.get("username") if isinstance(author, dict) else None
    return {"id": note.get("id"), "author": {"login": login} if login else None,
            "body": note.get("body") or "", "isMinimized": False,
            "createdAt": _iso(note.get("created_at")), "updatedAt": _iso(note.get("updated_at")),
            "url": note.get("web_url") or ""}


def _mr_comments(ctx: Context, pid: int, iid: int, mr: dict, notes_cache: dict) -> list[dict]:
    """Комментарии MR в форме `gh pr view --json comments`: system-заметки GitLab не входят.

    Читает все страницы notes (при переполнении — явная ошибка, а не молчаливое усечение),
    ошибки GitLab (429/5xx/403) пробрасываются; MR без пользовательских заметок не запрашивается.
    """
    if mr.get("user_notes_count") == 0:
        return []
    key = (pid, iid)
    stamp = mr.get("updated_at")
    cached = notes_cache.get(key)
    if cached is not None and stamp and cached[0] == stamp:
        return cached[1]
    out = []
    page = 1
    while True:
        notes = ctx.gitlab.call(f"/projects/{pid}/merge_requests/{iid}/notes",
                                {"per_page": NOTES_PER_PAGE, "page": page, "sort": "asc",
                                 "order_by": "created_at"})
        if not isinstance(notes, list):
            raise ShimError("bad notes response")
        out.extend(_gh_note_json(note) for note in notes
                   if isinstance(note, dict) and not note.get("system"))
        if len(notes) < NOTES_PER_PAGE:
            break
        page += 1
        if page > MAX_NOTE_PAGES:
            raise ShimError(f"MR !{iid}: more than {MAX_NOTE_PAGES * NOTES_PER_PAGE} notes, "
                            "comments list would be truncated", code=1)
    if stamp:
        notes_cache[key] = (stamp, out)
    return out


def _mergeable(mr: dict) -> tuple[str, str]:
    detail = str(mr.get("detailed_merge_status") or mr.get("merge_status") or "")
    if mr.get("has_conflicts") or detail in ("conflict", "cannot_be_merged"):
        return "CONFLICTING", "DIRTY"
    if detail in ("", "checking", "unchecked", "preparing"):
        return "UNKNOWN", "UNKNOWN"
    if detail == "mergeable":
        return "MERGEABLE", "CLEAN"
    if detail == "draft_status":
        return "MERGEABLE", "DRAFT"
    if detail in ("not_approved", "ci_still_running", "ci_must_pass", "discussions_not_resolved",
                  "not_open"):
        return "MERGEABLE", "BLOCKED"
    return "MERGEABLE", "BLOCKED"


def _merge_commit(mr: dict):
    if str(mr.get("state") or "") != "merged":
        return None
    for key in ("merge_commit_sha", "squash_commit_sha"):
        oid = mr.get(key)
        if isinstance(oid, str) and oid:
            return {"oid": oid}
    raise ShimError(
        f"MR !{mr.get('iid')} is merged without a merge commit (rebase/fast-forward); "
        "mergeCommit is unavailable", code=2)


def _pr_json(ctx: Context, project: dict, mr: dict, wanted: list[str], pipeline_cache: dict,
             notes_cache: dict | None = None) -> dict:
    pid = project["id"]
    iid = mr.get("iid")
    repo = ctx.repo
    owner, name = _project_names(project, repo)
    data: dict = {}
    if "number" in wanted:
        data["number"] = iid
    if "title" in wanted:
        data["title"] = mr.get("title") or ""
    if "body" in wanted:
        data["body"] = mr.get("description") or ""
    if "state" in wanted:
        data["state"] = MR_STATE.get(str(mr.get("state")), str(mr.get("state") or "").upper())
    if "isDraft" in wanted:
        data["isDraft"] = bool(mr.get("draft"))
    if "mergedAt" in wanted:
        data["mergedAt"] = _iso(mr.get("merged_at"))
    if "mergeCommit" in wanted:
        data["mergeCommit"] = _merge_commit(mr)
    if "closedAt" in wanted:
        data["closedAt"] = _iso(mr.get("closed_at"))
    if "createdAt" in wanted:
        data["createdAt"] = _iso(mr.get("created_at"))
    if "updatedAt" in wanted:
        data["updatedAt"] = _iso(mr.get("updated_at"))
    if "headRefName" in wanted:
        data["headRefName"] = mr.get("source_branch") or ""
    if "headRefOid" in wanted:
        data["headRefOid"] = _mr_sha(mr)
    if "baseRefName" in wanted:
        data["baseRefName"] = mr.get("target_branch") or ""
    if "url" in wanted:
        data["url"] = _mr_url(project, mr)
    if "author" in wanted:
        data["author"] = _mr_author(mr)
    if "labels" in wanted:
        data["labels"] = _labels(mr.get("labels"))
    if "changedFiles" in wanted:
        changes = mr.get("changes_count")
        try:
            data["changedFiles"] = int(changes) if changes not in (None, "", "1000+") else None
        except (TypeError, ValueError):
            data["changedFiles"] = None
    if "files" in wanted:
        data["files"] = _mr_files(ctx, pid, iid)
    if "comments" in wanted:
        data["comments"] = _mr_comments(ctx, pid, iid, mr, notes_cache if notes_cache is not None else {})
    if "statusCheckRollup" in wanted:
        data["statusCheckRollup"] = _check_runs(ctx, pid, _mr_sha(mr), pipeline_cache)
    if "mergeable" in wanted or "mergeStateStatus" in wanted:
        mergeable, state_status = _mergeable(mr)
        if "mergeable" in wanted:
            data["mergeable"] = mergeable
        if "mergeStateStatus" in wanted:
            data["mergeStateStatus"] = state_status
    if "isCrossRepository" in wanted:
        data["isCrossRepository"] = False
    if "headRepository" in wanted:
        data["headRepository"] = {"name": name}
    if "headRepositoryOwner" in wanted:
        data["headRepositoryOwner"] = {"login": owner}
    if "reviewDecision" in wanted:
        data["reviewDecision"] = "APPROVED" if mr.get("approved") else (
            "REVIEW_REQUIRED" if mr.get("approvals_required") else None)
    return {key: data[key] for key in wanted}


def _parse_fields(raw: str | None, allowed: set[str], what: str) -> list[str]:
    if not raw:
        return []
    fields = [f.strip() for f in raw.split(",") if f.strip()]
    unknown = [f for f in fields if f not in allowed]
    if unknown:
        raise ShimError(f"Unknown JSON field: {unknown[0]} ({what})", code=2)
    return fields


def _jq(value, expr: str):
    """Мини-jq: `.field`, `.a.b`, `.[0]`, `.[]`, `.[0].field`, `.field[]` и простая труба `|`."""
    expr = (expr or ".").strip()
    if not expr:
        return value
    if "|" in expr:
        for part in expr.split("|"):
            value = _jq(value, part)
        return value
    tokens = _jq_tokens(expr)
    if tokens is None:
        raise ShimError(f"unsupported jq expression: {expr}", code=2)
    return _jq_apply(value, tokens)


def _jq_apply(value, tokens):
    if not tokens:
        return value
    kind, key = tokens[0]
    rest = tokens[1:]
    if kind == "each":
        if isinstance(value, list):
            return [_jq_apply(item, rest) for item in value]
        if isinstance(value, dict):
            return [_jq_apply(item, rest) for item in value.values()]
        return []
    if kind == "field":
        if isinstance(value, dict):
            return _jq_apply(value.get(key), rest)
        if isinstance(value, list):
            return [_jq_apply(item.get(key), rest) for item in value if isinstance(item, dict)]
        return None
    if kind == "index":
        if isinstance(value, list) and -len(value) <= key < len(value):
            return _jq_apply(value[key], rest)
        return None
    return None


def _jq_tokens(expr: str):
    tokens = []
    i = 0
    expr = expr.strip()
    if expr.startswith("."):
        i = 1
    elif expr == "":
        return tokens
    else:
        return None
    while i < len(expr):
        ch = expr[i]
        if ch == ".":
            i += 1
            continue
        if ch == "[":
            end = expr.find("]", i)
            if end < 0:
                return None
            inner = expr[i + 1:end].strip()
            if inner == "":
                tokens.append(("each", None))
            elif re.fullmatch(r"-?\d+", inner):
                tokens.append(("index", int(inner)))
            elif (inner.startswith('"') and inner.endswith('"')) or (inner.startswith("'") and inner.endswith("'")):
                tokens.append(("field", inner[1:-1]))
            else:
                return None
            i = end + 1
            continue
        match = re.match(r"[A-Za-z_][A-Za-z0-9_]*", expr[i:])
        if not match:
            return None
        tokens.append(("field", match.group(0)))
        i += len(match.group(0))
    return tokens


def _emit(payload, jq_expr: str | None, raw_string: bool = False) -> None:
    if jq_expr:
        result = _jq(payload, jq_expr)
        if isinstance(result, list) and "[]" in jq_expr:
            for item in result:
                print(item if isinstance(item, str) else json.dumps(item, ensure_ascii=False))
        elif result is None:
            print("")
        elif isinstance(result, str):
            print(result)
        else:
            print(json.dumps(result, ensure_ascii=False))
        return
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def _parse_int_arg(raw, what: str, minimum: int = 1, maximum: int | None = None) -> int:
    try:
        value = int(str(raw).strip().lstrip("#"))
    except (TypeError, ValueError):
        raise ShimError(f"invalid {what}: {raw}", code=2) from None
    if value < minimum or (maximum is not None and value > maximum):
        raise ShimError(f"invalid {what}: {raw}", code=2)
    return value


def _resolve_mr(ctx: Context, pid: int, number: str | None) -> dict:
    if number:
        iid = _parse_int_arg(number, "pull request number")
        mr = ctx.gitlab.call(f"/projects/{pid}/merge_requests/{iid}")
        if not isinstance(mr, dict):
            raise ShimError(f"pull request #{iid} not found")
        return mr
    try:
        branch = subprocess.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], capture_output=True, text=True,
                                timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        branch = ""
    if not branch or branch == "HEAD":
        raise ShimError("no pull request number and current git branch is unknown", code=2)
    mrs = ctx.gitlab.call(f"/projects/{pid}/merge_requests",
                          {"source_branch": branch, "state": "opened", "per_page": 1})
    if isinstance(mrs, list) and mrs:
        return mrs[0]
    raise ShimError(f"no open pull request for branch {branch}")


def cmd_pr(args) -> int:
    ctx = Context(args.repo)
    pid = ctx.project_id()
    project = ctx.project()
    pipeline_cache: dict = {}
    notes_cache: dict = {}
    if args.pr_cmd == "list":
        fields = _parse_fields(args.json, PR_FIELDS, "pr list")
        state = {"open": "opened", "closed": "closed", "merged": "merged", "all": "all"}.get(args.state, "opened")
        params = {
            "state": state, "source_branch": args.head, "target_branch": args.base,
            "author_username": (args.author or "").lstrip("@") or None, "search": args.search,
            "labels": args.label, "scope": "all",
        }
        mrs = ctx.gitlab.paginate(f"/projects/{pid}/merge_requests", params, limit=args.limit)
        items = [_pr_json(ctx, project, mr, fields, pipeline_cache, notes_cache) if fields
                 else _pr_human(mr, project) for mr in mrs if isinstance(mr, dict)]
        _emit(items, args.jq, raw_string=bool(args.jq))
        return 0
    if args.pr_cmd == "view":
        wanted = _parse_fields(args.json, PR_FIELDS, "pr view")
        mr = _resolve_mr(ctx, pid, args.number)
        if wanted:
            _emit(_pr_json(ctx, project, mr, wanted, pipeline_cache, notes_cache), args.jq)
            return 0
        print(_pr_human(mr, project))
        return 0
    if args.pr_cmd == "diff":
        mr = _resolve_mr(ctx, pid, args.number)
        changes = ctx.gitlab.call(f"/projects/{pid}/merge_requests/{mr['iid']}/changes")
        sys.stdout.write(_mr_diff(changes))
        return 0
    if args.pr_cmd == "checks":
        mr = _resolve_mr(ctx, pid, args.number)
        rollup = _check_runs(ctx, pid, _mr_sha(mr), pipeline_cache)
        items = []
        for check in rollup:
            conclusion = check.get("conclusion")
            state = conclusion or check.get("status") or ""
            bucket = _check_bucket(conclusion)
            items.append({"name": check["name"], "state": state, "bucket": bucket,
                          "link": check.get("detailsUrl", ""),
                          "workflow": check.get("workflowName", ""),
                          "startedAt": check.get("startedAt"), "completedAt": check.get("completedAt")})
        if args.json:
            wanted = _parse_fields(args.json, {"name", "state", "bucket", "link", "workflow",
                                               "startedAt", "completedAt", "description"}, "pr checks")
            _emit([{k: item[k] for k in wanted if k in item} for item in items], args.jq)
        else:
            for item in items:
                print(f"{item['name']}\t{item['state']}\t{item['link']}")
        if any(item["bucket"] == "fail" for item in items):
            return 1
        if any(item["bucket"] == "pending" for item in items):
            return 8
        return 0
    if args.pr_cmd == "comment":
        mr = _resolve_mr(ctx, pid, args.number)
        note = ctx.gitlab.write("POST", f"/projects/{pid}/merge_requests/{mr['iid']}/notes",
                                {"body": _read_body(args)})
        url = (note or {}).get("web_url") if isinstance(note, dict) else None
        print(url or _mr_url(project, mr))
        return 0
    if args.pr_cmd == "edit":
        mr = _resolve_mr(ctx, pid, args.number)
        payload: dict = {}
        if args.title is not None:
            payload["title"] = args.title
        if args.body is not None or args.body_file:
            payload["description"] = _read_body(args)
        if not payload:
            raise ShimError("nothing to edit: pass --title or --body", code=2)
        updated = ctx.gitlab.write("PUT", f"/projects/{pid}/merge_requests/{mr['iid']}", payload)
        print(_mr_url(project, updated if isinstance(updated, dict) else mr))
        return 0
    if args.pr_cmd == "create":
        head = args.head or _current_branch()
        if not head or head == "HEAD":
            raise ShimError("no --head and current git branch is unknown", code=2)
        base = args.base or project.get("default_branch") or "main"
        title = args.title
        if args.draft and not title.lower().startswith("draft"):
            title = "Draft: " + title
        body = _read_body(args) if (args.body is not None or args.body_file) else ""
        created = ctx.gitlab.write("POST", f"/projects/{pid}/merge_requests", {
            "source_branch": head, "target_branch": base, "title": title, "description": body,
        })
        print(_mr_url(project, created if isinstance(created, dict) else {}))
        return 0
    if args.pr_cmd == "close":
        mr = _resolve_mr(ctx, pid, args.number)
        if args.comment:
            ctx.gitlab.write("POST", f"/projects/{pid}/merge_requests/{mr['iid']}/notes",
                             {"body": args.comment})
        ctx.gitlab.write("PUT", f"/projects/{pid}/merge_requests/{mr['iid']}", {"state_event": "close"})
        print(f"Closed pull request #{mr['iid']}")
        return 0
    if args.pr_cmd == "merge":
        return _pr_merge(ctx, pid, project, args)
    raise ShimError("unsupported pr subcommand", code=2)


def _pr_human(mr: dict, project: dict) -> str:
    return (f"{mr.get('title', '')}\n"
            f"#{mr.get('iid')} {MR_STATE.get(str(mr.get('state')), mr.get('state'))} "
            f"{mr.get('source_branch')} → {mr.get('target_branch')}\n{_mr_url(project, mr)}")


def _mr_diff(changes) -> str:
    if not isinstance(changes, dict):
        return ""
    out = []
    for item in changes.get("changes") or []:
        if not isinstance(item, dict):
            continue
        old = item.get("old_path") or item.get("new_path") or ""
        new = item.get("new_path") or item.get("old_path") or ""
        if item.get("new_file"):
            out.append(f"--- /dev/null\n+++ b/{new}\n")
        elif item.get("deleted_file"):
            out.append(f"--- a/{old}\n+++ /dev/null\n")
        else:
            out.append(f"--- a/{old}\n+++ b/{new}\n")
        diff = item.get("diff") or ""
        if diff and not diff.endswith("\n"):
            diff += "\n"
        out.append(diff)
    return "".join(out)


def _issue_json(ctx: Context, project: dict, issue: dict, wanted: list[str]) -> dict:
    data: dict = {}
    author = issue.get("author")
    login = author.get("username") if isinstance(author, dict) else None
    if "number" in wanted:
        data["number"] = issue.get("iid")
    if "title" in wanted:
        data["title"] = issue.get("title") or ""
    if "body" in wanted:
        data["body"] = issue.get("description") or ""
    if "state" in wanted:
        data["state"] = ISSUE_STATE.get(str(issue.get("state")), str(issue.get("state") or "").upper())
    if "url" in wanted:
        data["url"] = issue.get("web_url") or ""
    if "author" in wanted:
        data["author"] = {"login": login} if login else None
    if "labels" in wanted:
        data["labels"] = _labels(issue.get("labels"))
    if "createdAt" in wanted:
        data["createdAt"] = _iso(issue.get("created_at"))
    if "updatedAt" in wanted:
        data["updatedAt"] = _iso(issue.get("updated_at"))
    if "closedAt" in wanted:
        data["closedAt"] = _iso(issue.get("closed_at"))
    if "comments" in wanted:
        data["comments"] = _issue_comments(ctx, project["id"], issue["iid"])
    return {key: data[key] for key in wanted}


def _issue_notes(ctx: Context, pid: int, iid: int) -> list[dict]:
    """Пользовательские заметки issue: все страницы notes, system-заметки GitLab отброшены."""
    out = []
    page = 1
    while True:
        notes = ctx.gitlab.call(f"/projects/{pid}/issues/{iid}/notes",
                                {"per_page": NOTES_PER_PAGE, "page": page, "sort": "asc",
                                 "order_by": "created_at"})
        if not isinstance(notes, list):
            raise ShimError("bad notes response")
        out.extend(note for note in notes if isinstance(note, dict) and not note.get("system"))
        if len(notes) < NOTES_PER_PAGE:
            break
        page += 1
        if page > MAX_NOTE_PAGES:
            raise ShimError(f"issue #{iid}: more than {MAX_NOTE_PAGES * NOTES_PER_PAGE} notes, "
                            "comments list would be truncated", code=1)
    return out


def _issue_comments(ctx: Context, pid: int, iid: int) -> list[dict]:
    return [_gh_note_json(note) for note in _issue_notes(ctx, pid, iid)]


def _note_json(note: dict) -> dict:
    author = note.get("author")
    login = author.get("username") if isinstance(author, dict) else None
    return {"id": note.get("id"), "body": note.get("body") or "",
            "user": {"login": login} if login else None,
            "created_at": _iso(note.get("created_at")), "updated_at": _iso(note.get("updated_at")),
            "html_url": note.get("web_url") or ""}


def _current_branch() -> str:
    try:
        return subprocess.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], capture_output=True, text=True,
                              timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def _read_body(args) -> str:
    body_file = getattr(args, "body_file", "")
    if body_file:
        try:
            with open(body_file, encoding="utf-8") as f:
                return f.read()
        except OSError as e:
            raise ShimError(f"cannot read body file: {e}", code=2)
    body = getattr(args, "body", None)
    if body is None:
        raise ShimError("--body or --body-file is required", code=2)
    return body


def _policy_merge_status(base_url: str, project: str, iid: int) -> tuple[bool, str]:
    url = (f"{base_url.rstrip('/')}/merge-status?project={urllib.parse.quote(project, safe='')}"
           f"&mr={iid}")
    try:
        opener = urllib.request.build_opener(_NoRedirect)
        with opener.open(url, timeout=15) as resp:
            body = json.loads(resp.read(1 << 20).decode("utf-8") or "{}")
    except (urllib.error.URLError, OSError, ValueError, UnicodeDecodeError):
        raise ShimError("policy server unreachable: set FORGE_POLICY_URL correctly or unset it")
    status = body.get("status") if isinstance(body, dict) else None
    if not isinstance(status, dict):
        return False, "policy answer has no status"
    if status.get("eligible"):
        return True, ""
    reasons = status.get("reasons") or ["not eligible"]
    return False, "; ".join(str(r) for r in reasons)


def _pr_merge(ctx: Context, pid: int, project: dict, args) -> int:
    mr = _resolve_mr(ctx, pid, args.number)
    iid = mr["iid"]
    head_sha = _mr_sha(mr)
    expected = (args.match_head_commit or "").strip()
    if expected:
        match = expected.lower()
        if not re.fullmatch(r"[0-9a-f]{7,64}", match) or not head_sha.lower().startswith(match):
            raise ShimError(f"head sha of MR !{iid} is {head_sha}, expected {expected}")
    if args.rebase:
        raise ShimError("--rebase is not supported by GitLab merge API", code=2)
    policy_url = os.environ.get("FORGE_POLICY_URL", "").strip()
    if policy_url:
        project_path = project.get("path_with_namespace") or ctx.repo
        allowed, reason = _policy_merge_status(policy_url, project_path, iid)
        if not allowed:
            raise ShimError(f"merge blocked by policy: {reason}")
    payload: dict = {"sha": head_sha}
    if args.squash:
        payload["squash"] = True
    if args.delete_branch:
        payload["should_remove_source_branch"] = True
    subject = (args.subject or "").strip()
    body = (args.body or "").strip()
    message = f"{subject}\n\n{body}" if subject and body else (subject or body)
    if message:
        payload["squash_commit_message" if args.squash else "merge_commit_message"] = message
    merged = ctx.gitlab.write("PUT", f"/projects/{pid}/merge_requests/{iid}/merge", payload)
    if not isinstance(merged, dict) or merged.get("state") != "merged":
        state = merged.get("state") if isinstance(merged, dict) else "?"
        raise ShimError(f"MR !{iid} was not merged (state {state})")
    print(f"Merged pull request #{iid}")
    return 0


def cmd_issue(args) -> int:
    ctx = Context(args.repo)
    pid = ctx.project_id()
    project = ctx.project()
    if args.issue_cmd == "list":
        fields = _parse_fields(args.json, ISSUE_FIELDS, "issue list")
        state = {"open": "opened", "closed": "closed", "all": "all"}.get(args.state, "opened")
        params = {"state": state, "labels": args.label, "author_username": (args.author or "").lstrip("@") or None,
                  "search": args.search}
        issues = ctx.gitlab.paginate(f"/projects/{pid}/issues", params, limit=args.limit)
        items = [_issue_json(ctx, project, issue, fields) if fields else
                 f"#{issue.get('iid')}\t{issue.get('state')}\t{issue.get('title', '')}"
                 for issue in issues if isinstance(issue, dict)]
        _emit(items, args.jq)
        return 0
    if args.issue_cmd == "view":
        fields = _parse_fields(args.json, ISSUE_FIELDS, "issue view")
        iid = _parse_int_arg(args.number, "issue number")
        issue = ctx.gitlab.call(f"/projects/{pid}/issues/{iid}")
        if not isinstance(issue, dict):
            raise ShimError(f"issue #{iid} not found")
        if fields:
            _emit(_issue_json(ctx, project, issue, fields), args.jq)
        else:
            print(f"{issue.get('title', '')}\n#{iid} {issue.get('state')}\n{issue.get('web_url', '')}")
        return 0
    if args.issue_cmd == "comment":
        iid = _parse_int_arg(args.number, "issue number")
        note = ctx.gitlab.write("POST", f"/projects/{pid}/issues/{iid}/notes", {"body": _read_body(args)})
        url = (note or {}).get("web_url") if isinstance(note, dict) else None
        print(url or f"{project.get('web_url', '').rstrip('/')}/-/issues/{iid}")
        return 0
    raise ShimError("unsupported issue subcommand", code=2)


def _run_json(pipeline: dict, wanted: list[str]) -> dict:
    status, conclusion = RUN_STATUS.get(str(pipeline.get("status")), ("queued", None))
    data = {
        "databaseId": pipeline.get("id"),
        "displayTitle": pipeline.get("name") or pipeline.get("ref") or "",
        "status": status,
        "conclusion": conclusion,
        "workflowName": pipeline.get("source") or "gitlab",
        "headBranch": pipeline.get("ref") or "",
        "headSha": pipeline.get("sha") or "",
        "url": pipeline.get("web_url") or "",
        "createdAt": _iso(pipeline.get("created_at")),
        "updatedAt": _iso(pipeline.get("updated_at")),
        "event": pipeline.get("source") or "",
    }
    return {key: data[key] for key in wanted}


def cmd_run(args) -> int:
    ctx = Context(args.repo)
    pid = ctx.project_id()
    if args.run_cmd == "list":
        fields = _parse_fields(args.json, RUN_FIELDS, "run list")
        params = {"ref": args.branch, "status": args.status, "per_page": min(100, args.limit)}
        pipelines = ctx.gitlab.call(f"/projects/{pid}/pipelines", params)
        items = []
        for pipeline in pipelines if isinstance(pipelines, list) else []:
            if not isinstance(pipeline, dict):
                continue
            if args.workflow and str(pipeline.get("source") or "") != args.workflow \
                    and str(pipeline.get("name") or "") != args.workflow:
                continue
            items.append(_run_json(pipeline, fields) if fields else
                         f"{pipeline.get('id')}\t{pipeline.get('status')}\t{pipeline.get('ref')}\t"
                         f"{pipeline.get('web_url', '')}")
            if len(items) >= args.limit:
                break
        _emit(items, args.jq)
        return 0
    if args.run_cmd == "view":
        fields = _parse_fields(args.json, RUN_FIELDS | {"jobs"}, "run view")
        pipeline = ctx.gitlab.call(f"/projects/{pid}/pipelines/{_parse_int_arg(args.run_id, 'run id')}")
        if not isinstance(pipeline, dict):
            raise ShimError(f"run {args.run_id} not found")
        data = _run_json(pipeline, [f for f in fields if f != "jobs"])
        if "jobs" in fields:
            jobs = ctx.gitlab.call(f"/projects/{pid}/pipelines/{pipeline['id']}/jobs",
                                   {"per_page": 100, "include_retried": "false"})
            data["jobs"] = [{"name": job.get("name"), "status": job.get("status"),
                             "conclusion": CHECK_JOB_STATE.get(str(job.get("status")), (None, None))[1],
                             "url": job.get("web_url") or ""}
                            for job in (jobs if isinstance(jobs, list) else []) if isinstance(job, dict)]
        _emit(data, args.jq)
        return 0
    raise ShimError("unsupported run subcommand", code=2)


def cmd_repo(args) -> int:
    ctx = Context(args.repo)
    project = ctx.project()
    if getattr(args, "repo_cmd", None) != "view":
        raise ShimError("unsupported repo subcommand", code=2)
    fields = _parse_fields(args.json, REPO_FIELDS, "repo view")
    owner, name = _project_names(project, ctx.repo)
    data = {
        "nameWithOwner": project.get("path_with_namespace") or ctx.repo,
        "name": name,
        "owner": {"login": owner},
        "url": project.get("web_url") or "",
        "description": project.get("description") or "",
        "defaultBranchRef": {"name": project.get("default_branch") or ""},
    }
    if fields:
        _emit({key: data[key] for key in fields}, args.jq)
    else:
        print(data["nameWithOwner"])
        print(data["url"])
    return 0


def cmd_api(args) -> int:
    method = (args.method or "GET").upper()
    if method != "GET":
        raise ShimError("gh-shim: read-only slice — write methods are not supported yet", code=2)
    path = args.endpoint.lstrip("/")
    query = {}
    if "?" in path:
        path, raw_query = path.split("?", 1)
        for key, value in urllib.parse.parse_qsl(raw_query, keep_blank_values=True):
            query[key] = value
    parts = [p for p in path.split("/") if p]
    if len(parts) == 6 and parts[0] == "repos" and parts[3] == "issues" and parts[5] == "comments":
        repo = f"{parts[1]}/{parts[2]}"
        ctx = Context(repo)
        project = ctx.project()
        iid = _parse_int_arg(parts[4], "issue number")
        if "per_page" in query:
            _parse_int_arg(query["per_page"], "per_page", minimum=1, maximum=100)
        comments = [_note_json(note) for note in _issue_notes(ctx, project["id"], iid)]
        _emit(comments, args.jq)
        return 0
    if len(parts) == 4 and parts[0] == "repos" and parts[3] == "pulls":
        repo = f"{parts[1]}/{parts[2]}"
        ctx = Context(repo)
        pid = ctx.project_id()
        project = ctx.project()
        state = {"open": "opened", "closed": "closed"}.get(query.get("state", "open"), "all")
        limit = _parse_int_arg(query.get("per_page", 50), "per_page", minimum=1, maximum=100)
        mrs = ctx.gitlab.paginate(f"/projects/{pid}/merge_requests", {"state": state, "scope": "all"}, limit=limit)
        pulls = [_pull_rest(project, mr) for mr in mrs if isinstance(mr, dict)]
        _emit(pulls, args.jq)
        return 0
    raise ShimError(f"gh-shim: unsupported api route: {path}", code=2)


def _pull_rest(project: dict, mr: dict) -> dict:
    owner, name = _project_names(project, "")
    return {
        "number": mr.get("iid"),
        "title": mr.get("title") or "",
        "state": "open" if mr.get("state") == "opened" else "closed",
        "draft": bool(mr.get("draft")),
        "merged_at": _iso(mr.get("merged_at")),
        "body": mr.get("description") or "",
        "user": _mr_author(mr),
        "labels": _labels(mr.get("labels")),
        "created_at": _iso(mr.get("created_at")),
        "updated_at": _iso(mr.get("updated_at")),
        "html_url": _mr_url(project, mr),
        "head": {"ref": mr.get("source_branch") or "", "sha": _mr_sha(mr)},
        "base": {"ref": mr.get("target_branch") or ""},
        "repository_url": project.get("web_url") or "",
        "_owner": owner,
        "_name": name,
    }


def cmd_auth(args) -> int:
    ctx = Context(args.repo or "placeholder/placeholder")
    token = ctx.gitlab.token
    if not token:
        print("not logged in: set FORGE_TOKEN (or GH_TOKEN / GITLAB_TOKEN)", file=sys.stderr)
        return 1
    try:
        user = ctx.gitlab.call("/user")
    except ApiError as e:
        print(f"not logged in: {e}", file=sys.stderr)
        return 1
    name = user.get("username") if isinstance(user, dict) else None
    print(f"{ctx.gitlab.base_url} / {name or 'unknown'}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="gh", description="forge gh-shim (read-only): gh CLI поверх GitLab REST")
    groups = p.add_subparsers(dest="group", required=True)

    pr = groups.add_parser("pr")
    pr_cmds = pr.add_subparsers(dest="pr_cmd", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--repo", "-R", default="")
    common.add_argument("--json", default="")
    common.add_argument("-q", "--jq", default="")

    pr_list = pr_cmds.add_parser("list", parents=[common])
    pr_list.add_argument("--state", default="open")
    pr_list.add_argument("--limit", "-L", type=int, default=30)
    pr_list.add_argument("--head", type=str, default="")
    pr_list.add_argument("--base", type=str, default="")
    pr_list.add_argument("--author", "-A", type=str, default="")
    pr_list.add_argument("--search", "-S", type=str, default="")
    pr_list.add_argument("--label", "-l", type=str, default="")

    for name in ("view", "checks", "diff"):
        sub = pr_cmds.add_parser(name, parents=[common])
        sub.add_argument("number", nargs="?")

    pr_comment = pr_cmds.add_parser("comment", parents=[common])
    pr_comment.add_argument("number", nargs="?")
    pr_comment.add_argument("--body", "-b", default=None)
    pr_comment.add_argument("--body-file", "-F", default="")

    pr_edit = pr_cmds.add_parser("edit", parents=[common])
    pr_edit.add_argument("number")
    pr_edit.add_argument("--title", "-t", default=None)
    pr_edit.add_argument("--body", "-b", default=None)
    pr_edit.add_argument("--body-file", "-F", default="")

    pr_create = pr_cmds.add_parser("create", parents=[common])
    pr_create.add_argument("--title", "-t", required=True)
    pr_create.add_argument("--body", "-b", default=None)
    pr_create.add_argument("--body-file", "-F", default="")
    pr_create.add_argument("--base", "-B", default="")
    pr_create.add_argument("--head", "-H", default="")
    pr_create.add_argument("--draft", "-d", action="store_true")

    pr_close = pr_cmds.add_parser("close", parents=[common])
    pr_close.add_argument("number")
    pr_close.add_argument("--comment", "-c", default="")

    pr_merge = pr_cmds.add_parser("merge", parents=[common])
    pr_merge.add_argument("number")
    pr_merge.add_argument("--match-head-commit", default="")
    pr_merge.add_argument("--squash", "-s", action="store_true")
    pr_merge.add_argument("--merge", "-m", action="store_true")
    pr_merge.add_argument("--rebase", "-r", action="store_true")
    pr_merge.add_argument("--delete-branch", "-d", action="store_true")
    pr_merge.add_argument("--subject", "-t", default="")
    pr_merge.add_argument("--body", "-b", default="")

    issue = groups.add_parser("issue")
    issue_cmds = issue.add_subparsers(dest="issue_cmd", required=True)
    issue_list = issue_cmds.add_parser("list", parents=[common])
    issue_list.add_argument("--state", default="open")
    issue_list.add_argument("--limit", "-L", type=int, default=30)
    issue_list.add_argument("--label", "-l", type=str, default="")
    issue_list.add_argument("--author", "-A", type=str, default="")
    issue_list.add_argument("--search", "-S", type=str, default="")
    issue_view = issue_cmds.add_parser("view", parents=[common])
    issue_view.add_argument("number")
    issue_comment = issue_cmds.add_parser("comment", parents=[common])
    issue_comment.add_argument("number")
    issue_comment.add_argument("--body", "-b", default=None)
    issue_comment.add_argument("--body-file", "-F", default="")

    run = groups.add_parser("run")
    run_cmds = run.add_subparsers(dest="run_cmd", required=True)
    run_list = run_cmds.add_parser("list", parents=[common])
    run_list.add_argument("--limit", "-L", type=int, default=20)
    run_list.add_argument("--branch", "-b", type=str, default="")
    run_list.add_argument("--workflow", "-w", type=str, default="")
    run_list.add_argument("--status", "-s", type=str, default="")
    run_view = run_cmds.add_parser("view", parents=[common])
    run_view.add_argument("run_id")

    repo = groups.add_parser("repo")
    repo_cmds = repo.add_subparsers(dest="repo_cmd", required=True)
    repo_cmds.add_parser("view", parents=[common])

    api = groups.add_parser("api")
    api.add_argument("endpoint")
    api.add_argument("--method", "-X", default="GET")
    api.add_argument("--json", default="")
    api.add_argument("-q", "--jq", default="")

    auth = groups.add_parser("auth")
    auth_cmds = auth.add_subparsers(dest="auth_cmd", required=True)
    auth_status = auth_cmds.add_parser("status")
    auth_status.add_argument("--repo", "-R", default="")
    return p


def main(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if args.group == "pr":
            return cmd_pr(args)
        if args.group == "issue":
            return cmd_issue(args)
        if args.group == "run":
            return cmd_run(args)
        if args.group == "repo":
            return cmd_repo(args)
        if args.group == "api":
            return cmd_api(args)
        if args.group == "auth":
            if args.auth_cmd == "status":
                return cmd_auth(args)
        raise ShimError("unsupported command", code=2)
    except ShimError as e:
        print(f"gh-shim: {e}", file=sys.stderr)
        return e.code


if __name__ == "__main__":
    raise SystemExit(main())
