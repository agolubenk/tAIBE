#!/usr/bin/env python3
"""forge identity gitlab_adapter — GitLab-адаптер агентского слоя (P1, FORGE-4, срез S7).

Связывает контрольный пункт (S1/S3/S5) с GitLab CE:
- провижининг бот-пользователей по ролям `roles.json`;
- выдача/отзыв fine-grained PAT на сессионный ключ `frg_`: в базе только
  `gitlab_token_id`, сам PAT отдаётся сессии один раз через credential-эндпоинт;
- регистрация project-вебхуков, ведущих в `forge/gate`;
- перенос длительностей джобов в квоту CI-минут (S5).

Ключ администратора GitLab и вебхук-секрет — только из окружения. Боевой GitLab
не вызывается без явного адреса/токена; тесты идут против фейкового апстрима.

Запуск (loopback):
  FORGE_STATE_DIR=/var/lib/forge FORGE_ROLES=roles.json FORGE_GITLAB_URL=http://localhost:8929 \\
  FORGE_GITLAB_ADMIN_TOKEN=... FORGE_IDENTITY_ADMIN_TOKEN=... \\
  FORGE_GATE_WEBHOOK_URL=http://127.0.0.1:8088/webhook FORGE_WEBHOOK_SECRET=... \\
  python3 gitlab_adapter.py serve --port 8087
"""
from __future__ import annotations

import argparse
import contextlib
import hmac
import importlib
import json
import os
import secrets
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BODY = 64 * 1024
MAX_RESPONSE = 4 * 1024 * 1024
MAX_HOOK_PAGES = 20
MAX_JOB_PAGES = 50
PAT_MAX_DAYS = 365

DEFAULT_PERMISSIONS = {
    "api": ["read_project", "read_issue", "read_merge_request", "read_pipeline", "read_repository"],
    "write_repository": ["write_repository"],
    "create_mr": ["create_merge_request", "update_merge_request"],
    "comment": ["create_note"],
    "read_pipeline": ["read_pipeline", "read_job"],
    "manage_issue": ["create_issue", "update_issue"],
}


def _import_sibling(subdir: str, name: str):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.path.join(root, subdir)
    if path not in sys.path:
        sys.path.insert(0, path)
    return importlib.import_module(name)


class GitLabError(Exception):
    def __init__(self, code: int, error: str):
        super().__init__(error)
        self.code = code
        self.error = error


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _parse_iso(value: str) -> int:
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    return int(datetime.fromisoformat(text).timestamp())


