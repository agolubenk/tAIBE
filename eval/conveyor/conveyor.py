#!/usr/bin/env python3
"""Конвейер tAIBE — циклический прогон задач продукта роем Capy-агентов.

    python3 -I eval/conveyor/conveyor.py doctor                 # проверка готовности (ключи, API, доска, железо)
    python3 -I eval/conveyor/conveyor.py sync                   # подтянуть источники в очередь
    python3 -I eval/conveyor/conveyor.py tick [--dry-run]       # один шаг конвейера
    python3 -I eval/conveyor/conveyor.py run [--cycles N]       # цикл: шаги каждые interval_seconds до stop
    python3 -I eval/conveyor/conveyor.py status [--json]        # состояние очереди и слотов
    python3 -I eval/conveyor/conveyor.py report                 # отчёт текущего раунда
    python3 -I eval/conveyor/conveyor.py stop                   # попросить цикл остановиться
    python3 -I eval/conveyor/conveyor.py unblock [--note X]     # вернуть blocked в очередь
    python3 -I eval/conveyor/conveyor.py reconcile             # принять открытые PR, потерявшие связь с пунктом
    python3 -I eval/conveyor/conveyor.py controller            # пройтись по тредам проекта и закрыть старые
    python3 -I eval/conveyor/conveyor.py move-cards            # перевести карточки влитых PR в финальную колонку
    python3 -I eval/conveyor/conveyor.py merge-train [--dry-run]  # влить зелёные PR, отметки в очередь, проверки

Один тик: снять завершённые потоки → проверить PR → GLM-ревью, если Mac и квота позволяют → синхронизация
источников (открытые карточки t-boards всех проектов + аудит модулей) → досыпка работников в свободные слоты
(до 3 на этом Mac, device-потоки Capy; до 36 в облаке). Когда открытых пунктов не осталось, раунд закрывается
отчётом в state/cycles/ и начинается следующий — пункты снова проходятся по кругу.

Главный контур разработки — Capy (потоки Capy API). Дополнительный ревьюер — GLM (Z.AI) через
infra/ai-council/glm_pr_review.py --backend glm, только при достатке памяти/CPU и квоты GLM.
Сервер листьев ai.hrherm-v2.com выключен — конвейер к нему не обращается (owui backend не используется).
"""
from __future__ import annotations

import argparse
import functools
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import capy as capy_mod  # noqa: E402
import prompts  # noqa: E402
import resources  # noqa: E402
import review as review_mod  # noqa: E402
import sources  # noqa: E402
from capy import CapyClient, CapyError, api_key, parse_result, pr_number  # noqa: E402
from lenses import instance_roles, trusted_authors  # noqa: E402
from store import OPEN_STATUSES, Store, now_iso  # noqa: E402

NERVE = os.path.join(os.path.dirname(HERE), "nerve")
if NERVE not in sys.path:
    sys.path.append(NERVE)   # в конец: модули Нерва не подменяют stdlib
import quorum  # noqa: E402

ROOT = str(Path(HERE).parents[1])
CONFIG_PATH = os.path.join(HERE, "config.json")
PR_CHECK_SECONDS = 300
MAX_CLOSED_PRS = 1   # столько закрытых PR подряд пункт переживает; дальше blocked (SE-254)
REVIEW_ERROR_COOLDOWN = 600
REVIEW_ERROR_LIMIT = 3
REWORK_QUOTE_CHARS = 600


def log(msg):
    print(msg, flush=True)


def load_config(path=None):
    with open(path or CONFIG_PATH, encoding="utf-8") as f:
        return json.load(f)


def state_dir(cfg):
    path = os.environ.get("TAIBE_CONVEYOR_STATE") or cfg.get("state_dir") or "~/.local/state/taibe/conveyor"
    return Path(os.path.expanduser(path))


def open_store(cfg):
    return Store(str(state_dir(cfg) / "state.db"))


def _parse_ts(text):
    if not text:
        return None
    if isinstance(text, str) and text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        return datetime.fromisoformat(text).timestamp()
    except ValueError:
        return None


def _pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError, TypeError):
        return False


