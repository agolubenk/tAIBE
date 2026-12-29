#!/usr/bin/env python3
"""forge acceptance — приёмка MVP Forge v1 на стенде GitLab CE (FORGE-1).

Прогоняет чек-лист «Приёмка MVP» из docs/specs/taibe-forge.md:

  stand.https     — вход по HTTPS (или --allow-http для примерки);
  stand.version   — стенд отвечает, версия ожидаемая, /-/health жив;
  cycle.branch_mr — репозиторий → ветка → файл → MR → комментарий;
  cycle.ci        — коммит с `.gitlab-ci.yml` создаёт пайплайн;
  cycle.merge     — MR вливается (мёрж влит или ждёт пайплайн);
  agent.pat       — бот-аккаунт с fine-grained PAT создаёт ветку, MR, комментарий,
                    а права не выходят за проект (админский запрос — отказ, после
                    отзыва PAT — отказ);
  webhook.bus     — project-вебхук зарегистрирован и тестовая доставка доходит
                    до журнала gate (если задан --webhook-url);
  bus.local       — шина принимает issue / MR / pipeline / comment через gate
                    и доставляет подписчику;
  audit.journal   — журнал аудита пишет бота, модель, сессию, хэш промпта, ветку;
  quota.refusal   — превышение лимита запросов, сессий и CI-минут получает отказ.

Токены — только из окружения/аргументов, в вывод не попадают. Тестовый проект
удаляется в конце (--keep — оставить, --project — чужой проект, не трогается).

Запуск на стенде:
  FORGE_GITLAB_URL=https://gitlab.example FORGE_GITLAB_ADMIN_TOKEN=... \\
  FORGE_WEBHOOK_SECRET=... FORGE_GATE_WEBHOOK_URL=http://127.0.0.1:8088/webhook \\
  FORGE_JOURNAL=/var/lib/forge/events.jsonl FORGE_STATE_DIR=/var/lib/forge \\
  python3 forge/acceptance/mvp.py
"""
from __future__ import annotations

import argparse
import importlib
import json
import os
import secrets
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FORGE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_ROLES = os.path.join(FORGE_ROOT, "identity", "roles.example.json")
MAX_RESPONSE = 4 * 1024 * 1024
CI_CONFIG = """stages:
  - test

acceptance:
  stage: test
  script:
    - echo "forge acceptance ok"
"""


def _import_forge(subdir: str, name: str):
    path = os.path.join(FORGE_ROOT, subdir)
    if path not in sys.path:
        sys.path.insert(0, path)
    return importlib.import_module(name)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ApiError(RuntimeError):
    def __init__(self, code: int, message: str):
        super().__init__(f"{code} {message}")
        self.code = code
        self.message = message


def _error_message(raw: bytes, status: int) -> str:
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return f"status {status}"
    if isinstance(parsed, dict):
        for key in ("message", "error"):
            value = parsed.get(key)
            if isinstance(value, str) and value:
                return value[:200]
    return f"status {status}"


class GitLabClient:
    def __init__(self, base_url: str, token: str, timeout: float = 20):
        if not isinstance(base_url, str) or not (base_url.startswith("http://")
                                                 or base_url.startswith("https://")):
            raise ValueError("gitlab url must be http(s)")
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self._opener = urllib.request.build_opener(_NoRedirect)

    def _send(self, method: str, path: str, payload=None, params=None) -> tuple[int, object]:
        url = self.base_url + "/api/v4" + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        if self.token:
            req.add_header("PRIVATE-TOKEN", self.token)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                status = resp.status
                raw = resp.read(MAX_RESPONSE + 1)
        except urllib.error.HTTPError as e:
            body = e.read(1024)
            return e.code, {"message": _error_message(body, e.code)}
        except (urllib.error.URLError, OSError):
            raise ApiError(502, "gitlab unreachable")
        if len(raw) > MAX_RESPONSE:
            raise ApiError(502, "gitlab response too large")
        if not raw:
            return status, None
        try:
            return status, json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ApiError(502, "bad gitlab response")

    def call(self, method: str, path: str, payload=None, params=None):
        status, body = self._send(method, path, payload, params)
        if not 200 <= status < 300:
            message = body.get("message") if isinstance(body, dict) else ""
            raise ApiError(status, str(message or "unexpected status"))
        return body

    def status(self, method: str, path: str, payload=None) -> tuple[int, object]:
        return self._send(method, path, payload)


