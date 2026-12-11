# -*- coding: utf-8 -*-
"""Подключение читателя сторожей (TB-45 S45-4b): ключ A2, клиент досок и проход продукта.

Решение координатора 05.12 00:21. Продукт включает источник блоком `github.guard` в instances/<slug>.json:
{"workspace": "<id пространства досок>", "branch": "<ветка>", "key": "<имя секрета>"}; сначала только taibe. Без
блока источник ничего не делает. С блоком, но без ключа — спит (ни gh, ни досок) и раз в сутки пишет координатору.
Неполный блок — сбой источника (событие release через pass_watch), а не тихий сон.

Ключ — служебный ключ A2 (TB-184, #611): метаданные {access: "guard-runs", workspaceId, guardRepos}, выпускает
владелец. Значение даёт `queue.secret_cmd` (mcp-secret.sh: Keychain; окружение — для тестов) не чаще раза в
GUARD_EVERY: демон живёт весь процесс, Ctx — один проход. Ключ уходит в curl заголовком через stdin, не в argv
(его видно в ps); в state.json, журнал и события значение не попадает. Тело — файлом 0600 в папке состояния продукта,
удаляется сразу после запроса.
"""
import json
import os
import re
import tempfile

import guard_source
import sources
from journal import NERVOUS

KEY_NAME_RE = re.compile(r"^[A-Z][A-Z0-9_]{2,63}$")     # имя секрета, а не значение
KEY_VALUE_RE = re.compile(r"^[\x21-\x7e]{8,512}$")      # одна строка без пробелов: значение уходит строкой заголовка
WORKSPACE_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
BRANCH_RE = re.compile(r"^[A-Za-z0-9._/-]{1,100}$")
REPO_RE = re.compile(r"^[\w.-]+/[\w.-]+$")
POST_TIMEOUT = 20                                       # секунд на запрос, как у очереди (sources._oq_curl)
_KEYS = {}                                              # (путь secret_cmd, имя) → (верить до, значение или "")


def settings(cfg):
    """github.guard продукта → {url, workspace, branch, key, repo}; None — блока нет. Неполный блок — ValueError."""
    github = cfg.get("github") or {}
    block = github.get("guard")
    if block is None:
        return None
    if not isinstance(block, dict):
        raise ValueError("github.guard — не объект")
    s = {"url": ((cfg.get("boards") or {}).get("url") or "").rstrip("/"), "repo": github.get("repo") or "",
         "workspace": block.get("workspace") or "", "branch": block.get("branch") or "", "key": block.get("key") or ""}
    for field, ok in (("boards.url", s["url"].startswith("https://")), ("github.repo", REPO_RE.match(s["repo"])),
                      ("workspace", WORKSPACE_RE.match(s["workspace"])), ("branch", BRANCH_RE.match(s["branch"])),
                      ("key", KEY_NAME_RE.match(s["key"]))):
        if not ok:
            raise ValueError(f"github.guard: неверное поле {field}")
    return s


def read_key(ctx, name):
    """Значение секрета name через queue.secret_cmd или "" (нет, сбой, не одна строка); кэш на GUARD_EVERY."""
    cmd = os.path.join(ctx.cfg["repo_root"], ctx.cfg["queue"]["secret_cmd"])
    now = ctx.now.timestamp()
    hit = _KEYS.get((cmd, name))
    if hit and hit[0] > now:
        return hit[1]
    try:
        code, out, _ = sources.run(["bash", cmd, name], timeout=20)
    except Exception:  # noqa: BLE001 — сбой команды секрета = ключа нет; источник спит и говорит об этом
        code, out = 1, ""
    value = out.strip() if code == 0 else ""
    value = value if KEY_VALUE_RE.match(value) else ""
    _KEYS[(cmd, name)] = (now + guard_source.GUARD_EVERY, value)
    return value


def make_post(ctx, s, key):
    """post(body) → (код HTTP, JSON или None) для guard_source.drain; сеть, таймаут и TLS — (0, None)."""
    url = f"{s['url']}/api/forest/{s['workspace']}/guard-runs"

    def post(body):
        fd, path = tempfile.mkstemp(prefix="guard-run-", suffix=".json", dir=ctx.state_dir)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(body, f, ensure_ascii=False, separators=(",", ":"))
            code, out, _ = sources.run(["curl", "-sS", "-m", str(POST_TIMEOUT), "-X", "POST", "-H", "@-",
                                        "-H", "Content-Type: application/json", "--data-binary", f"@{path}",
                                        "-w", "\n%{http_code}", url],
                                       stdin=f"x-api-key: {key}\n", timeout=POST_TIMEOUT + 10)
        finally:
            os.remove(path)
        if code != 0:
            return 0, None
        text, _, status = out.rpartition("\n")
        try:
            data = json.loads(text) if text.strip() else None
        except ValueError:
            data = None
        return (int(status) if status.isdigit() else 0), data

    return post


def poll_guard(ctx):
    """Источник `guard` прохода продукта: число прогонов, которые доски приняли за проход."""
    s = settings(ctx.cfg)
    if s is None:
        return 0
    key = read_key(ctx, s["key"])
    if not key:
        ctx.emit(f"guard:nokey:{guard_source._day(ctx)}", "guard.idle", NERVOUS, ["coord"],
                 f"сторожа: нет ключа {s['key']} (queue.secret_cmd) — источник спит, прогоны CI {s['repo']} "
                 f"не идут в доски; ключ A2 выпускает владелец", "guard")
        return 0
    return guard_source.poll(ctx, s["repo"], s["branch"], make_post(ctx, s, key))