def _utc_date(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%d")


def _day_bounds(epoch: int) -> tuple[int, int]:
    day = datetime.fromtimestamp(epoch, timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    start = int(day.timestamp())
    return start, start + 86400


def load_permissions(path: str | None) -> dict[str, list[str]]:
    permissions = {key: list(value) for key, value in DEFAULT_PERMISSIONS.items()}
    if not path:
        return permissions
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("permissions file must be a JSON object action -> [permissions]")
    for action, perms in data.items():
        if not isinstance(action, str) or not action.strip():
            raise ValueError("permission actions must be non-empty strings")
        if not isinstance(perms, list) or not perms \
                or not all(isinstance(p, str) and p.strip() for p in perms):
            raise ValueError(f"permissions for {action!r} must be a non-empty list of strings")
        permissions[action] = sorted(set(perms))
    return permissions


class GitLabAdapter:
    """Связка контрольного пункта Forge с GitLab CE (REST v4)."""

    def __init__(self, state_dir: str, roles_path: str, gitlab_url: str, admin_token: str,
                 clock=time.time, timeout: float = 10, permissions_path: str | None = None,
                 webhook_url: str = "", webhook_secret: str = "", quota_rules_path: str | None = None,
                 bot_email_domain: str = "bots.forge.invalid"):
        if not isinstance(gitlab_url, str) or not (gitlab_url.startswith("http://")
                                                   or gitlab_url.startswith("https://")):
            raise ValueError("gitlab_url must be http(s)")
        if not isinstance(admin_token, str) or not admin_token:
            raise ValueError("GitLab admin token is required")
        self.identity_mod = _import_sibling("identity", "identity")
        self.audit_mod = _import_sibling("audit", "audit")
        self.quota_mod = _import_sibling("quota", "quota")
        self.gitlab_url = gitlab_url.rstrip("/")
        self.admin_token = admin_token
        self.clock = clock
        self.timeout = timeout
        self.webhook_url = webhook_url
        self.webhook_secret = webhook_secret
        self.bot_email_domain = bot_email_domain
        self.permissions = load_permissions(permissions_path)
        self.roles = self.identity_mod.load_roles(roles_path)
        self.tokens = self.identity_mod.TokenService(state_dir, self.roles, clock=clock)
        self.audit = self.audit_mod.AuditLog(state_dir, clock=clock)
        self.quota = None
        if quota_rules_path:
            self.quota = self.quota_mod.QuotaService(
                state_dir, self.quota_mod.load_rules(quota_rules_path), clock=clock)
        self._opener = urllib.request.build_opener(_NoRedirect)
        self._project_cache: dict[str, int] = {}
        self._lock = threading.RLock()

    def _call(self, method: str, path: str, payload=None, params=None, expect=(200, 201, 204)):
        url = f"{self.gitlab_url}/api/v4{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params, doseq=True)
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("PRIVATE-TOKEN", self.admin_token)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                status = resp.status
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
            raise GitLabError(e.code, message[:200] or f"gitlab status {e.code}")
        except (urllib.error.URLError, OSError):
            raise GitLabError(502, "gitlab unreachable")
        if len(raw) > MAX_RESPONSE:
            raise GitLabError(502, "gitlab response too large")
        if status not in expect:
            raise GitLabError(502, f"unexpected gitlab status {status}")
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise GitLabError(502, "bad gitlab response")

    def _audit(self, action: str, **fields) -> None:
        self.audit.record(action, actor="gitlab-adapter", source="gitlab", **fields)

    def _find_user(self, username: str):
        users = self._call("GET", "/users", params={"username": username})
        if not isinstance(users, list):
            raise GitLabError(502, "bad users response")
        for user in users:
            if isinstance(user, dict) and user.get("username") == username:
                return user
        return None

    def ensure_bot(self, role: str) -> dict:
        spec = self.roles.get(role) if isinstance(role, str) else None
        if spec is None:
            raise self.identity_mod.IdentityError(404, "unknown role")
        user = self._find_user(spec.username)
        created = False
        if user is None:
            payload = {
                "username": spec.username,
                "name": spec.username,
                "email": f"{spec.username}@{self.bot_email_domain}",
                "password": secrets.token_urlsafe(24),
                "skip_confirmation": True,
                "projects_limit": 0,
                "can_create_group": False,
            }
            user = self._call("POST", "/users", payload)
            created = True
        if not isinstance(user, dict) or not isinstance(user.get("id"), int):
            raise GitLabError(502, "bad user response")
        self._audit("gitlab.bot_provisioned", bot=spec.username, outcome="created" if created else "exists")
        return {"role": role, "username": spec.username, "id": user["id"], "created": created}

    def ensure_bots(self) -> list[dict]:
        return [self.ensure_bot(role) for role in sorted(self.roles)]

    def _project_id(self, project: str) -> int:
        with self._lock:
            cached = self._project_cache.get(project)
        if cached is not None:
            return cached
        encoded = urllib.parse.quote(project, safe="")
        data = self._call("GET", f"/projects/{encoded}")
        pid = data.get("id") if isinstance(data, dict) else None
        if not isinstance(pid, int):
            raise GitLabError(502, "bad project response")
        with self._lock:
            self._project_cache[project] = pid
        return pid

    def _granular_scopes(self, meta: dict) -> list[dict]:
        permissions: set[str] = set()
        for action in meta["actions"]:
            perms = self.permissions.get(action)
            if perms is None:
                raise self.identity_mod.IdentityError(400, f"no GitLab permissions for action {action!r}")
            permissions.update(perms)
        if not permissions:
            raise self.identity_mod.IdentityError(400, "empty GitLab permissions")
        project_ids = sorted(self._project_id(project) for project in meta["projects"])
        return [{
            "access": "selected_memberships",
            "permissions": sorted(permissions),
            "project_ids": project_ids,
        }]

    def _revoke_remote(self, gitlab_token_id: str) -> bool:
        try:
            self._call("DELETE", f"/personal_access_tokens/{urllib.parse.quote(gitlab_token_id, safe='')}")
            return True
        except GitLabError as e:
            if e.code == 404:
                return False
            raise

    def issue_pat(self, token_id: str) -> dict:
        meta = self.tokens.get(token_id)
        if meta.get("revoked_at"):
            raise self.identity_mod.IdentityError(409, "token revoked")
        if _parse_iso(meta["expires_at"]) <= int(self.clock()):
            raise self.identity_mod.IdentityError(409, "token expired")
        if meta.get("gitlab_token_id"):
            raise self.identity_mod.IdentityError(409, "gitlab token already issued")
        spec = self.roles.get(meta["role"])
        if spec is None:
            raise self.identity_mod.IdentityError(409, "role not found")
        bot = self.ensure_bot(meta["role"])
        now = int(self.clock())
        expires_epoch = min(_parse_iso(meta["expires_at"]), now + PAT_MAX_DAYS * 86400)
        expires_at = _utc_date(max(expires_epoch, now))
        payload = {
            "name": f"forge-{token_id}",
            "description": f"forge session {meta['session']}"[:255],
            "expires_at": expires_at,
            "granular_scopes": self._granular_scopes(meta),
        }
        created = self._call("POST", f"/users/{bot['id']}/personal_access_tokens", payload)
        raw = created.get("token") if isinstance(created, dict) else None
        gid = created.get("id") if isinstance(created, dict) else None
        if not isinstance(raw, str) or not raw or not isinstance(gid, (int, str)):
            raise GitLabError(502, "bad personal access token response")
        gid = str(gid)
        try:
            self.tokens.set_gitlab_token_id(token_id, gid)
        except self.identity_mod.IdentityError:
            self._revoke_remote(gid)
            raise
        except Exception:
            self._revoke_remote(gid)
            raise
        try:
            self._audit("gitlab.pat_issued", bot=spec.username, session=meta["session"],
                        project=meta["projects"][0], outcome="issued")
        except Exception as e:  # noqa: BLE001 — аудит fail-closed: PAT не должен утечь без записи
            print(f"forge gitlab: audit failed, revoking PAT: {e!r}", file=sys.stderr)
            try:
                self._revoke_remote(gid)
                self.tokens.clear_gitlab_token_id(token_id, gid)
            except Exception as cleanup:  # noqa: BLE001
                print(f"forge gitlab: PAT rollback failed: {cleanup!r}", file=sys.stderr)
            raise self.identity_mod.IdentityError(503, "audit unavailable")
        return {
            "ok": True,
            "token": raw,
            "gitlab_token_id": gid,
            "expires_at": expires_at,
            "bot": spec.username,
            "role": meta["role"],
            "session": meta["session"],
            "projects": meta["projects"],
        }

    def revoke_pat(self, token_id: str) -> dict:
        meta = self.tokens.get(token_id)
        gid = meta.get("gitlab_token_id")
        if not gid:
            return {"ok": True, "revoked": False, "gitlab_token_id": None}
        revoked = self._revoke_remote(gid)
        if revoked:
            spec = self.roles.get(meta["role"])
            fields = {"session": meta["session"], "outcome": "revoked"}
            if spec is not None:
                fields["bot"] = spec.username
            self._audit("gitlab.pat_revoked", **fields)
        return {"ok": True, "revoked": revoked, "gitlab_token_id": gid}

    def credential(self, token: str) -> dict:
        meta = self.tokens.validate(token)
        if meta.get("gitlab_token_id"):
            raise self.identity_mod.IdentityError(409, "gitlab token already issued")
        return self.issue_pat(meta["id"])

    def _list_hooks(self, project_id: int) -> list[dict]:
        hooks: list[dict] = []
        for page in range(1, MAX_HOOK_PAGES + 1):
            batch = self._call("GET", f"/projects/{project_id}/hooks",
                               params={"per_page": 100, "page": page})
            if not isinstance(batch, list):
                raise GitLabError(502, "bad hooks response")
            hooks.extend(item for item in batch if isinstance(item, dict))
            if len(batch) < 100:
                break
        return hooks

    def sync_webhooks(self) -> list[dict]:
        if not isinstance(self.webhook_url, str) or not (self.webhook_url.startswith("http://")
                                                         or self.webhook_url.startswith("https://")):
            raise ValueError("webhook_url must be http(s)")
        projects = sorted({project for spec in self.roles.values() for project in spec.projects})
        results = []
        for project in projects:
            project_id = self._project_id(project)
            payload = {
                "url": self.webhook_url,
                "push_events": True,
                "issues_events": True,
                "merge_requests_events": True,
                "note_events": True,
                "pipeline_events": True,
                "tag_push_events": False,
                "job_events": False,
                "enable_ssl_verification": True,
            }
            if self.webhook_secret:
                payload["token"] = self.webhook_secret
            existing = next((hook for hook in self._list_hooks(project_id)
                             if hook.get("url") == self.webhook_url), None)
            if existing is not None and existing.get("id") is not None:
                hook = self._call("PUT", f"/projects/{project_id}/hooks/{existing['id']}", payload)
                outcome = "updated"
            else:
                hook = self._call("POST", f"/projects/{project_id}/hooks", payload)
                outcome = "created"
            if not isinstance(hook, dict) or hook.get("id") is None:
                raise GitLabError(502, "bad hook response")
            self._audit("gitlab.webhooks_synced", project=project, outcome=outcome)
            results.append({"project": project, "hook_id": hook["id"], "outcome": outcome})
        return results

    def _jobs_minutes(self, project_id: int, now: int) -> float:
        day_start, day_end = _day_bounds(now)
        minutes = 0.0
        for page in range(1, MAX_JOB_PAGES + 1):
            batch = self._call("GET", f"/projects/{project_id}/jobs",
                               params={"per_page": 100, "page": page})
            if not isinstance(batch, list):
                raise GitLabError(502, "bad jobs response")
            for job in batch:
                if not isinstance(job, dict):
                    continue
                finished = job.get("finished_at")
                duration = job.get("duration")
                if not isinstance(finished, str) or isinstance(duration, bool) \
                        or not isinstance(duration, (int, float)) or duration < 0:
                    continue
                try:
                    finished_at = _parse_iso(finished)
                except ValueError:
                    continue
                if day_start <= finished_at < day_end:
                    minutes += float(duration) / 60.0
            if len(batch) < 100:
                break
        return round(minutes, 4)

    def sync_ci_minutes(self, project: str | None = None) -> list[dict]:
        if self.quota is None:
            raise ValueError("quota_rules_path is required for CI sync")
        if project is not None:
            if not isinstance(project, str) or "/" not in project:
                raise ValueError("project must be 'group/project'")
            projects = [project]
        else:
            projects = sorted({p for spec in self.roles.values() for p in spec.projects})
        now = int(self.clock())
        results = []
        for name in projects:
            project_id = self._project_id(name)
            minutes = self._jobs_minutes(project_id, now)
            before = self.quota.ci_status(name, now=now)["used"]
            changed = abs(before - minutes) > 1e-6
            if changed:
                self.quota.ci_set(name, minutes, now=now)
                self._audit("gitlab.ci_synced", project=name, outcome="synced")
            results.append({"project": name, "minutes": minutes, "used": minutes, "changed": changed})
        return results


def make_handler(adapter: GitLabAdapter, admin_token: str = ""):
    class Handler(BaseHTTPRequestHandler):
        timeout = 10

        def _json(self, code: int, body: dict, close: bool = False) -> None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            if close:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            self.wfile.write(data)

        def _bearer(self):
            got = self.headers.get("Authorization", "")
            prefix = "Bearer "
            if not isinstance(got, str) or not got.startswith(prefix):
                return None
            return got[len(prefix):].strip() or None

        def _admin(self) -> None:
            if not admin_token:
                raise adapter.identity_mod.IdentityError(401, "mutations need FORGE_IDENTITY_ADMIN_TOKEN")
            got = self._bearer()
            if got is None or not hmac.compare_digest(got.encode("utf-8"), admin_token.encode("utf-8")):
                raise adapter.identity_mod.IdentityError(401, "admin token required")

        def _drain_body(self) -> None:
            raw_length = self.headers.get("Content-Length", "0")
            try:
                length = int(raw_length)
            except ValueError:
                raise adapter.identity_mod.IdentityError(400, "bad Content-Length")
            if length < 0 or length > MAX_BODY:
                raise adapter.identity_mod.IdentityError(413, "body too large")
            if length:
                self.rfile.read(length)

        def _parts(self):
            return [p for p in self.path.split("?", 1)[0].split("/") if p]

        def _dispatch(self, fn) -> None:
            try:
                fn()
            except adapter.identity_mod.IdentityError as e:
                self._json(e.code, {"ok": False, "error": e.error}, close=e.code == 413)
            except GitLabError as e:
                print(f"forge gitlab: upstream error: {e.code}", file=sys.stderr)
                self._json(502, {"ok": False, "error": "gitlab upstream error"})
            except sqlite3.OperationalError as e:
                print(f"forge gitlab: database error: {e}", file=sys.stderr)
                self._json(503, {"ok": False, "error": "database busy, retry"})
            except Exception as e:  # noqa: BLE001 — клиент получает JSON, не обрыв
                print(f"forge gitlab: internal error: {e!r}", file=sys.stderr)
                self._json(500, {"ok": False, "error": "internal error"})

        def _get(self) -> None:
            if self._parts() == ["health"]:
                self._json(200, {"ok": True, "gitlab": True})
            else:
                raise adapter.identity_mod.IdentityError(404, "not found")

        def _post(self) -> None:
            parts = self._parts()
            if parts == ["credentials"]:
                token = self._bearer()
                if token is None:
                    raise adapter.identity_mod.IdentityError(401, "bearer token required")
                self._drain_body()
                result = adapter.credential(token)
                self._json(200, result)
                return
            if len(parts) == 3 and parts[0] == "tokens" and parts[2] == "revoke-pat":
                self._admin()
                self._drain_body()
                self._json(200, adapter.revoke_pat(parts[1]))
                return
            raise adapter.identity_mod.IdentityError(404, "not found")

        def do_GET(self):  # noqa: N802
            self._dispatch(self._get)

        def do_POST(self):  # noqa: N802
            self._dispatch(self._post)

        def _not_allowed(self) -> None:
            self._json(405, {"ok": False, "error": "method not allowed"})

        do_PUT = do_DELETE = do_PATCH = do_OPTIONS = _not_allowed

        def log_message(self, *args):
            pass

    return Handler


class ForgeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16


def make_server(host: str, port: int, adapter: GitLabAdapter,
                admin_token: str = "") -> ThreadingHTTPServer:
    return ForgeHTTPServer((host, port), make_handler(adapter, admin_token))


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge gitlab adapter: боты, PAT-сессии, вебхуки, CI-минуты")
    p.add_argument("--state", default=os.environ.get("FORGE_STATE_DIR", "state"))
    p.add_argument("--roles", default=os.environ.get("FORGE_ROLES", "roles.json"))
    p.add_argument("--gitlab-url", default=os.environ.get("FORGE_GITLAB_URL", "http://localhost:8929"))
    p.add_argument("--permissions", default=os.environ.get("FORGE_GITLAB_PERMISSIONS") or None)
    p.add_argument("--quota-rules", default=os.environ.get("FORGE_QUOTA_RULES") or None)
    p.add_argument("--webhook-url", default=os.environ.get("FORGE_GATE_WEBHOOK_URL", ""))
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=int(os.environ.get("FORGE_GITLAB_PORT", "8087")))
    p.add_argument("--timeout", type=float, default=10)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("bots")
    sub.add_parser("webhooks")
    ci = sub.add_parser("ci-sync")
    ci.add_argument("--project")
    pi = sub.add_parser("pat-issue")
    pi.add_argument("--token-id", required=True)
    pr = sub.add_parser("pat-revoke")
    pr.add_argument("--token-id", required=True)
    sub.add_parser("serve")
    args = p.parse_args(argv)

    admin_token = os.environ.get("FORGE_GITLAB_ADMIN_TOKEN", "")
    if not admin_token:
        print("forge gitlab: FORGE_GITLAB_ADMIN_TOKEN is required", file=sys.stderr)
        return 2
    webhook_secret = os.environ.get("FORGE_WEBHOOK_SECRET", "")
    try:
        adapter = GitLabAdapter(
            args.state, args.roles, args.gitlab_url, admin_token, timeout=args.timeout,
            permissions_path=args.permissions, webhook_url=args.webhook_url,
            webhook_secret=webhook_secret, quota_rules_path=args.quota_rules,
        )
        if args.cmd == "bots":
            print(json.dumps(adapter.ensure_bots(), ensure_ascii=False))
        elif args.cmd == "webhooks":
            print(json.dumps(adapter.sync_webhooks(), ensure_ascii=False))
        elif args.cmd == "ci-sync":
            print(json.dumps(adapter.sync_ci_minutes(args.project), ensure_ascii=False))
        elif args.cmd == "pat-issue":
            print(json.dumps(adapter.issue_pat(args.token_id), ensure_ascii=False))
        elif args.cmd == "pat-revoke":
            print(json.dumps(adapter.revoke_pat(args.token_id), ensure_ascii=False))
        else:
            identity_admin = os.environ.get("FORGE_IDENTITY_ADMIN_TOKEN", "")
            if not identity_admin:
                print("forge gitlab: FORGE_IDENTITY_ADMIN_TOKEN is unset — revoke-pat is closed",
                      file=sys.stderr)
            server = make_server(args.host, args.port, adapter, identity_admin)
            print(f"forge gitlab: http://{args.host}:{args.port} (state {args.state})", file=sys.stderr)
            server.serve_forever()
    except Exception as e:  # noqa: BLE001 — CLI: без трассировки и без секретов
        code = getattr(e, "code", None)
        if code is not None and hasattr(e, "error"):
            print(json.dumps({"ok": False, "error": e.error}, ensure_ascii=False))
        else:
            print(f"forge gitlab: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