def gh_pr_state(repo, number):
    """State, head, its checks and the PR comments — verdicts and CI of the current head come from the same call."""
    try:
        out = subprocess.run(
            ["gh", "pr", "view", str(number), "--repo", repo, "--json",
             "state,mergeStateStatus,headRefOid,statusCheckRollup,comments"],
            capture_output=True, text=True, timeout=45,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None
    try:
        return json.loads(out.stdout)
    except ValueError:
        return None


def check_states(rollup):
    return [str(c.get("conclusion") or c.get("status") or c.get("state") or "").upper() for c in rollup or []]


def failed_checks(rollup):
    """Names of the checks that concluded red (quorum.CI_FAILED) — the note says what to fix."""
    out = []
    for c in rollup or []:
        state = str(c.get("conclusion") or c.get("status") or c.get("state") or "").upper()
        if state in quorum.CI_FAILED:
            out.append(str(c.get("name") or c.get("context") or "?"))
    return out


def changes_on_head(comments, head, lens_roles, team_roles, authors):
    """{lens: its changes comment} for verdicts on this head — parse_verdict is the Nerve's, not a second parser."""
    said, quotes = [], {}
    for c in comments or []:
        login = str(((c.get("author") or {}).get("login")) or "").lower()
        if login not in authors:
            continue
        verdict = quorum.parse_verdict(c.get("body"), lens_roles, team_roles)
        if not verdict:
            continue
        said.append(verdict)
        if verdict["verdict"] == "changes":
            quotes[verdict["lens"]] = str(c.get("body") or "")
    last = quorum.last_on_head(said, head)
    return {lens: quotes.get(lens, "") for lens, v in last.items() if v == "changes"}


def rework_note(pr_url, head, changes, failed):
    """The text a rework worker reads: PR ref, the changes quote and the red checks."""
    ref = pr_ref(pr_url) or str(pr_url or "")
    lines = ["PR %s, голова %s — вернуть в работу." % (ref, head[:9])]
    for lens, body in sorted(changes.items()):
        quote = " ".join(str(body or "").split())[:REWORK_QUOTE_CHARS]
        lines.append("- changes от линзы «%s» на этой голове: «%s»" % (lens, quote))
    if failed:
        lines.append("- красный CI: %s" % ", ".join(failed))
    lines.append("Правь ветку того же PR %s — второй PR не открывай." % ref)
    return "\n".join(lines)


def open_prs(repo):
    """Open pull requests of the repo (number, title, head branch, url, body) for orphan-PR reconciliation."""
    try:
        out = subprocess.run(
            ["gh", "pr", "list", "--repo", repo, "--state", "open", "--limit", "200",
             "--json", "number,title,headRefName,url,body"],
            capture_output=True, text=True, timeout=45,
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    if out.returncode != 0:
        return []
    try:
        return json.loads(out.stdout) or []
    except ValueError:
        return []


def _fold(text):
    return text.lower().replace("-", "").replace("_", "")


# Project keys of the boards: only these make «LETTERS-NUMBER» a card, so UTF-8 or ws-8 is not one.
# Q is the Queue panel and is matched only as Q-45: Q4 is a quarter, not a card.
CARD_PREFIXES = ("OPS", "OPSP", "TB", "SE", "IDEA", "GL", "FORGE", "HRH", "Q")
CARD_MARKER_RE = re.compile(r"(?<![a-z0-9])card:[ \t]*([a-z]+[-_]?[0-9]+)(?![a-z0-9])", re.I)
CARD_KEY_RE = re.compile(
    r"(?<![a-z0-9])(?:%s)[0-9]+" % "|".join(
        [prefix + "[-_]?" for prefix in CARD_PREFIXES if prefix != "Q"] + ["Q-"]), re.I)
MODULE_MARKER_RE = re.compile(r"(?<![a-z0-9_-])module:[a-z0-9]", re.I)
FENCE_LINE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
PARA_BREAK_RE = re.compile(r"\n[ \t]*\n")


def _blank(text):
    return "".join("\n" if ch == "\n" else " " for ch in text)


def _strip_fences(text):
    out, fence = [], None
    for line in text.splitlines(keepends=True):
        match = FENCE_LINE_RE.match(line)
        if fence is None:
            if match and not (match.group(1)[0] == "`" and "`" in line[match.end():]):
                fence = match.group(1)
                out.append(_blank(line))
            else:
                out.append(line)
        else:
            if (match and match.group(1)[0] == fence[0] and len(match.group(1)) >= len(fence)
                    and not line[match.end():].strip()):
                fence = None
            out.append(_blank(line))
    return "".join(out)


def _strip_code_spans(text, start, end, chars):
    """Blank the backtick spans of one paragraph: a run pairs with the next run of the same length."""
    runs = []
    i = start
    while i < end:
        if text[i] != "`":
            i += 1
            continue
        j = i
        while j < end and text[j] == "`":
            j += 1
        runs.append((i, j))
        i = j
    following = [None] * len(runs)
    last = {}
    for idx in range(len(runs) - 1, -1, -1):
        length = runs[idx][1] - runs[idx][0]
        following[idx] = last.get(length)
        last[length] = idx
    p = 0
    while p < len(runs):
        q = following[p]
        if q is None:
            p += 1
            continue
        for pos in range(runs[p][0], runs[q][1]):
            if chars[pos] != "\n":
                chars[pos] = " "
        p = q + 1


@functools.lru_cache(maxsize=512)
def _strip_markdown_code(text):
    """Markdown code (fenced blocks and backtick spans) is a quote, not a claim: blank it out."""
    text = _strip_fences(text)
    chars = list(text)
    pos = 0
    for gap in PARA_BREAK_RE.finditer(text):
        _strip_code_spans(text, pos, gap.start(), chars)
        pos = gap.end()
    _strip_code_spans(text, pos, len(text), chars)
    return "".join(chars)

# How strongly a PR belongs to a card; 0 — it does not.
CLAIM_MENTION, CLAIM_NAME, CLAIM_MARKER = 1, 2, 3


def _pr_text(pr, *fields):
    return " ".join(str(pr.get(field) or "") for field in fields)


@functools.lru_cache(maxsize=256)
def _prose_of(*parts):
    return " ".join(_strip_markdown_code(part) for part in parts)


def _pr_prose(pr, *fields):
    return _prose_of(*(str(pr.get(field) or "") for field in fields))


@functools.lru_cache(maxsize=512)
def _markers_in_text(text):
    return frozenset(_fold(found) for found in CARD_MARKER_RE.findall(_strip_markdown_code(text)))


def _pr_markers(pr):
    """Card keys the PR explicitly marks `card:<key>`; a marker in Markdown code is quoted, not a claim."""
    return _markers_in_text(_pr_text(pr, "title", "headRefName", "body"))


@functools.lru_cache(maxsize=512)
def _key_pattern(token):
    return re.compile(r"(?<![a-z0-9])%s(?![0-9])" % re.escape(token))


def card_claim(pr, key):
    """How the PR claims a card: `card:<key>` marker, then the key in its title or branch, then a mention.

    Markers are exclusive: a PR with markers belongs only to the cards it marks. A marker in Markdown code
    (a fenced block, backtick span or a span across lines) is a quote (PRs about the conveyor cite other cards'
    markers), so it counts as a mention. A mention in the body counts only when the PR names no other item itself
    (a card in its title or branch, a `module:` marker outside code).
    """
    token = _fold(key.split(":", 1)[-1])
    if not token:
        return 0
    name = _pr_text(pr, "title", "headRefName")
    text = _pr_text(pr, "title", "headRefName", "body")
    prose = _pr_prose(pr, "title", "headRefName", "body")
    markers = {_fold(found) for found in CARD_MARKER_RE.findall(prose)}
    if markers:
        return CLAIM_MARKER if token in markers else 0
    pattern = _key_pattern(token)
    if pattern.search(_fold(name)):
        return CLAIM_NAME
    if CARD_KEY_RE.search(name) or MODULE_MARKER_RE.search(prose):
        return 0
    return CLAIM_MENTION if pattern.search(_fold(text)) else 0


def matching_prs(prs, key):
    """All open PRs that belong to this item, the strongest claim first (see `card_claim`).

    Card keys match their code with a digit boundary (TB-260 ≠ TB-26); module keys match only the
    explicit `module:<key>` marker, because the bare module word (eval, docs, infra) appears in
    unrelated PRs and would bind/close other items' work. Both keys are compared after folding
    case, dashes and underscores, so `module:owner-queue` matches `module:owner_queue`.
    """
    if not key.startswith("module:"):
        claims = [(card_claim(pr, key), pr) for pr in prs or []]
        return [pr for claim, pr in sorted(claims, key=lambda pair: -pair[0]) if claim]
    marker = _fold(key)
    if marker == "module:":
        return []
    pattern = re.compile(r"(?<![a-z0-9])%s(?![a-z0-9])" % re.escape(marker))
    return [pr for pr in prs or []
            if pattern.search(_fold(_pr_prose(pr, "title", "headRefName", "body")))]


def claim_pr(prs, key, skip_numbers=None):
    """`match_pr` plus the PR that mentioned this item but was skipped because another item holds it.

    A PR already bound to another item is not adopted again: one PR belongs to one work unit,
    even when its text mentions a neighbouring card or module. The exception is a PR that explicitly
    marks this card with `card:<key>` — markers list every card the PR honestly closes, so each of
    them adopts the same PR. Returns `(pr, None)` when adopted, `(None, skipped_pr)` on a skip."""
    skip = set(skip_numbers or ())
    token = "" if key.startswith("module:") else _fold(key.split(":", 1)[-1])
    skipped = None
    for pr in matching_prs(prs, key):
        if pr.get("number") in skip and not (token and token in _pr_markers(pr)):
            skipped = skipped or pr
            continue
        return pr, None
    return None, skipped


def match_pr(prs, key, skip_numbers=None):
    """The open PR with the strongest claim to this item; None when no PR belongs to it."""
    return claim_pr(prs, key, skip_numbers)[0]


def pr_links(items):
    """item key → PR number for every item that holds a PR link, whatever its status."""
    links = {}
    for other in items:
        number = pr_number(other.get("pr_url"))
        if number:
            links[other["key"]] = number
    return links


def attached_pr_numbers(store, skip_key=None):
    """PR numbers linked to another item — those PRs are not adopted a second time.

    Every status counts: a blocked item or one in rework still holds its open PR."""
    return {number for key, number in pr_links(store.items()).items() if key != skip_key}


def occupied_note(key, pr):
    """Warning for an item whose matching PR is held by another item — a marker avoids a duplicate run."""
    if not pr or key.startswith("module:"):
        return ""
    return ("PR #%s упоминает пункт %s, но уже занят другим — добавьте card:%s в тело PR"
            % (pr.get("number"), key, key.split(":", 1)[-1]))


PR_URL_RE = re.compile(r"^https://github\.com/[^/\s]+/[^/\s]+/pull/\d+$")


def pr_ref(url):
    """The PR URL when it is a plain GitHub pull link, else its '#N' — worker text never reaches a prompt raw."""
    text = str(url or "").strip()
    if PR_URL_RE.match(text):
        return text
    number = pr_number(text)
    return "#%d" % number if number else ""


def gh_pr_files(repo, number):
    """Paths changed by a PR (sorted); None when gh refused or is unavailable."""
    try:
        out = subprocess.run(
            ["gh", "pr", "view", str(number), "--repo", repo, "--json", "files",
             "--jq", ".files[].path"],
            capture_output=True, text=True, timeout=45,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None
    paths = sorted({line.strip() for line in out.stdout.splitlines() if line.strip()})
    return paths or None


def gh_pr_close(repo, number, comment=None):
    """Close a duplicate PR; False when gh refused or is unavailable."""
    args = ["gh", "pr", "close", str(number), "--repo", repo]
    if comment:
        args += ["--comment", comment]
    try:
        out = subprocess.run(args, capture_output=True, text=True, timeout=45)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return out.returncode == 0


def unsaved_work(thread_dir):
    """True if a Capy thread dir holds work that exists nowhere else: changes, untracked files, unpushed commits, files
    outside a git worktree. A failed git call counts as unsaved (SE-266)."""
    def git_out(repo, *args):
        out = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, timeout=60)
        if out.returncode != 0:
            raise OSError(out.stderr.strip()[:200])
        return out.stdout.strip()

    try:
        for path in Path(thread_dir).iterdir():
            if path.name == ".capy-managed.json":
                continue
            if not (path / ".git").exists():
                if not path.is_dir() or any(path.iterdir()):
                    return True
            elif (git_out(path, "status", "--porcelain")
                  or git_out(path, "rev-list", "--count", "HEAD", "--not", "--remotes") != "0"):
                return True
    except (OSError, subprocess.TimeoutExpired):
        return True
    return False


def git_prune(repo_root):
    """Drop stale worktree registrations of the host repo (`git worktree prune`)."""
    try:
        subprocess.run(["git", "-C", str(repo_root), "worktree", "prune"],
                       capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        pass


def _cloud_capacity_error(message):
    """Capy cloud pool is full (128/128 GB RAM) or a cloud machine could not start."""
    low = (message or "").lower()
    return any(part in low for part in ("cloud machine", "couldn't start", "could not start", "128 of 128", "are using"))


def _infra_retries_left(cfg, it):
    """Has this item free infra retries left? Only infra failures spend them; a new round or rework resets them."""
    max_attempts = int((cfg.get("cycle") or {}).get("max_attempts") or 3)
    return int(it.get("infra_retries") or 0) < max_attempts


def thread_body(cfg, project_id, item, prompt, cycle, attempt, machine, spawn=0):
    rid = "conveyor-%s-c%d-s%d-a%d" % (
        hashlib.sha1(item["key"].encode("utf-8")).hexdigest()[:10], int(cycle), int(spawn), int(attempt))
    body = {
        "requestId": rid,
        "projectId": project_id,
        "title": ("Конвейер: " + item.get("title", item["key"]))[:120],
        "message": prompt,
    }
    if machine == "local":
        dev = cfg.get("device") or {}
        body["device"] = {
            "deviceId": dev.get("id"),
            "workspace": {"kind": "worktree", "repos": [cfg.get("repo", "agolubenk/taibe")], "startFromOrigin": True},
        }
    else:
        size = (cfg.get("limits") or {}).get("cloud_machine_size")
        if size:
            body["machineSize"] = size
    return body


NUDGED_NOTE = "напоминание о CONVEYOR_RESULT"


class Ticker:
    """One conveyor step engine: reconciliation, GLM review, sync, dispatch, round boundary."""

    def __init__(self, cfg, root=None, store=None, client=None, clock=time.time):
        self.cfg = cfg
        self.root = Path(root) if root else Path(ROOT)
        self.store = store or open_store(cfg)
        self._client = client
        self.clock = clock

    @property
    def client(self):
        if self._client is None:
            self._client = CapyClient(api_key(self.cfg), (self.cfg.get("capy") or {}).get("api_base", capy_mod.DEFAULT_BASE))
        return self._client

    # ── helpers ────────────────────────────────────────────────────────────────────────────────────
    def state_path(self, *parts):
        return state_dir(self.cfg).joinpath(*parts)

    def ensure_cycle(self):
        cycle = self.store.meta("cycle")
        if not cycle:
            cycle = 1
            self.store.set_meta("cycle", 1)
            self.store.set_meta("cycle_started_at", now_iso())
            self.store.event("cycle_start", data={"cycle": 1})
        return int(cycle)

    def host_root(self):
        info = sources.instance_info(self.root)
        return info.get("repo_root") or str(self.root)

    def project_id(self):
        pid = self.store.meta("capy_project_id")
        if pid:
            return pid
        code = (self.cfg.get("capy") or {}).get("project_code", "TAIB")
        project = self.client.find_project(code)
        if not project:
            raise CapyError("проект Capy %r не найден (GET /projects)" % code)
        self.store.set_meta("capy_project_id", project["id"])
        return project["id"]

    def sync(self, out=None):
        cycle = self.ensure_cycle()
        result = sources.sync(self.store, self.cfg, self.root, cycle)
        self.store.set_meta("last_sync_at", now_iso())
        self.store.set_meta("last_sync", result)
        if out is not None:
            out["synced"] = result
        return result

    # ── tick ───────────────────────────────────────────────────────────────────────────────────────
    def tick(self, dry=False):
        out = {"at": now_iso(), "reaped": [], "dispatched": [], "reviews": [], "errors": []}
        self._pr_cache = None
        self._pr_link_cache = None
        self.ensure_cycle()
        ticks = int(self.store.meta("ticks", 0)) + 1
        self.store.set_meta("ticks", ticks)

        if not dry:
            self.cycle_boundary(out)

        every = int((self.cfg.get("cycle") or {}).get("sync_every_ticks") or 10)
        if ticks == 1 or every <= 1 or ticks % max(1, every) == 0 or not self.store.items("queued"):
            self.sync(out)

        if not dry:
            self.reap(out)
            self.check_prs(out)
            self.close_duplicate_prs(out)
            self.controller(out)
            self.settle_reviews(out)
            self.maybe_review(out)
        self.dispatch(out, dry=dry)
        return out

    # ── threads ────────────────────────────────────────────────────────────────────────────────────
    def reap(self, out):
        timeout_s = float((self.cfg.get("cycle") or {}).get("attempt_timeout_min") or 150) * 60
        now = self.clock()
        for it in self.store.items("running"):
            tid = it.get("thread_id")
            if not tid:
                self._requeue(it, "running-пункт без thread_id", out)
                continue
            try:
                thread = self.client.thread(tid)
            except CapyError as err:
                out["errors"].append("%s: %s" % (it["key"], err))
                started = _parse_ts(it.get("started_at"))
                if started is not None and now - started > timeout_s:
                    self._requeue(it, "таймаут %d мин — поток недоступен" % int(timeout_s / 60), out)
                continue
            status = str(thread.get("status") or "")
            if status in ("working", "waiting"):
                started = _parse_ts(it.get("started_at"))
                if started is not None and now - started > timeout_s:
                    try:
                        self.client.interrupt(tid)
                    except CapyError:
                        pass
                    self._archive_thread(it)
                    self._requeue(it, "таймаут %d мин — поток остановлен" % int(timeout_s / 60), out)
                continue
            started = _parse_ts(it.get("started_at"))
            try:
                messages = self.client.messages(tid, limit=50,
                                                stop_when=lambda msgs: parse_result(msgs) is not None)
            except CapyError as err:
                # An unreadable thread is not a silent one: its CONVEYOR_RESULT may be there. Wait for the
                # next tick, and only a thread past the timeout is returned to the queue.
                out["errors"].append("%s: %s" % (it["key"], err))
                if started is not None and now - started > timeout_s:
                    self._requeue(it, "таймаут %d мин — сообщения потока недоступны" % int(timeout_s / 60), out)
                continue
            elapsed = (now - started) if started is not None else None
            self._settle(it, status, parse_result(messages), out, msg_count=len(messages), elapsed=elapsed)

    def _settle(self, it, status, result, out, msg_count=0, elapsed=None):
        outcome = (result or {}).get("outcome")
        if outcome is None and status == "idle" and msg_count > 0 and (it.get("note") or "") != NUDGED_NOTE:
            try:
                self.client.send(it.get("thread_id"),
                                 "Ты завершил ход без строки CONVEYOR_RESULT. Ответь последним сообщением "
                                 "строкой CONVEYOR_RESULT: {\"item\":\"%s\",\"outcome\":\"pr|done|blocked\","
                                 "\"pr\":null,\"note\":\"...\"}." % it["key"])
                self.store.update_item(it["key"], note=NUDGED_NOTE)
                out.setdefault("nudged", []).append(it["key"])
                return
            except CapyError:
                pass
        self._archive_thread(it)
        pr = (result or {}).get("pr")
        note = str((result or {}).get("note") or "").strip()[:1000]
        attempt = int(it.get("attempts") or 0)
        cycle = int(it.get("cycle") or 1)
        number = pr_number(pr) if outcome == "pr" and pr else None
        # One PR belongs to one work unit: a PR already bound to another item is not adopted again
        # from the worker's line, only through an explicit card marker (claim_pr below).
        held = bool(number) and number in self._occupied_prs(it)
        if outcome == "pr" and number and not held:
            self.store.update_item(it["key"], status="pr_open", pr_url=pr, pr_state="open", note=note or None,
                                   thread_id=None, review_state=None, review_note=None, rework_note=None,
                                   pr_checked_at=None)
            self.store.finish_attempt(it["key"], cycle, attempt, "pr", note=note, pr_url=pr)
            self._remember_pr(it, pr)
            self.store.event("item_pr", it["key"], {"pr": pr})
            out["reaped"].append({"item": it["key"], "outcome": "pr", "pr": pr})
        elif outcome == "done":
            self.store.update_item(it["key"], status="done", note=note or None, thread_id=None)
            self.store.finish_attempt(it["key"], cycle, attempt, "done", note=note)
            self.store.event("item_done", it["key"], {"note": note})
            out["reaped"].append({"item": it["key"], "outcome": "done"})
        elif outcome == "blocked":
            self.store.update_item(it["key"], status="blocked", note=note or "нужно решение владельца", thread_id=None)
            self.store.finish_attempt(it["key"], cycle, attempt, "blocked", note=note)
            self.store.event("item_blocked", it["key"], {"note": note})
            out["reaped"].append({"item": it["key"], "outcome": "blocked"})
        else:
            raw_sec = (self.cfg.get("cycle") or {}).get("infra_fail_max_sec")
            infra_sec = float(300 if raw_sec is None else raw_sec)
            why = "поток упал (failed)" if status == "failed" else "поток завершился (%s) без CONVEYOR_RESULT" % status
            if outcome == "pr" and number:
                why = "PR #%d уже закреплён за другим пунктом — не принят" % number
            # A rework worker (GLM fail or a lens/CI return) fixes the PR it already holds: matching that
            # very PR again would put the item back to pr_open and lose the rework.
            in_rework = it.get("review_state") == "fail" or bool(it.get("rework_head"))
            adopted, occupied = (None, None) if in_rework else claim_pr(
                self._open_pr_list(), it["key"], self._occupied_prs(it))
            if adopted:
                self._adopt_pr(it, adopted, out, attempt_outcome="pr", attempt_note="PR найден сверкой")
                return
            if occupied:
                self._note_occupied(it, occupied, out)
            early = elapsed is not None and elapsed <= infra_sec
            silent = msg_count == 0 and status in ("idle", "archived")
            if early and (silent or (status == "failed" and msg_count <= 5)) and _infra_retries_left(self.cfg, it):
                self._requeue_infra(it, "инфра-сбой потока (%s за %d с, сообщений %d) — попытка не потрачена"
                                    % (status, int(elapsed), msg_count), out)
                return
            self._requeue(it, why, out)

    def _adopt_pr(self, it, pr, out, attempt_outcome=None, attempt_note=None):
        """Bind an already open PR to the item instead of spending a thread or a retry on it."""
        url = pr.get("url")
        if not url and pr.get("number"):
            url = "https://github.com/%s/pull/%s" % (self.cfg.get("repo", "agolubenk/taibe"), pr["number"])
        self.store.update_item(it["key"], status="pr_open", pr_url=url, pr_state="open", note=None,
                               thread_id=None, review_state=None, review_note=None, pr_checked_at=None)
        if attempt_outcome:
            self.store.finish_attempt(it["key"], int(it.get("cycle") or 1), int(it.get("attempts") or 0),
                                      attempt_outcome, note=attempt_note, pr_url=url)
        self._remember_pr(it, url)
        self.store.event("item_pr", it["key"], {"pr": url, "adopted": True})
        out["reaped"].append({"item": it["key"], "outcome": "pr", "pr": url, "adopted": True})
        return url

    def _note_occupied(self, it, pr, out):
        """An open PR mentions this item but belongs to another one: suggest a marker instead of a re-run."""
        note = occupied_note(it["key"], pr)
        if note:
            self.store.event("pr_occupied", it["key"], {"pr": pr.get("number"), "note": note})
            out.setdefault("notes", []).append(note)

    # ── duplicate PRs ───────────────────────────────────────────────────────────────────────────────
    def close_duplicate_prs(self, out):
        """When one item has several open PRs, keep the linked one (else the oldest) and close the rest.

        Only items resting at pr_open are deduplicated: an item in rework (queued/running after a GLM
        fail) still holds the URL of the old PR while its worker's fresh PR is not bound yet, and that
        fresh PR must not be closed as a duplicate. A PR bound to another live item is never closed.

        `module:*` items are never deduplicated: one module audit yields several independent fixes
        that all name `module:<key>`. A card's extra PR is closed only on an explicit duplicate sign —
        the same head branch or the exact same set of changed files; otherwise it stays open and the
        tick records `pr_duplicate_kept`. A PR that only mentions the card key takes no part in closing:
        it is neither closed nor a reason to close the card's own PR.
        """
        prs = self._open_pr_list()
        if len(prs) < 2:
            return []
        repo = self.cfg.get("repo", "agolubenk/taibe")
        items = self.store.items()
        attached = {}
        for other in items:
            number = pr_number(other.get("pr_url"))
            if number and other.get("status") in OPEN_STATUSES:
                attached[number] = other["key"]
        closed = []
        for it in items:
            if it.get("status") != "pr_open" or it["key"].startswith("module:"):
                continue
            matches = matching_prs(prs, it["key"])
            if len(matches) < 2:
                continue
            linked = pr_number(it.get("pr_url"))
            numbers = [p.get("number") for p in matches
                       if p.get("number") and attached.get(p.get("number"), it["key"]) == it["key"]]
            if not numbers:
                continue
            named = [p.get("number") for p in matches
                     if p.get("number") in numbers and card_claim(p, it["key"]) >= CLAIM_NAME]
            keep = linked if linked in numbers else min(named or numbers)
            keep_pr = next(p for p in matches if p.get("number") == keep)
            for pr in matches:
                number = pr.get("number")
                if number == keep or number not in numbers:
                    continue
                if number not in named or keep not in named:
                    self.store.event("pr_duplicate_kept", it["key"],
                                     {"pr": number, "kept": keep, "why": "ключ только упомянут в тексте"})
                    continue
                if not self._same_work(repo, keep_pr, pr):
                    self.store.event("pr_duplicate_kept", it["key"],
                                     {"pr": number, "kept": keep, "why": "самостоятельный PR"})
                    continue
                if gh_pr_close(repo, number,
                               "Дубликат PR по пункту %s — оставляем #%s." % (it["key"], keep)):
                    closed.append({"item": it["key"], "closed": number, "kept": keep})
                    self.store.event("pr_duplicate_closed", it["key"], {"closed": number, "kept": keep})
        if closed:
            out["duplicate_prs_closed"] = closed
        return closed

    @staticmethod
    def _same_work(repo, keep_pr, pr):
        branch = str(keep_pr.get("headRefName") or "")
        if branch and branch == str(pr.get("headRefName") or ""):
            return True
        keep_files = gh_pr_files(repo, keep_pr.get("number"))
        files = gh_pr_files(repo, pr.get("number"))
        return bool(keep_files) and keep_files == files

    def _archive_thread(self, it):
        """Close a worker thread that has finished: its outcome is in the store, the chat is no longer needed."""
        tid = it.get("thread_id")
        if not tid:
            return
        try:
            self.client.archive(tid)
        except CapyError:
            pass

    def _open_pr_list(self):
        cache = getattr(self, "_pr_cache", None)
        if cache is None:
            cache = open_prs(self.cfg.get("repo", "agolubenk/taibe"))
            self._pr_cache = cache
        return cache

    def _pr_links(self):
        links = getattr(self, "_pr_link_cache", None)
        if links is None:
            links = pr_links(self.store.items())
            self._pr_link_cache = links
        return links

    def _occupied_prs(self, it):
        """PR numbers held by other items; links only grow within a tick, so one read serves the tick."""
        return {number for key, number in self._pr_links().items() if key != it["key"]}

    def _remember_pr(self, it, url):
        links = getattr(self, "_pr_link_cache", None)
        number = pr_number(url)
        if links is not None and number:
            links[it["key"]] = number

    def _requeue_infra(self, it, note, out):
        """Infrastructure failure (cloud machine could not start, VM died early) does not consume an attempt."""
        attempt = int(it.get("attempts") or 0)
        cycle = int(it.get("cycle") or 1)
        retries = int(it.get("infra_retries") or 0) + 1
        self.store.update_item(it["key"], status="queued", attempts=max(0, attempt - 1), infra_retries=retries,
                               note=note, thread_id=None)
        self.store.finish_attempt(it["key"], cycle, attempt, "infra_retry", note=note)
        self.store.event("item_infra_retry", it["key"], {"note": note})
        out["reaped"].append({"item": it["key"], "outcome": "infra_retry", "note": note})

    def _requeue(self, it, note, out):
        attempt = int(it.get("attempts") or 0)
        cycle = int(it.get("cycle") or 1)
        max_attempts = int((self.cfg.get("cycle") or {}).get("max_attempts") or 3)
        if attempt >= max_attempts:
            self.store.update_item(it["key"], status="blocked", note=note, thread_id=None)
            self.store.finish_attempt(it["key"], cycle, attempt, "blocked", note=note)
            self.store.event("item_blocked", it["key"], {"note": note})
            out["reaped"].append({"item": it["key"], "outcome": "blocked", "note": note})
        else:
            self.store.update_item(it["key"], status="queued", note=note, thread_id=None)
            self.store.finish_attempt(it["key"], cycle, attempt, "retry", note=note)
            self.store.event("item_requeue", it["key"], {"note": note})
            out["reaped"].append({"item": it["key"], "outcome": "queued", "note": note})

    # ── PR state ───────────────────────────────────────────────────────────────────────────────────
    def check_prs(self, out):
        repo = self.cfg.get("repo", "agolubenk/taibe")
        now = self.clock()
        for it in self.store.items("pr_open"):
            number = pr_number(it.get("pr_url"))
            if not number:
                continue
            checked = _parse_ts(it.get("pr_checked_at"))
            if checked is not None and now - checked < PR_CHECK_SECONDS:
                continue
            state = gh_pr_state(repo, number)
            self.store.update_item(it["key"], pr_checked_at=now_iso())
            if not state:
                continue
            value = str(state.get("state") or "").upper()
            if value == "MERGED":
                self.store.update_item(it["key"], status="done", pr_state="merged",
                                       note="PR влит: %s" % it.get("pr_url"))
                self.store.event("pr_merged", it["key"], {"pr": it.get("pr_url")})
                out["reaped"].append({"item": it["key"], "outcome": "merged"})
                if it.get("kind") == "card":
                    try:
                        moved = sources.move_card_to_final(self.cfg, self.root, it)
                        if moved.get("moved"):
                            self.store.event("card_moved", it["key"], moved)
                            out.setdefault("cards_moved", []).append(it["key"])
                        elif moved.get("approval"):
                            self.store.event("card_approval", it["key"], moved)
                            out.setdefault("card_approvals", []).append(it["key"])
                    except Exception as err:  # noqa: BLE001 — a boards outage must not break the tick
                        out["errors"].append("карточка %s: %s" % (it["key"], err))
            elif value == "CLOSED":
                closed = int(it.get("closed_prs") or 0) + 1
                rejected = closed > MAX_CLOSED_PRS
                note = "PR закрыт без мёржа (%d-й раз): %s — %s" % (
                    closed, it.get("pr_url"),
                    "нового потока не будет, вернуть: unblock" if rejected else "нужна новая попытка")
                self.store.update_item(it["key"], status="blocked" if rejected else "queued", pr_state="closed",
                                       pr_url=None, note=note, attempts=0, infra_retries=0,
                                       closed_prs=closed, closed_pr_url=it.get("pr_url"), thread_id=None,
                                       review_state=None, review_note=None, rework_head=None, rework_rounds=0,
                                       rework_note=None)
                self.store.event("pr_closed", it["key"], {"pr": it.get("pr_url"), "closed": closed})
                if rejected:
                    self.store.event("item_blocked", it["key"], {"note": note})
                out["reaped"].append({"item": it["key"], "outcome": "blocked" if rejected else "pr_closed"})
            elif value == "OPEN":
                self.store.update_item(it["key"], pr_state=state.get("mergeStateStatus") or "open")
                self.rework_from_head(it, state, out)

    def rework_from_head(self, it, state, out):
        """changes from a lens or finished red CI on the PR head → back to the queue to fix the same branch.

        The head counts once (rework_head), the number of reworks is capped by `rework.max_rounds`; a verdict on
        an older head and a pending CI change nothing.
        """
        head = str(state.get("headRefOid") or "")
        if not head:
            return None
        lens_roles, team_roles = self.instance_roles()
        rollup = state.get("statusCheckRollup") or []
        changes = changes_on_head(state.get("comments"), head, lens_roles, team_roles, trusted_authors(self.cfg))
        ci = quorum.ci_state(check_states(rollup))
        failed = failed_checks(rollup) if ci == "failure" else []
        if not changes and ci != "failure":
            return None
        if it.get("rework_head") == head:
            return None   # эту голову уже возвращали в работу
        max_rounds = int((self.cfg.get("rework") or {}).get("max_rounds") or 2)
        rounds = int(it.get("rework_rounds") or 0)
        if rounds >= max_rounds:
            self.store.update_item(it["key"], rework_head=head)
            self.store.event("pr_rework_limit", it["key"], {"head": head, "rounds": rounds})
            out.setdefault("rework_limits", []).append({"item": it["key"], "head": head[:9]})
            return None
        note = rework_note(it.get("pr_url"), head, changes, failed)
        self.store.update_item(it["key"], status="queued", attempts=0, infra_retries=0, rework_head=head,
                               rework_rounds=rounds + 1, rework_note=note, review_state=None, review_note=None,
                               thread_id=None)
        self.store.event("pr_rework", it["key"], {"head": head, "changes": sorted(changes), "ci": ci,
                                                  "checks": failed})
        out.setdefault("reworked", []).append({"item": it["key"], "head": head[:9],
                                               "changes": sorted(changes), "ci": ci})
        return note

    def instance_roles(self):
        cached = getattr(self, "_roles", None)
        if cached is None:
            cached = instance_roles(self.root, self.cfg.get("product") or "taibe")
            self._roles = cached
        return cached

    # ── controller: old worker threads are closed so the project keeps no graveyard ────────────────
    def controller(self, out, force=False):
        ctl = self.cfg.get("controller") or {}
        if not ctl.get("enabled", True):
            return None
        now = self.clock()
        every = float(ctl.get("every_min") or 20) * 60
        last = _parse_ts(self.store.meta("last_controller_at"))
        if not force and last is not None and now - last < every:
            return None
        self.store.set_meta("last_controller_at", now_iso())
        prefix = ctl.get("title_prefix") or "Конвейер:"
        max_threads = int(ctl.get("max_threads") or 30)
        max_age_s = float(ctl.get("max_age_hours") or 6) * 3600
        running = {i.get("thread_id") for i in self.store.items("running") if i.get("thread_id")}
        try:
            threads = self._project_threads()
        except CapyError as err:
            out["errors"].append("контроллер: %s" % err)
            return None
        ours = [t for t in threads
                if not t.get("archived") and str(t.get("title") or "").startswith(prefix)
                and t.get("id") not in running and t.get("status") not in ("working", "waiting")]
        ours.sort(key=lambda t: str(t.get("createdAt") or t.get("created_at") or ""))
        archived = []
        keep = list(ours)
        for t in list(keep):
            stamp = _parse_ts(t.get("createdAt") or t.get("created_at"))
            if stamp is not None and now - stamp > max_age_s:
                keep.remove(t)
                archived.append(t)
        while len(keep) > max_threads:
            archived.append(keep.pop(0))
        batch = int(ctl.get("batch") or 40)
        if len(archived) > batch:
            archived = archived[:batch]
        for t in archived:
            try:
                self.client.archive(t["id"])
                self.store.event("thread_archived", data={"thread": t["id"], "title": str(t.get("title") or "")[:120]})
            except CapyError as err:
                out["errors"].append("архив %s: %s" % (t.get("id"), err))
        result = {"seen": len(threads), "ours": len(ours), "archived": len(archived)}
        result["worktrees"] = self.cleanup_worktrees(threads, [t["id"] for t in archived], out)
        out["controller"] = result
        return result

    def cleanup_worktrees(self, threads, archived_ids, out):
        """Remove worktree dirs of this project's archived threads; a dir is named by the full thread id (`jam_…`).

        ~/.capy/worktrees is shared by all projects: a dir of a live thread, of a thread this project does not list or
        with work that exists nowhere else stays, even above controller.max_worktrees (SE-266)."""
        ctl = self.cfg.get("controller") or {}
        root = Path(os.path.expanduser(ctl.get("worktree_root") or "~/.capy/worktrees"))
        if not root.is_dir():
            return {"removed": 0, "kept": 0}
        keep_max = int(ctl.get("max_worktrees") or 5)
        running = {i.get("thread_id") for i in self.store.items("running") if i.get("thread_id")}
        archived = (set(archived_ids or []) | {t["id"] for t in threads if t.get("archived") and t.get("id")}) - running
        removed, kept = [], 0
        for path in sorted(p for p in root.iterdir() if p.is_dir() and p.name.startswith("jam_")):
            if path.name in archived and not unsaved_work(path):
                shutil.rmtree(path, ignore_errors=True)
                removed.append(path.name)
            else:
                kept += 1
        if removed:
            git_prune(self.host_root())
            self.store.event("worktrees_cleaned", data={"removed": removed, "kept": kept})
        if kept > keep_max:
            out.setdefault("notes", []).append(
                "папок worktree %d при пределе %d: живые, чужие и с правками не удаляю" % (kept, keep_max))
        return {"removed": len(removed), "kept": kept}

    def _project_threads(self):
        threads, cursor = [], None
        for _ in range(10):
            page = self.client.list_threads(self.project_id(), limit=100, cursor=cursor)
            items = page.get("items") if isinstance(page, dict) else (page or [])
            threads.extend(items or [])
            cursor = page.get("cursor") if isinstance(page, dict) else None
            if not cursor:
                break
        return threads

    # ── GLM review ────────────────────────────────────────────────────────────────────────────────
    def review_host_root(self):
        """Host root whose .claude/council/council.db records the GLM quota and budget of a review.

        The live host (instances/ repo_root) wins when its council.db exists; otherwise the conveyor keeps
        its own host root under the state dir and creates the schema there (AI_COUNCIL_INIT_DB=1).
        """
        for path in (self.host_root(), str(self.state_path("review-host"))):
            if os.path.isfile(os.path.join(path, ".claude", "council", "council.db")):
                return path
        fallback = str(self.state_path("review-host"))
        council = self.state_path("review-host", ".claude", "council")
        council.mkdir(parents=True, exist_ok=True)
        (council / "council.db").touch()
        env = dict(os.environ, TAIBE_HOST_ROOT=fallback, AI_COUNCIL_INIT_DB="1")
        try:
            subprocess.run([sys.executable, "-I", str(self.root / "infra" / "ai-council" / "store.py")],
                           capture_output=True, text=True, timeout=120, env=env)
        except (OSError, subprocess.TimeoutExpired):
            pass
        return fallback

    def _review_failure(self, key, number):
        """Count one failed GLM review run of this PR so maybe_review backs off before the next attempt."""
        if not number:
            return 0
        failures = self.store.meta("review_failures") or {}
        prior = failures.get(key) or {}
        count = (int(prior.get("count") or 0) if prior.get("pr") == number else 0) + 1
        failures[key] = {"pr": number, "count": count, "at": self.clock()}
        self.store.set_meta("review_failures", failures)
        return count

    def settle_reviews(self, out):
        jobs = self.store.meta("review_jobs") or {}
        changed = False
        glm = (self.cfg.get("review") or {}).get("glm") or {}
        max_rounds = int(glm.get("max_rounds_per_cycle") or 1)
        for key, job in list(jobs.items()):
            if job.get("status") != "running" or _pid_alive(job.get("pid")):
                continue
            verdict, summary = review_mod.read_verdict(job.get("out"))
            changed = True
            item = self.store.item(key)
            del jobs[key]
            if item is None:
                continue
            rounds = int(item.get("review_rounds") or 0)
            if verdict == "unknown":
                count = self._review_failure(key, job.get("pr") or pr_number(item.get("pr_url")))
                self.store.update_item(key, review_state=None, review_note=summary[:2000])
                self.store.event("review_unknown", key, {"note": summary[:200], "count": count})
                out["reviews"].append({"item": key, "verdict": verdict, "action": "retry later"})
                continue
            if verdict == "fail" and rounds < max_rounds and item.get("status") == "pr_open":
                note = "GLM-ревью: нужны правки"
                ref = pr_ref(item.get("pr_url"))
                if ref:
                    note += " — PR %s" % ref
                self.store.update_item(key, review_state="fail", review_note=summary[:2000],
                                       review_rounds=rounds + 1, status="queued", note=note, attempts=0, infra_retries=0)
                self.store.event("review_fail_requeue", key, {"verdict": verdict})
                out["reviews"].append({"item": key, "verdict": verdict, "action": "requeue"})
            else:
                self.store.update_item(key, review_state="done" if verdict != "fail" else "fail",
                                       review_note=summary[:2000])
                self.store.event("review_done", key, {"verdict": verdict})
                out["reviews"].append({"item": key, "verdict": verdict, "action": "noted"})
        if changed:
            self.store.set_meta("review_jobs", jobs)

    def maybe_review(self, out):
        glm = (self.cfg.get("review") or {}).get("glm") or {}
        if not glm.get("enabled", True):
            return
        ok, why = resources.glm_ok(self.cfg)
        if not ok:
            out["review_wait"] = why
            return
        jobs = self.store.meta("review_jobs") or {}
        max_parallel = max(1, int(glm.get("max_parallel") or 1))
        max_diff = int(glm.get("max_diff_chars") or 0)
        if len(jobs) >= max_parallel:
            return
        repo = self.cfg.get("repo", "agolubenk/taibe")
        max_rounds = int(glm.get("max_rounds_per_cycle") or 1)
        failures = self.store.meta("review_failures") or {}
        started = 0
        for it in self.store.items("pr_open"):
            if len(jobs) >= max_parallel:
                break
            if it.get("review_state") in ("done", "fail", "running", "skipped"):
                continue
            if int(it.get("review_rounds") or 0) >= max_rounds:
                continue
            number = pr_number(it.get("pr_url"))
            if not number:
                continue
            prior = failures.get(it["key"]) or {}
            if prior.get("pr") != number:
                prior = {}
            if prior and (int(prior.get("count") or 0) >= REVIEW_ERROR_LIMIT
                          or self.clock() - float(prior.get("at") or 0) < REVIEW_ERROR_COOLDOWN):
                continue
            chars = review_mod.pr_diff_chars(repo, number)
            if chars <= 0:
                continue
            if max_diff and chars > max_diff:
                note = "дифф %d симв. больше лимита GLM-ревью %d — ревью пропущено" % (chars, max_diff)
                self.store.update_item(it["key"], review_state="skipped", review_note=note)
                self.store.event("review_skipped", it["key"], {"pr": number, "chars": chars, "max": max_diff})
                out["reviews"].append({"item": it["key"], "verdict": "skipped", "pr": number, "chars": chars})
                continue
            env = dict(os.environ)
            env["TAIBE_HOST_ROOT"] = self.review_host_root()
            if not env.get("ZAI_API_KEY"):
                zai = capy_mod.secret("ZAI_CODING_API_KEY")
                if zai:
                    env["ZAI_API_KEY"] = zai
            can, reason = review_mod.quota_can(self.root, chars, env=env)
            if not can:
                out["review_wait"] = reason
                return
            out_dir = self.state_path("reviews")
            out_dir.mkdir(parents=True, exist_ok=True)
            out_path = out_dir / ("pr-%d-c%d.json" % (number, int(it.get("cycle") or 1)))
            try:
                out_path.unlink()
            except OSError:
                pass
            try:
                proc = review_mod.start_review(self.cfg, self.root, number, out_path, chars,
                                               log_path=out_dir / ("pr-%d.log" % number), env=env)
            except Exception as err:
                count = int(prior.get("count") or 0) + 1
                failures[it["key"]] = {"pr": number, "count": count, "at": self.clock()}
                self.store.set_meta("review_failures", failures)
                self.store.update_item(it["key"], review_state="error",
                                       review_note="GLM-ревью не запускается: %s" % err)
                self.store.event("review_error", it["key"], {"pr": number, "error": str(err)[:200], "count": count})
                out.setdefault("errors", []).append("GLM-ревью %s: %s" % (it["key"], err))
                continue
            if failures.pop(it["key"], None) is not None:
                self.store.set_meta("review_failures", failures)
            jobs[it["key"]] = {"pid": proc.pid, "out": str(out_path), "pr": number, "chars": chars,
                               "started_at": now_iso(), "status": "running"}
            self.store.set_meta("review_jobs", jobs)
            self.store.update_item(it["key"], review_state="running")
            self.store.event("review_start", it["key"], {"pr": number, "chars": chars})
            out["reviews"].append({"item": it["key"], "verdict": "started", "pr": number})
            started += 1
        return started

    # ── dispatch ───────────────────────────────────────────────────────────────────────────────────
    def dispatch(self, out, dry=False):
        limits = self.cfg.get("limits") or {}
        local_max = int(limits["local"]) if limits.get("local") is not None else 3
        cloud_max = int(limits["cloud"]) if limits.get("cloud") is not None else 36
        running = self.store.items("running")
        local_active = sum(1 for i in running if i.get("machine") == "local")
        cloud_active = sum(1 for i in running if i.get("machine") == "cloud")
        local_free = max(0, local_max - local_active)
        cloud_free = max(0, cloud_max - cloud_active)
        if local_free and not resources.local_ok(self.cfg):
            local_free = 0
            out.setdefault("notes", []).append("локальные слоты на паузе: память или нагрузка вне порога")
        pause_until = float(self.store.meta("cloud_pause_until") or 0)
        if cloud_free and pause_until and self.clock() < pause_until:
            cloud_free = 0
            out.setdefault("notes", []).append("облако на паузе (нет свободных облачных машин): до %s"
                                               % datetime.fromtimestamp(pause_until, timezone.utc).strftime("%H:%M:%S"))
        budget = int(limits["spawn_per_tick"]) if limits.get("spawn_per_tick") is not None else 12
        cycle = self.ensure_cycle()
        max_attempts = int((self.cfg.get("cycle") or {}).get("max_attempts") or 3)
        queued = self.store.items("queued")
        gate = sources.dispatch_gate(self.cfg, self.root, queued) if (local_free or cloud_free) and budget > 0 else {}
        for it in queued:
            if budget <= 0:
                break
            attempts = int(it.get("attempts") or 0)
            if attempts >= max_attempts:
                if dry:
                    out.setdefault("notes", []).append(
                        "%s: исчерпан лимит попыток (%d) — будет blocked" % (it["key"], max_attempts))
                else:
                    self.store.update_item(it["key"], status="blocked",
                                           note="исчерпан лимит попыток (%d)" % max_attempts)
                continue
            if it["key"] in gate:
                out.setdefault("skipped", []).append({"item": it["key"], "reason": gate[it["key"]]})
                continue
            if it.get("review_state") != "fail" and not it.get("rework_head"):
                existing, occupied = claim_pr(self._open_pr_list(), it["key"], self._occupied_prs(it))
                if existing:
                    if dry:
                        out["dispatched"].append({"item": it["key"], "machine": None, "dry": True,
                                                  "adopt_pr": existing.get("url")})
                    else:
                        self._adopt_pr(it, existing, out)
                    continue
                if occupied:
                    self._note_occupied(it, occupied, out)
            if local_free > 0:
                machine = "local"
                local_free -= 1
            elif cloud_free > 0:
                machine = "cloud"
                cloud_free -= 1
            else:
                break
            attempt = attempts + 1
            spawn = int(it.get("spawns") or 0) + 1
            prompt = prompts.build_prompt(it, self.cfg, cycle, attempt, last_note=it.get("note"),
                                          review_note=it.get("review_note"), rework_note=it.get("rework_note"))
            if dry:
                out["dispatched"].append({"item": it["key"], "machine": machine, "dry": True})
                budget -= 1
                continue
            try:
                project_id = self.project_id()
                body = thread_body(self.cfg, project_id, it, prompt, cycle, attempt, machine, spawn=spawn)
                thread = self.client.create_thread(body)
            except CapyError as err:
                out["errors"].append("%s: %s" % (it["key"], err))
                out["dispatched"].append({"item": it["key"], "machine": machine, "error": str(err)})
                if machine == "cloud" and _cloud_capacity_error(str(err)):
                    pause_min = float((self.cfg.get("cycle") or {}).get("cloud_pause_min") or 10)
                    until = self.clock() + pause_min * 60
                    self.store.set_meta("cloud_pause_until", until)
                    self.store.event("cloud_backoff", data={"until": until, "error": str(err)[:200]})
                    out.setdefault("notes", []).append("облако переполнено — пауза %d мин" % int(pause_min))
                break
            thread_id = thread.get("id")
            self.store.start_attempt(it["key"], cycle, attempt, machine, thread_id)
            # A rework thread keeps the review findings: a retry after a failure must still see what to fix.
            rework = it.get("review_state") == "fail" or bool(it.get("rework_head"))
            self.store.update_item(it["key"], status="running", attempts=attempt, machine=machine, spawns=spawn,
                                   thread_id=thread_id, machine_id=thread.get("machineId"),
                                   started_at=now_iso(),
                                   note=it.get("note") if rework else None,
                                   review_note=it.get("review_note") if rework else None)
            self.store.event("dispatch", it["key"], {"machine": machine, "thread": thread_id, "attempt": attempt})
            out["dispatched"].append({"item": it["key"], "machine": machine, "thread": thread_id, "attempt": attempt})
            budget -= 1

    # ── round boundary ────────────────────────────────────────────────────────────────────────────
    def cycle_summary(self, cycle):
        attempts = self.store.attempts(cycle=cycle)
        items = self.store.items()
        processed = [i for i in items if i.get("cycle") == cycle]
        improved = [i for i in processed if i.get("status") == "done"
                    and (i.get("module") == "conveyor" or "конвейер" in (i.get("title") or "").lower()
                         or "conveyor" in (i.get("title") or "").lower())]
        return {
            "cycle": cycle,
            "closed_at": now_iso(),
            "items": len(processed),
            "done": sum(1 for i in processed if i["status"] == "done"),
            "blocked": [{"key": i["key"], "note": i.get("note")} for i in processed if i["status"] == "blocked"],
            "prs": sorted({a.get("pr_url") for a in attempts if a.get("pr_url")}),
            "attempts": len(attempts),
            "by_outcome": {o: sum(1 for a in attempts if a.get("outcome") == o)
                           for o in sorted({a.get("outcome") or "?" for a in attempts})},
            "conveyor_improved": [{"key": i["key"], "title": i.get("title")} for i in improved],
            "conveyor_line": "что улучшено в самом конвейере: %s" % (
                ", ".join(i["key"] for i in improved) or "—"),
        }

    def cycle_boundary(self, out):
        items = self.store.items()
        if not items or self.store.items(["queued", "running"]):
            return None
        cycle = self.ensure_cycle()
        if not self.store.attempts(cycle=cycle):
            return None
        summary = self.cycle_summary(cycle)
        cycles_dir = self.state_path("cycles")
        cycles_dir.mkdir(parents=True, exist_ok=True)
        (cycles_dir / ("cycle-%d.json" % cycle)).write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
        self.store.event("cycle_done", data=summary)
        out["cycle_done"] = summary
        new_cycle = cycle + 1
        self.store.set_meta("cycle", new_cycle)
        self.store.set_meta("cycle_started_at", now_iso())
        self.store.event("cycle_start", data={"cycle": new_cycle})
        for it in items:
            if it.get("note") == "закрыта на доске":
                continue
            if it.get("kind") == "card" and it.get("status") == "blocked" and int(it.get("closed_prs") or 0):
                continue   # PR карточки отклонили, и она остановилась (SE-254): вернуть её может только unblock
            if it.get("kind") == "card" and it.get("status") == "done":
                # законченная карточка не возвращается в работу кругом: вернуть её может только доска (sources.sync)
                continue
            if it.get("status") == "pr_open" and it.get("pr_url"):
                # A PR waiting for its merge does not hold the round: keep it waiting in the new cycle.
                self.store.update_item(it["key"], cycle=new_cycle)
                continue
            if it.get("kind") != "card":   # у модуля каждый круг новая задача, у карточки счёт отказов остаётся
                self.store.update_item(it["key"], closed_prs=0, closed_pr_url=None)
            self.store.update_item(it["key"], status="queued", attempts=0, infra_retries=0, cycle=new_cycle, note=None,
                                   pr_url=None, pr_state=None, pr_checked_at=None, thread_id=None, machine=None,
                                   review_state=None, review_note=None, review_rounds=0, rework_head=None,
                                   rework_rounds=0, rework_note=None)
        out["new_cycle"] = new_cycle
        return new_cycle


# ── CLI ────────────────────────────────────────────────────────────────────────────────────────────
def status_lines(store, cfg):
    cycle = int(store.meta("cycle") or 1)
    counts = store.counts()
    running = store.items("running")
    local = sum(1 for i in running if i.get("machine") == "local")
    cloud = sum(1 for i in running if i.get("machine") == "cloud")
    limits = cfg.get("limits") or {}
    lines = [
        "Конвейер tAIBE — состояние",
        "  раунд: %d (начат %s), тиков %s, синк %s" % (cycle, store.meta("cycle_started_at", "—"),
                                                    store.meta("ticks", 0), store.meta("last_sync_at", "—")),
        "  пунктов: %s" % ", ".join("%s %d" % (k, counts.get(k, 0)) for k in ("queued", "running", "pr_open", "done", "blocked")),
        "  слоты: локально %d/%d · облако %d/%d" % (local, int(limits.get("local") or 0), cloud, int(limits.get("cloud") or 0)),
    ]
    mem, load = resources.mem_free_pct(), resources.load_per_core()
    lines.append("  Mac: память %s, нагрузка %s/ядро" % ("%d%%" % mem if mem is not None else "—",
                                                     "%.2f" % load if load is not None else "—"))
    glm_ok, glm_why = resources.glm_ok(cfg)
    lines.append("  GLM-ревью: %s" % ("готово" if glm_ok else "ждёт (%s)" % glm_why))
    jobs = store.meta("review_jobs") or {}
    if jobs:
        lines.append("  ревью GLM в работе: %s" % ", ".join("%s (pid %s)" % (k, j.get("pid")) for k, j in jobs.items()))
    for it in store.items("blocked")[:10]:
        lines.append("  blocked · %s — %s" % (it["key"], (it.get("note") or "")[:120]))
    for it in store.items("pr_open")[:10]:
        lines.append("  PR · %s — %s" % (it["key"], it.get("pr_url")))
    events = store.events(5)
    if events:
        lines.append("  события:")
        for ev in events:
            lines.append("    %s %s %s" % (ev.get("at", "")[11:19], ev.get("kind"), ev.get("item_key") or ""))
    return lines


def cmd_status(cfg, args):
    store = open_store(cfg)
    if args.json:
        data = {
            "cycle": store.meta("cycle", 1), "counts": store.counts(), "limits": cfg.get("limits"),
            "items": [{k: it.get(k) for k in ("key", "title", "status", "attempts", "machine", "thread_id", "pr_url", "note")}
                      for it in store.items()],
        }
        print(json.dumps(data, ensure_ascii=False, indent=1))
    else:
        print("\n".join(status_lines(store, cfg)))
    store.close()


def cmd_sync(cfg, args):
    store = open_store(cfg)
    ticker = Ticker(cfg, None, store)
    ticker.ensure_cycle()
    result = ticker.sync()
    print(json.dumps(result, ensure_ascii=False, indent=1))
    print("\n".join(status_lines(store, cfg)))
    store.close()


def cmd_tick(cfg, args):
    store = open_store(cfg)
    ticker = Ticker(cfg, None, store)
    out = ticker.tick(dry=args.dry_run)
    print(json.dumps(out, ensure_ascii=False, indent=1))
    store.close()


def cmd_run(cfg, args):
    store = open_store(cfg)
    ticker = Ticker(cfg, None, store)
    interval = int(args.interval or (cfg.get("cycle") or {}).get("interval_seconds") or 60)
    stop_file = state_dir(cfg) / "stop"
    cycles_done = 0
    limits = cfg.get("limits") or {}
    log("Конвейер запущен (%s): интервал %d с, локально %s, облако %s. Остановка: conveyor.py stop"
        % (Path(__file__).resolve().parent, interval, limits.get("local"), limits.get("cloud")))
    while True:
        if stop_file.exists():
            try:
                stop_file.unlink()
            except OSError:
                pass
            log("— остановка по stop-файлу")
            break
        try:
            out = ticker.tick()
        except KeyboardInterrupt:
            log("— прервано (Ctrl+C)")
            break
        except CapyError as err:
            log("ошибка Capy API: %s" % err)
            out = {"at": now_iso(), "errors": [str(err)]}
        log(json.dumps(out, ensure_ascii=False))
        if args.once:
            break
        if out.get("cycle_done"):
            cycles_done += 1
            log("раунд %s закрыт: done %s, blocked %s, PR %s"
                % (out["cycle_done"].get("cycle"), out["cycle_done"].get("done"),
                   len(out["cycle_done"].get("blocked") or []), len(out["cycle_done"].get("prs") or [])))
            if args.cycles and cycles_done >= args.cycles:
                log("— завершено раундов: %d" % cycles_done)
                break
        time.sleep(interval)
    store.close()


def cmd_stop(cfg, args):
    path = state_dir(cfg) / "stop"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(now_iso(), encoding="utf-8")
    print("остановка запрошена: %s" % path)


def cmd_report(cfg, args):
    store = open_store(cfg)
    ticker = Ticker(cfg, None, store)
    cycle = ticker.ensure_cycle()
    summary = ticker.cycle_summary(cycle)
    summary["in_progress"] = {
        "counts": store.counts(),
        "running_local": sum(1 for i in store.items("running") if i.get("machine") == "local"),
        "running_cloud": sum(1 for i in store.items("running") if i.get("machine") == "cloud"),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    store.close()


def cmd_unblock(cfg, args):
    """Return blocked items to the queue (optionally only notes containing the fragment)."""
    store = open_store(cfg)
    fragment = (args.note or "").lower()
    count = 0
    for it in store.items("blocked"):
        if fragment and fragment not in (it.get("note") or "").lower():
            continue
        store.update_item(it["key"], status="queued", attempts=0, infra_retries=0, thread_id=None, note=None,
                          closed_prs=0, closed_pr_url=None)
        store.event("item_unblock", it["key"])
        count += 1
    store.close()
    print("возвращено в очередь: %d" % count)


def cmd_reconcile(cfg, args):
    """Adopt open PRs that belong to blocked or queued items instead of losing the work already done."""
    store = open_store(cfg)
    prs = open_prs(cfg.get("repo", "agolubenk/taibe"))
    links = pr_links(store.items())
    count = 0
    for it in store.items("blocked") + store.items("queued"):
        if it.get("review_state") == "fail" or it.get("rework_head"):
            continue  # rework after GLM review or a lens/CI return: the old PR is open, it must not be re-adopted
        occupied = {number for key, number in links.items() if key != it["key"]}
        pr, skipped = claim_pr(prs, it["key"], occupied)
        if not pr:
            note = occupied_note(it["key"], skipped)
            if note:
                store.event("pr_occupied", it["key"], {"pr": skipped.get("number"), "note": note})
            continue
        url = pr.get("url")
        store.update_item(it["key"], status="pr_open", pr_url=url, pr_state="open", thread_id=None,
                          note="PR найден сверкой (поток не вернул CONVEYOR_RESULT)",
                          review_state=None, review_note=None, pr_checked_at=None)
        number = pr_number(url)
        if number:
            links[it["key"]] = number
        store.event("item_pr", it["key"], {"pr": url, "adopted": True})
        print("  %s → %s" % (it["key"], url))
        count += 1
    store.close()
    print("принято PR: %d" % count)
    return 0


def cmd_controller(cfg, args):
    """One controller pass over the project threads (archives old conveyor threads; --force ignores every_min)."""
    ticker = Ticker(cfg)
    out = {}
    result = ticker.controller(out, force=True)
    ticker.store.close()
    print(json.dumps(result or {}, ensure_ascii=False))
    return 0


def cmd_move_cards(cfg, args):
    """Move board cards of merged PRs to the final column (repairs cards left in old columns)."""
    store = open_store(cfg)
    moved, approvals, errors = [], [], []
    for it in store.items():
        if it.get("kind") != "card" or it.get("pr_state") != "merged":
            continue
        try:
            res = sources.move_card_to_final(cfg, ROOT, it)
            if res.get("moved"):
                store.event("card_moved", it["key"], res)
                moved.append(it["key"])
            elif res.get("approval"):
                store.event("card_approval", it["key"], res)
                approvals.append(it["key"])
        except Exception as err:  # noqa: BLE001 — report and continue
            errors.append("%s: %s" % (it["key"], err))
    store.close()
    print(json.dumps({"moved": moved, "approvals": approvals, "errors": errors}, ensure_ascii=False))
    return 0 if not errors else 1


def cmd_merge_train(cfg, args):
    """Merge green PRs into the base branch with health checks every N merges (session 29.12)."""
    import merge_train as train_mod
    token = capy_mod.secret((cfg.get("merge_train") or {}).get("queue_token") or "OQ_TOKEN_taibe")
    record = None
    health = None
    if token and not args.dry_run:
        record = lambda pr: train_mod.record_merge(cfg, pr, token)
        health = lambda n: train_mod.record_health(cfg, n, token)
    local_check = None if args.no_local_check else (lambda: train_mod.local_check(ROOT))
    result = train_mod.merge_train(cfg, runner=train_mod.run_gh, record=record, health=health,
                                   local_check=local_check, dry=args.dry_run,
                                   limit=args.limit, root=ROOT)
    print(json.dumps(result, ensure_ascii=False, indent=1))
    return 0


def cmd_doctor(cfg, args):
    lines = ["Конвейер tAIBE — проверка готовности:"]
    ok = True

    key = api_key(cfg)
    lines.append("  %s CAPY_API_KEY: %s" % ("✓" if key else "✗", "найден" if key else "нет (env CAPY_API_KEY или Keychain hr-helper-mcp)"))
    if key:
        try:
            client = CapyClient(key, (cfg.get("capy") or {}).get("api_base", capy_mod.DEFAULT_BASE))
            project = client.find_project((cfg.get("capy") or {}).get("project_code", "TAIB"))
            if project:
                lines.append("  ✓ проект Capy: %s (%s)" % (project.get("name"), project.get("id")))
            else:
                lines.append("  ✗ проект Capy %r не найден" % (cfg.get("capy") or {}).get("project_code"))
                ok = False
        except CapyError as err:
            lines.append("  ✗ Capy API: %s" % err)
            ok = False
    else:
        ok = False

    try:
        cards = sources.fetch_cards(cfg, ROOT)
        lines.append("  ✓ доска t-boards: открытых карточек %d" % len(cards))
    except Exception as err:  # noqa: BLE001 — doctor reports, never dies
        lines.append("  ✗ доска t-boards: %s" % err)
        ok = False

    try:
        gh = subprocess.run(["gh", "auth", "status"], capture_output=True, text=True, timeout=20)
        lines.append("  %s gh CLI: %s" % ("✓" if gh.returncode == 0 else "✗", "авторизован" if gh.returncode == 0 else "нет входа"))
        if gh.returncode != 0:
            ok = False
    except (OSError, subprocess.TimeoutExpired):
        lines.append("  ✗ gh CLI не найден")
        ok = False

    mem, load = resources.mem_free_pct(), resources.load_per_core()
    lines.append("  · Mac: память %s, нагрузка %s/ядро" % ("%d%%" % mem if mem is not None else "—",
                                                       "%.2f" % load if load is not None else "—"))
    glm_ok, glm_why = resources.glm_ok(cfg)
    lines.append("  · GLM-ревью сейчас: %s" % ("готово" if glm_ok else "ждёт (%s)" % glm_why))
    leaves = cfg.get("leaves") or {}
    lines.append("  · сервер листьев: %s" % ("выключен — %s" % leaves.get("why", "") if not leaves.get("available", False) else "включён"))
    lines.append("  · модулей в обходе: %d" % len(cfg.get("modules") or []))
    lines.append("  · лимиты: локально %s, облако %s" % ((cfg.get("limits") or {}).get("local"), (cfg.get("limits") or {}).get("cloud")))
    lines.append("  · state: %s" % state_dir(cfg))
    print("\n".join(lines))
    return 0 if ok else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description="Конвейер tAIBE: циклический прогон задач роем Capy-агентов")
    parser.add_argument("--config", default=CONFIG_PATH)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("doctor")
    sub.add_parser("sync")
    tick = sub.add_parser("tick")
    tick.add_argument("--dry-run", action="store_true")
    run = sub.add_parser("run")
    run.add_argument("--interval", type=int, default=0)
    run.add_argument("--cycles", type=int, default=0, help="остановиться после N закрытых раундов (0 — без конца)")
    run.add_argument("--once", action="store_true", help="один тик и выход")
    status = sub.add_parser("status")
    status.add_argument("--json", action="store_true")
    sub.add_parser("report")
    sub.add_parser("stop")
    unblock = sub.add_parser("unblock")
    unblock.add_argument("--note", default="", help="вернуть только blocked, у которых в заметке есть этот текст")
    sub.add_parser("reconcile")
    sub.add_parser("controller")
    sub.add_parser("move-cards")
    mt = sub.add_parser("merge-train")
    mt.add_argument("--dry-run", action="store_true", help="показать зелёные PR, ничего не вливать")
    mt.add_argument("--limit", type=int, default=0, help="вливать не больше N PR за проход (0 — без ограничения)")
    mt.add_argument("--no-local-check", action="store_true", help="не гонять локальный make check каждые check_every мёржей")

    args = parser.parse_args(argv)
    cfg = load_config(args.config)
    handlers = {"doctor": cmd_doctor, "sync": cmd_sync, "tick": cmd_tick, "run": cmd_run,
                "status": cmd_status, "report": cmd_report, "stop": cmd_stop, "unblock": cmd_unblock,
                "reconcile": cmd_reconcile, "controller": cmd_controller, "move-cards": cmd_move_cards,
                "merge-train": cmd_merge_train}
    return handlers[args.cmd](cfg, args) or 0


if __name__ == "__main__":
    sys.exit(main())