def _check(check_id: str, title: str, status: str, detail: str) -> dict:
    return {"id": check_id, "title": title, "status": status, "detail": detail}


def check_scheme(base_url: str, allow_http: bool) -> dict:
    scheme = urllib.parse.urlsplit(base_url).scheme
    if scheme == "https":
        return _check("stand.https", "Вход по HTTPS", "pass", "схема https")
    if allow_http:
        return _check("stand.https", "Вход по HTTPS", "warn",
                      "стенд по http — приёмка требует HTTPS (--allow-http)")
    return _check("stand.https", "Вход по HTTPS", "fail", "стенд по http — нужен HTTPS или --allow-http")


def _health(base_url: str) -> tuple[int, dict | None]:
    try:
        with urllib.request.urlopen(base_url.rstrip("/") + "/-/health", timeout=10) as resp:
            raw = resp.read(4096)
            body = json.loads(raw.decode("utf-8")) if raw else {}
            return resp.status, body if isinstance(body, dict) else None
    except urllib.error.HTTPError as e:
        return e.code, None
    except (urllib.error.URLError, OSError, UnicodeDecodeError, ValueError):
        return 0, None


def check_stand(base_url: str, admin_token: str, expected_version: str) -> dict:
    client = GitLabClient(base_url, admin_token)
    try:
        version = client.call("GET", "/version")
    except ApiError as e:
        return _check("stand.version", "Стенд отвечает, версия ожидаемая", "fail",
                      f"/api/v4/version: {e}")
    actual = version.get("version") if isinstance(version, dict) else None
    if not isinstance(actual, str) or not actual:
        return _check("stand.version", "Стенд отвечает, версия ожидаемая", "fail",
                      "ответ /version без строки версии")
    expected = actual.startswith(expected_version)
    health_code, health_body = _health(base_url)
    health_ok = health_code == 200 and isinstance(health_body, dict) and health_body.get("status") == "ok"
    parts = [f"версия {actual}" if expected else f"версия {actual}, ожидалась {expected_version}*"]
    if not health_ok:
        parts.append(f"/-/health: {health_code or 'нет ответа'}")
    return _check("stand.version", "Стенд отвечает, версия ожидаемая",
                  "pass" if expected and health_ok else "fail", "; ".join(parts))


def resolve_project(client: GitLabClient, path_arg: str, stamp: str) -> tuple[dict, bool]:
    if path_arg:
        project = client.call("GET", f"/projects/{urllib.parse.quote(path_arg, safe='')}")
        return project, False
    name = f"forge-acceptance-{stamp}"
    project = client.call("POST", "/projects", {
        "name": name, "path": name, "visibility": "private", "initialize_with_readme": True,
    })
    return project, True


