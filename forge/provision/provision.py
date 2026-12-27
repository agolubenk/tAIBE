#!/usr/bin/env python3
"""forge provision — боты, токены, проект и вебхук GitLab для Forge (P1).

Запуск (из окружения облачного стенда):
  FORGE_GITLAB_URL=http://localhost:8929 GITLAB_TOKEN=<root PAT> \
  python3 forge/provision/provision.py --hook-url http://host.docker.internal:8088/webhook --hook-secret test-secret

Что делает:
  1. Включает вебхуки на локальную сеть (allow_local_requests_from_web_hooks_and_services).
  2. Заводит бот-аккаунты: forge-executor, forge-reviewer, forge-triage, forge-ci (если их нет).
  3. Выдаёт каждому personal access token (показывается один раз — печатается в конце).
  4. Создаёт проект forge-smoke (если его нет) и добавляет ботов участниками.
  5. Ставит вебхук проекта на --hook-url с --hook-secret (push, issues, MR, note).
Токены в git не пишутся.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

BOTS = (
    ("forge-executor", "Forge Executor", 30),
    ("forge-reviewer", "Forge Reviewer", 20),
    ("forge-triage", "Forge Triage", 20),
    ("forge-ci", "Forge CI", 30),
)


class Api:
    def __init__(self, base: str, token: str):
        self.base = base.rstrip("/")
        self.token = token

    def call(self, method: str, path: str, body: dict | None = None) -> dict | list:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers={"PRIVATE-TOKEN": self.token, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                raw = r.read().decode()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            detail = e.read().decode()[:400]
            raise RuntimeError(f"{method} {path} -> {e.code}: {detail}") from e


def find_user(api: Api, username: str) -> dict | None:
    q = urllib.parse.quote(username)
    users = api.call("GET", f"/api/v4/users?username={q}")
    return users[0] if users else None


def ensure_bot(api: Api, username: str, name: str, access_level: int, project_id: int) -> dict:
    user = find_user(api, username)
    if not user:
        user = api.call("POST", "/api/v4/users", {
            "username": username, "name": name, "email": f"{username}@forge.local",
            "force_random_password": True, "skip_confirmation": True, "can_create_group": False,
        })
    member = None
    try:
        api.call("POST", f"/api/v4/projects/{project_id}/members", {"user_id": user["id"], "access_level": access_level})
        member = "added"
    except RuntimeError as e:
        member = "exists" if "already" in str(e).lower() or "409" in str(e) else f"error: {e}"
    token = api.call("POST", f"/api/v4/users/{user['id']}/personal_access_tokens", {
        "name": f"forge-{username}", "scopes": ["api", "write_repository"],
        "expires_at": (datetime.date.today() + datetime.timedelta(days=300)).isoformat(),
    })
    return {"id": user["id"], "username": username, "member": member, "token": token.get("token", "")}


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="forge provision: боты, токены, проект, вебхук GitLab")
    p.add_argument("--url", default=os.environ.get("FORGE_GITLAB_URL", "http://localhost:8929"))
    p.add_argument("--token", default=os.environ.get("GITLAB_TOKEN", ""))
    p.add_argument("--project", default="forge-smoke")
    p.add_argument("--hook-url", default="")
    p.add_argument("--hook-secret", default="")
    p.add_argument("--hooks-on-local", action="store_true", default=True)
    args = p.parse_args(argv)
    if not args.token:
        print("нужен GITLAB_TOKEN (root PAT)", file=sys.stderr)
        return 2
    api = Api(args.url, args.token)

    if args.hooks_on_local:
        api.call("PUT", "/api/v4/application/settings",
                 {"allow_local_requests_from_web_hooks_and_services": True})

    projects = api.call("GET", f"/api/v4/projects?search={urllib.parse.quote(args.project)}")
    project = next((x for x in projects if x["name"] == args.project), None)
    if not project:
        project = api.call("POST", "/api/v4/projects", {"name": args.project, "visibility": "private",
                                                         "initialize_with_readme": True})
    pid = project["id"]

    bots = {username: ensure_bot(api, username, name, level, pid) for username, name, level in BOTS}

    hook = None
    if args.hook_url:
        hooks = api.call("GET", f"/api/v4/projects/{pid}/hooks")
        existing = next((h for h in hooks if h.get("url") == args.hook_url), None)
        hook = existing or api.call("POST", f"/api/v4/projects/{pid}/hooks", {
            "url": args.hook_url, "token": args.hook_secret,
            "push_events": True, "issues_events": True, "merge_requests_events": True, "note_events": True,
        })

    print(json.dumps({"project_id": pid, "project": project.get("path_with_namespace"),
                      "bots": bots, "webhook": {"id": hook.get("id"), "url": hook.get("url")} if hook else None},
                     ensure_ascii=False, indent=1))
    print("токены показаны один раз — сохранить в менеджер секретов, в git не писать", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