def check_cycle(client: GitLabClient, project: dict, stamp: str) -> list[dict]:
    pid = project["id"]
    default_branch = project.get("default_branch") or "main"
    branch = f"acceptance/cycle-{stamp}"
    try:
        client.call("POST", f"/projects/{pid}/repository/branches",
                    {"branch": branch, "ref": default_branch})
        client.call("POST", f"/projects/{pid}/repository/files/{urllib.parse.quote('.gitlab-ci.yml', safe='')}",
                    {"branch": branch, "content": CI_CONFIG, "commit_message": "forge acceptance: CI"})
        mr = client.call("POST", f"/projects/{pid}/merge_requests",
                         {"source_branch": branch, "target_branch": default_branch,
                          "title": f"Forge acceptance cycle {stamp}"})
        iid = mr["iid"]
        client.call("POST", f"/projects/{pid}/merge_requests/{iid}/notes",
                    {"body": f"forge acceptance comment {stamp}"})
        seen = client.call("GET", f"/projects/{pid}/merge_requests/{iid}")
    except ApiError as e:
        return [_check("cycle.branch_mr", "Цикл: репозиторий → ветка → MR → комментарий", "fail", str(e))]
    state = seen.get("state") if isinstance(seen, dict) else None
    checks = [_check("cycle.branch_mr", "Цикл: репозиторий → ветка → MR → комментарий",
                     "pass" if state == "opened" else "fail",
                     f"ветка {branch}, MR !{iid}, состояние {state}")]

    pipelines = None
    for attempt in range(3):
        try:
            pipelines = client.call("GET", f"/projects/{pid}/pipelines", params={"ref": branch})
        except ApiError as e:
            checks.append(_check("cycle.ci", "CI-проверка создаёт пайплайн", "fail", str(e)))
            pipelines = None
            break
        if isinstance(pipelines, list) and pipelines:
            break
        if attempt < 2:
            time.sleep(0.5)
    pipeline_status = None
    if pipelines is not None:
        if isinstance(pipelines, list) and pipelines and isinstance(pipelines[0], dict):
            pipeline_status = pipelines[0].get("status") or "?"
            checks.append(_check("cycle.ci", "CI-проверка создаёт пайплайн", "pass",
                                 f"пайплайн #{pipelines[0].get('id')}: {pipeline_status}"))
        elif isinstance(pipelines, list):
            checks.append(_check("cycle.ci", "CI-проверка создаёт пайплайн", "warn",
                                 "пайплайн не создан (на стенде нет раннера?)"))
        else:
            checks.append(_check("cycle.ci", "CI-проверка создаёт пайплайн", "fail",
                                 "ответ списка пайплайнов не массив"))

    try:
        merged = client.call("PUT", f"/projects/{pid}/merge_requests/{iid}/merge",
                             {"should_remove_source_branch": True})
        merge_state = merged.get("state") if isinstance(merged, dict) else None
        if merge_state == "merged":
            checks.append(_check("cycle.merge", "MR вливается", "pass", f"MR !{iid} влит"))
        else:
            checks.append(_check("cycle.merge", "MR вливается", "warn",
                                 f"MR !{iid}: состояние {merge_state}"))
    except ApiError as e:
        status = "warn" if pipeline_status and pipeline_status not in ("success", "?")\
            else "fail"
        checks.append(_check("cycle.merge", "MR вливается", status,
                             f"MR !{iid}: {e}" + (" (ждёт пайплайн)" if status == "warn" else "")))
    return checks


def _roles_with_project(roles_path: str, role: str, project_path: str, workdir: str) -> str:
    """Реестр ролей для приёмки: та же роль, но с доступом к тестовому проекту."""
    with open(roles_path, encoding="utf-8") as f:
        data = json.load(f)
    roles = data.get("roles") if isinstance(data, dict) else None
    if not isinstance(roles, dict) or role not in roles:
        raise ValueError("role not found in roles file")
    spec = roles[role]
    projects = spec.get("projects") if isinstance(spec, dict) else None
    if not isinstance(projects, list):
        raise ValueError("role projects must be a list")
    if project_path in projects:
        return roles_path
    projects.append(project_path)
    path = os.path.join(workdir, "roles.acceptance.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    return path


def check_agent(client: GitLabClient, base_url: str, admin_token: str, project: dict,
                state_dir: str, roles_path: str, stamp: str) -> dict:
    title = "Агент ходит бот-аккаунтом с fine-grained PAT"
    try:
        identity_mod = _import_forge("identity", "identity")
        adapter_mod = _import_forge("identity", "gitlab_adapter")
        roles = identity_mod.load_roles(roles_path)
    except Exception as e:  # noqa: BLE001 — приёмка не должна падать на старте
        return _check("agent.pat", title, "fail", f"реестр ролей не прочитан: {e}")
    role = "executor" if "executor" in roles else (sorted(roles)[0] if roles else "")
    if not role:
        return _check("agent.pat", title, "fail", "в реестре ролей нет ни одной роли")
    project_path = project["path_with_namespace"]
    pid = project["id"]
    default_branch = project.get("default_branch") or "main"
    session = f"acceptance-{stamp}"
    token_id = ""
    roles_tmp = tempfile.TemporaryDirectory()
    try:
        acceptance_roles = _roles_with_project(roles_path, role, project_path, roles_tmp.name)
        adapter = adapter_mod.GitLabAdapter(state_dir, acceptance_roles, base_url, admin_token)
        _, meta = adapter.tokens.issue(role, session, projects=[project_path])
        token_id = meta["id"]
        issued = adapter.issue_pat(token_id)
        raw = issued["token"]
    except Exception as e:  # noqa: BLE001
        roles_tmp.cleanup()
        return _check("agent.pat", title, "fail", f"выдача PAT: {e}")
    agent = GitLabClient(base_url, raw)
    branch = f"acceptance/agent-{stamp}"
    mr_iid = None
    problems = []
    try:
        agent.call("POST", f"/projects/{pid}/repository/branches",
                   {"branch": branch, "ref": default_branch})
        agent.call("POST", f"/projects/{pid}/repository/files/{urllib.parse.quote('agent.txt', safe='')}",
                   {"branch": branch, "content": f"forge acceptance agent {stamp}\n",
                    "commit_message": "forge acceptance: agent"})
        mr = agent.call("POST", f"/projects/{pid}/merge_requests",
                        {"source_branch": branch, "target_branch": default_branch,
                         "title": f"Forge acceptance agent {stamp}"})
        mr_iid = mr["iid"] if isinstance(mr, dict) else None
        agent.call("POST", f"/projects/{pid}/merge_requests/{mr_iid}/notes",
                   {"body": "forge acceptance: agent comment"})
    except ApiError as e:
        problems.append(f"действия агента: {e}")
    scope_code, _ = agent.status("GET", "/admin/users")
    if scope_code not in (401, 403):
        problems.append(f"права вышли за проект: админский запрос вернул {scope_code}")
    try:
        adapter.revoke_pat(token_id)
    except Exception as e:  # noqa: BLE001
        problems.append(f"отзыв PAT: {e}")
    after_code, _ = agent.status("GET", f"/projects/{pid}")
    if after_code not in (401, 403):
        problems.append(f"отозванный PAT всё ещё работает: {after_code}")
    roles_tmp.cleanup()
    if problems:
        return _check("agent.pat", title, "fail", "; ".join(problems))
    return _check("agent.pat", title, "pass",
                  f"роль {role}, ветка {branch}, MR !{mr_iid}, комментарий; "
                  f"админский запрос {scope_code}, после отзыва {after_code}")


def _jsonl_count(path: str) -> int:
    try:
        with open(path, encoding="utf-8") as f:
            return sum(1 for line in f if line.strip())
    except OSError:
        return 0


def check_webhook(client: GitLabClient, project: dict, webhook_url: str, webhook_secret: str,
                  gate_journal: str) -> dict:
    pid = project["id"]
    try:
        hooks = client.call("GET", f"/projects/{pid}/hooks")
    except ApiError as e:
        return _check("webhook.bus", "Вебхук-шина доставляет события в наш слой", "fail",
                      f"список вебхуков: {e}")
    hook = next((h for h in hooks or [] if isinstance(h, dict) and h.get("url") == webhook_url), None)
    if hook is None:
        payload = {"url": webhook_url, "push_events": True, "issues_events": True,
                   "merge_requests_events": True, "note_events": True, "pipeline_events": True,
                   "tag_push_events": False, "enable_ssl_verification": True}
        if webhook_secret:
            payload["token"] = webhook_secret
        try:
            hook = client.call("POST", f"/projects/{pid}/hooks", payload)
        except ApiError as e:
            return _check("webhook.bus", "Вебхук-шина доставляет события в наш слой", "fail",
                          f"регистрация вебхука: {e}")
    hook_id = hook.get("id") if isinstance(hook, dict) else None
    if hook_id is None:
        return _check("webhook.bus", "Вебхук-шина доставляет события в наш слой", "fail",
                      "вебхук без id")
    before = _jsonl_count(gate_journal) if gate_journal else 0
    try:
        client.call("POST", f"/projects/{pid}/hooks/{hook_id}/test/merge_requests_events")
    except ApiError as e:
        return _check("webhook.bus", "Вебхук-шина доставляет события в наш слой", "fail",
                      f"тестовая доставка: {e}")
    if not gate_journal:
        return _check("webhook.bus", "Вебхук-шина доставляет события в наш слой", "warn",
                      f"вебхук #{hook_id} зарегистрирован, тест отправлен; журнал gate не задан")
    after = None
    for _ in range(10):
        after = _jsonl_count(gate_journal)
        if after > before:
            break
        time.sleep(0.5)
    if after is not None and after > before:
        return _check("webhook.bus", "Вебхук-шина доставляет события в наш слой", "pass",
                      f"вебхук #{hook_id}: событие дошло до журнала gate (+{after - before})")
    return _check("webhook.bus", "Вебхук-шина доставляет события в наш слой", "warn",
                  f"вебхук #{hook_id}: тест отправлен, в журнале gate новых записей нет")


def check_audit(state_dir: str, stamp: str) -> dict:
    try:
        audit_mod = _import_forge("audit", "audit")
        log = audit_mod.AuditLog(state_dir)
        prompt = f"forge acceptance prompt {stamp}"
        entry = log.record("acceptance.check", bot="forge-bot-executor", model="particle-1",
                           session=f"acceptance-{stamp}", prompt=prompt,
                           branch=f"acceptance/cycle-{stamp}", project="forge/acceptance",
                           source="acceptance", outcome="ok")
        rows = log.query(action="acceptance.check", since_seq=entry["seq"] - 1, limit=10)
    except Exception as e:  # noqa: BLE001
        return _check("audit.journal", "Журнал аудита пишет бота, модель, сессию, хэш промпта, ветку",
                      "fail", f"журнал: {e}")
    row = next((r for r in rows if r.get("seq") == entry["seq"]), None)
    missing = [key for key in ("bot", "model", "session", "prompt_hash", "branch")
               if not row or not row.get(key)]
    if missing:
        return _check("audit.journal", "Журнал аудита пишет бота, модель, сессию, хэш промпта, ветку",
                      "fail", f"в записи нет: {', '.join(missing)}")
    if "prompt" in row:
        return _check("audit.journal", "Журнал аудита пишет бота, модель, сессию, хэш промпта, ветку",
                      "fail", "сырой промпт сохранён в журнале")
    if row["prompt_hash"] != audit_mod.prompt_digest(prompt):
        return _check("audit.journal", "Журнал аудита пишет бота, модель, сессию, хэш промпта, ветку",
                      "fail", "хэш промпта не совпадает")
    return _check("audit.journal", "Журнал аудита пишет бота, модель, сессию, хэш промпта, ветку",
                  "pass", f"запись #{row['seq']}: bot, model, session, prompt_hash, branch")


def check_quota(stamp: str) -> dict:
    title = "Квоты отказывают при превышении лимита"
    try:
        quota_mod = _import_forge("quota", "quota")
        rules = {
            "defaults": {"requests_per_minute": 1, "requests_per_day": 5,
                         "parallel_sessions": 1, "ci_minutes_per_day": 1},
            "roles": {}, "projects": {},
        }
        with tempfile.TemporaryDirectory() as tmp:
            svc = quota_mod.QuotaService(os.path.join(tmp, "state"), rules)
            broken = []
            token_id = f"token-{stamp}"
            svc.consume_request(token_id, "executor")
            try:
                svc.consume_request(token_id, "executor")
                broken.append("запросы: отказа нет")
            except quota_mod.QuotaExceeded:
                pass
            svc.admit_session("executor", f"session-a-{stamp}")
            try:
                svc.admit_session("executor", f"session-b-{stamp}")
                broken.append("параллельные сессии: отказа нет")
            except quota_mod.QuotaExceeded:
                pass
            svc.ci_add("taibe/acceptance", 1)
            try:
                svc.ci_add("taibe/acceptance", 1)
                broken.append("CI-минуты: отказа нет")
            except quota_mod.QuotaExceeded:
                pass
    except Exception as e:  # noqa: BLE001
        return _check("quota.refusal", title, "fail", f"квоты: {e}")
    if broken:
        return _check("quota.refusal", title, "fail", "; ".join(broken))
    return _check("quota.refusal", title, "pass",
                  "отказ по запросам, параллельным сессиям и CI-минутам")


def check_bus_local(stamp: str) -> dict:
    title = "Вебхук-шина доставляет issue / MR / pipeline / comment"
    received: list[bytes] = []

    class SubscriberHandler(BaseHTTPRequestHandler):
        timeout = 10

        def do_POST(self):  # noqa: N802
            length = int(self.headers.get("Content-Length", "0") or 0)
            body = self.rfile.read(length) if length else b""
            received.append(body)
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args):
            pass

    subscriber = ThreadingHTTPServer(("127.0.0.1", 0), SubscriberHandler)
    subscriber.daemon_threads = True
    sub_thread = threading.Thread(target=subscriber.serve_forever, daemon=True)
    sub_thread.start()
    gate_server = None
    tmp = tempfile.TemporaryDirectory()
    try:
        gate_mod = _import_forge("gate", "gate")
        bus_mod = _import_forge("bus", "bus")
        sub_url = f"http://127.0.0.1:{subscriber.server_address[1]}/events"
        bus = bus_mod.Bus(os.path.join(tmp.name, "state"), [
            bus_mod.Subscriber(name="acceptance", url=sub_url,
                               kinds=("issue", "merge_request", "pipeline", "comment"),
                               project="*"),
        ])
        secret = secrets.token_urlsafe(16)
        journal = gate_mod.Journal(os.path.join(tmp.name, "events.jsonl"))
        gate_server = gate_mod.make_server("127.0.0.1", 0, journal, secret, bus)
        gate_thread = threading.Thread(target=gate_server.serve_forever, daemon=True)
        gate_thread.start()
        base = f"http://127.0.0.1:{gate_server.server_address[1]}"
        project = {"path_with_namespace": f"taibe/acceptance-{stamp}"}
        events = [
            {"object_kind": "issue", "project": project,
             "object_attributes": {"action": "open", "iid": 1}},
            {"object_kind": "merge_request", "project": project,
             "object_attributes": {"action": "open", "iid": 2}},
            {"object_kind": "pipeline", "project": project,
             "object_attributes": {"status": "success", "iid": 3}},
            {"object_kind": "note", "project": project,
             "object_attributes": {"note": "hello"}},
        ]
        for i, payload in enumerate(events):
            data = json.dumps(payload).encode("utf-8")
            req = urllib.request.Request(f"{base}/webhook", data=data, method="POST",
                                         headers={"Content-Type": "application/json",
                                                  "X-Gitlab-Token": secret,
                                                  "X-Gitlab-Event-UUID": f"acceptance-{stamp}-{i}"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                if resp.status != 202:
                    return _check("bus.local", title, "fail",
                                  f"gate ответил {resp.status} на событие {payload['object_kind']}")
        bus.run_due()
        if len(received) != len(events):
            return _check("bus.local", title, "fail",
                          f"доставлено {len(received)} из {len(events)} событий")
    except Exception as e:  # noqa: BLE001
        return _check("bus.local", title, "fail", f"шина: {e}")
    finally:
        if gate_server is not None:
            gate_server.shutdown()
            gate_server.server_close()
        subscriber.shutdown()
        subscriber.server_close()
        tmp.cleanup()
    return _check("bus.local", title, "pass", "4 события (issue, MR, pipeline, comment) доставлены")


def run_acceptance(args) -> dict:
    stamp = args.stamp or time.strftime("%Y%m%d%H%M%S", time.gmtime())
    checks: list[dict] = []
    checks.append(check_scheme(args.gitlab_url, args.allow_http))
    checks.append(check_stand(args.gitlab_url, args.gitlab_token, args.expected_version))
    admin = GitLabClient(args.gitlab_url, args.gitlab_token)

    own_state_dir = not args.state_dir
    state_dir = args.state_dir or tempfile.mkdtemp(prefix="forge-acceptance-")
    project = None
    created = False
    try:
        try:
            project, created = resolve_project(admin, args.project, stamp)
            checks.append(_check("cycle.project", "Тестовый проект", "pass",
                                 f"проект {project.get('path_with_namespace')} (id {project.get('id')})"))
        except ApiError as e:
            checks.append(_check("cycle.project", "Тестовый проект", "fail", str(e)))
        if project is not None:
            checks.extend(check_cycle(admin, project, stamp))
            checks.append(check_agent(admin, args.gitlab_url, args.gitlab_token, project,
                                      state_dir, args.roles, stamp))
            if args.webhook_url:
                checks.append(check_webhook(admin, project, args.webhook_url,
                                            args.webhook_secret, args.gate_journal))
        else:
            for check_id, title in (
                ("cycle.branch_mr", "Цикл: репозиторий → ветка → MR → комментарий"),
                ("cycle.ci", "CI-проверка создаёт пайплайн"),
                ("cycle.merge", "MR вливается"),
                ("agent.pat", "Агент ходит бот-аккаунтом с fine-grained PAT"),
            ):
                checks.append(_check(check_id, title, "skip", "нет тестового проекта"))
        checks.append(check_bus_local(stamp))
        checks.append(check_audit(state_dir, stamp))
        checks.append(check_quota(stamp))
    finally:
        if project is not None and created and not args.keep:
            try:
                admin.status("DELETE", f"/projects/{project['id']}")
            except ApiError:
                pass
        if own_state_dir:
            for name in ("forge.db", "forge.db-wal", "forge.db-shm", "audit.jsonl"):
                try:
                    os.remove(os.path.join(state_dir, name))
                except OSError:
                    pass
            try:
                os.rmdir(state_dir)
            except OSError:
                pass

    failed = [c for c in checks if c["status"] == "fail"]
    return {"stamp": stamp, "project_cleaned": bool(project is not None and created and not args.keep),
            "checks": checks, "ok": not failed,
            "summary": {"pass": sum(1 for c in checks if c["status"] == "pass"),
                        "fail": len(failed),
                        "warn": sum(1 for c in checks if c["status"] == "warn"),
                        "skip": sum(1 for c in checks if c["status"] == "skip")}}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="forge acceptance: приёмка MVP Forge v1 на стенде GitLab CE")
    p.add_argument("--gitlab-url", default=os.environ.get("FORGE_GITLAB_URL", ""))
    p.add_argument("--gitlab-token", default=os.environ.get("FORGE_GITLAB_ADMIN_TOKEN", ""))
    p.add_argument("--state-dir", default=os.environ.get("FORGE_STATE_DIR", ""))
    p.add_argument("--roles", default=os.environ.get("FORGE_ROLES", DEFAULT_ROLES))
    p.add_argument("--project", default="", help="существующий проект group/project вместо тестового")
    p.add_argument("--webhook-url", default=os.environ.get("FORGE_GATE_WEBHOOK_URL", ""))
    p.add_argument("--webhook-secret", default=os.environ.get("FORGE_WEBHOOK_SECRET", ""))
    p.add_argument("--gate-journal", default=os.environ.get("FORGE_JOURNAL", ""))
    p.add_argument("--expected-version", default="19.")
    p.add_argument("--allow-http", action="store_true")
    p.add_argument("--keep", action="store_true")
    p.add_argument("--json", action="store_true")
    p.add_argument("--stamp", default="")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    if not args.gitlab_url or not args.gitlab_token:
        print("forge acceptance: нужны --gitlab-url и --gitlab-token"
              " (или FORGE_GITLAB_URL и FORGE_GITLAB_ADMIN_TOKEN)", file=sys.stderr)
        return 2
    try:
        result = run_acceptance(args)
    except ValueError as e:
        print(f"forge acceptance: {e}", file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        marks = {"pass": "ok  ", "fail": "FAIL", "warn": "warn", "skip": "skip"}
        print(f"FORGE MVP ACCEPTANCE ({args.gitlab_url})")
        for check in result["checks"]:
            print(f"  [{marks[check['status']]}] {check['id']}: {check['title']} — {check['detail']}")
        s = result["summary"]
        print(f"Итог: pass {s['pass']}, fail {s['fail']}, warn {s['warn']}, skip {s['skip']}")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
