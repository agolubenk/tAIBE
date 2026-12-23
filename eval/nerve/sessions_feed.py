"""OPS-107: снимок сессий и агентов Mac для секции «Сессии» на /queue (решение владельца d-taibe-sessions-feed-0212 = a:
метаданные и карточка, субагенты числом). Ноль токенов модели: всё — из состояния Mac, которое уже есть.

- Сессии: живые процессы claude внутри корней продуктов (`lineage_reap.scan`, как `team_status.py`): имя (`--name`),
  линия, статус, старт и последняя активность (`~/.claude/sessions/<pid>.json`). Роль и продукт — по геному в
  аргументах; сессия без роли (владельца) — в `other` продукта своей папки.
- Контекст: `s` из `~/.claude/ctx-budget/sessions/<sid>.json` (`eval/tools/ctx_budget.py`: 1.0 — точка автосжатия
  W_eff, передача — с 0.85), если запись не старше транскрипта; иначе та же формула по хвосту транскрипта
  (`ctx_budget.last_answer`, окно `session_window`, W_eff по выученным параметрам) — только при новом mtime; нет — null.
- Субагенты: файлы `agent-*.jsonl` в `<проект>/<sid>/subagents/`, менявшиеся за SUB_FRESH_S, — числом.
- Карточка роли: ключ (`SE-219`) или PR (`#574`) из последнего задания (assign, lens) этой роли в журнале Нерва.
- Цепочка роли: сессия, которой не стало, а у роли есть наследник её линии, остаётся в цепочке закрытой (END_KEEP_S);
  между соседними сессиями — передача: время старта наследника, причина «ctx» (у предшественника s ≥ 0.85) и приём.

В снимке нет свободного текста: только ключи, числа и строки по шаблонам (их же проверяет консоль,
`infra/ops-console/server/queue/sessions.ts`, лишнее поле — 400). Текст промптов, пути и заметки не читаются в снимок.
Публикация — PUT /api/oq/v1/sessions из прохода Нерва (`sources.poll_system`): срез каждого продукта — его токеном
(токен видит свой продукт), когда срез изменился или прошло HEARTBEAT_S — страница по времени отметки продукта видит,
что Mac на связи.
"""
import glob
import hashlib
import importlib.util
import json
import os
import re
import time
from datetime import datetime
from pathlib import Path

import sources
from journal import read_from

FEED_API = "/api/oq/v1/sessions"
CARD_RE = re.compile(r"(?<![A-Za-z0-9-])([A-Z]{2,6}-\d{1,6})(?!\d)")
NAMED_RE = re.compile(r"(?:card|карточк[а-я]*)\s+([A-Z]{2,6}-\d{1,6})(?!\d)", re.I)
NOT_CARDS = {"AC", "GHSA", "HTTP", "ISO", "PR", "SHA", "UTF"}  # критерии приёмки, советы GitHub, стандарты
PR_RE = re.compile(r"(?<![\w#])#(\d{2,6})(?!\d)")
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,39}$")
LINE_RE = re.compile(r"^r(\.[a-z0-9]{1,12}){1,30}$")
ROLE_RE = re.compile(r"^[a-z][a-z0-9-]{1,20}$")
STATUSES = ("busy", "idle", "waiting", "shell")
TASK_KINDS = ("assign", "lens")
HANDOFF_AT = 0.85            # ctx_budget.FLOOR
FRESH_S = 120                # запись хука ctx_budget моложе транскрипта не больше чем на это — верна
SUB_FRESH_S = 120
HEARTBEAT_S = 240
RETRY_MAX_S = 1800   # сбой PUT: повтор через 60 с, затем пауза удваивается до 30 мин (не стучать в консоль без маршрута)
END_KEEP_S = 12 * 3600
JOURNAL_TAIL = 512 * 1024    # первый проход читает только хвост журнала
WT_GC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools", "wt_gc.py")
MAX_CHAIN, MAX_OTHER, MAX_ROLES = 3, 12, 12


def clean(pattern, value):
    value = value if isinstance(value, str) else ""
    return value if pattern.fullmatch(value) else ""


def card_of(text):
    """Карточка задания: «card KEY» → первый ключ не из NOT_CARDS → первый PR; пусто — ничего."""
    text = text if isinstance(text, str) else ""
    m = NAMED_RE.search(text)
    if m:
        return m.group(1)
    for m in CARD_RE.finditer(text):
        if m.group(1).split("-", 1)[0] not in NOT_CARDS:
            return m.group(1)
    m = PR_RE.search(text)
    return f"#{m.group(1)}" if m else ""


_CTX = {}  # путь транскрипта → (mtime, s): хвост читается только при новом mtime
_SEEN = set()  # транскрипты сессий текущего снимка


def ctx_share(dirs, cwd, sid):
    """Доля контекста сессии (s ctx_budget): запись хука, если она не старше транскрипта на FRESH_S, иначе по хвосту
    транскрипта. None — нет ни того, ни другого."""
    path = os.path.join(dirs["projects"], re.sub(r"[^A-Za-z0-9]", "-", cwd or ""), sid + ".jsonl")
    _SEEN.add(path)
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        mtime = None
    try:
        with open(os.path.join(dirs["budget"], "sessions", sid + ".json"), encoding="utf-8") as f:
            d = json.load(f)
        s, ts = d.get("s"), d.get("ts") or 0
        if isinstance(s, (int, float)) and (mtime is None or ts >= mtime - FRESH_S):
            return _share(s)
    except (OSError, ValueError, AttributeError):
        pass
    if mtime is None:
        return None
    hit = _CTX.get(path)
    if hit and hit[0] == mtime:
        return hit[1]
    s = _share(_measure(path, cwd))
    _CTX[path] = (mtime, s)
    return s


def _share(s):
    return round(float(s), 3) if isinstance(s, (int, float)) and 0 <= s <= 2 else None


def _measure(path, cwd):
    """s по хвосту транскрипта — та же формула, что у ctx_budget (U / W_eff), без записи его состояния."""
    import ctx_budget as B
    u, model, _ = B.last_answer(Path(path))
    if not u:
        return None
    window, _src = B.session_window(u, model, project_dir=cwd or None, use_env=False)
    weff, _wsrc = B.w_eff(window, B.load_params())
    return u / weff if weff else None


def subagents(projects_root, cwd, sid, now):
    """Субагенты сессии, писавшие транскрипт за SUB_FRESH_S. Папка проекта — путь запуска, не-буквы → «-»."""
    d = os.path.join(projects_root, re.sub(r"[^A-Za-z0-9]", "-", cwd or ""), sid, "subagents")
    n = 0
    for p in glob.glob(os.path.join(d, "agent-*.jsonl")):
        try:
            n += os.path.getmtime(p) >= now - SUB_FRESH_S
        except OSError:
            continue
    return min(n, 99)


def session_file(sessions_dir, pid):
    try:
        with open(os.path.join(sessions_dir, f"{pid}.json"), encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return {}
    return d if isinstance(d, dict) else {}


def session_view(row, meta, dirs, now):
    sid = str(meta.get("sessionId") or "")
    sid = sid if re.fullmatch(r"[0-9a-f-]{36}", sid) else ""
    last = max(meta.get("updatedAt") or 0, meta.get("statusUpdatedAt") or 0) / 1000.0
    status = row["status"] if row.get("status") in STATUSES else ""
    return {"name": clean(NAME_RE, row.get("name")), "line": clean(LINE_RE, row.get("line")), "status": status,
            # t1 — начало простоя: у работающей сессии его нет, снимок не меняется на каждом её шаге
            "t0": int((meta.get("startedAt") or 0) / 1000) or None,
            "t1": int(last) or None if status in ("idle", "waiting") else None,
            "ctx": ctx_share(dirs, row.get("cwd"), sid) if sid else None,
            "sub": subagents(dirs["projects"], row.get("cwd"), sid, now) if sid else 0, "end": None}


def product_of(row, roots, default):
    """(slug, роль) сессии: у роли — продукт генома ('' — по умолчанию); без роли — продукт из начала имени
    («hr-helper-session-…»), иначе корень папки (самый длинный)."""
    if row.get("role"):
        return row.get("product") or default, row["role"]
    name = str(row.get("name") or "")
    for slug, _ in sorted(roots, key=lambda x: -len(x[0])):
        if name.startswith(slug + "-"):
            return slug, None
    best, n = None, -1
    for slug, root in roots:
        if (row.get("cwd") == root or str(row.get("cwd") or "").startswith(root + "/")) and len(root) > n:
            best, n = slug, len(root)
    return best, None


def build(rows, roots, default, order, dirs, cards, keep, now):
    """Снимок {"v": 1, "products": [...]}. keep — прошлые сессии ролей (меняется на месте): закрытые с наследником."""
    _SEEN.clear()
    by = {slug: {"slug": slug, "roles": {}, "other": []} for slug, _ in roots}
    for r in rows:
        slug, role = product_of(r, roots, default)
        if slug not in by:
            continue
        view = session_view(r, session_file(dirs["sessions"], r["pid"]), dirs, now)
        view["ack"] = r.get("ack") == "ack"
        if role and ROLE_RE.fullmatch(role):
            by[slug]["roles"].setdefault(role, []).append(view)
        elif len(by[slug]["other"]) < MAX_OTHER:
            by[slug]["other"].append({k: v for k, v in view.items() if k != "ack"})
    out = []
    for slug, _ in roots:
        p = by[slug]
        roles = []
        for role in sorted(set(p["roles"]) | {k.split("|", 1)[1] for k in keep if k.startswith(slug + "|")},
                           key=lambda x: (order.index(x) if x in order else len(order), x)):
            roles.append(chain(slug, role, p["roles"].get(role, []), cards.get(slug, {}).get(role), keep, now))
        out.append({"slug": slug, "roles": [r for r in roles if r["chain"]][:MAX_ROLES],
                    "other": sorted(p["other"], key=lambda s: -(s["t0"] or 0))})
    for path in set(_CTX) - _SEEN:  # сессии нет — её замер не нужен: кэш не растёт за жизнь демона
        del _CTX[path]
    return {"v": 1, "products": out}


def chain(slug, role, live, card, keep, now):
    """Цепочка роли: закрытый предшественник (если был) и живые сессии по поколениям; передачи между соседями."""
    live = sorted(live, key=lambda s: (s["line"].count("."), s["t0"] or 0))
    k = f"{slug}|{role}"
    seen = keep.setdefault(k, {"live": [], "ended": []})
    lines = {s["line"] for s in live if s["line"]}
    for old in seen["live"]:
        if old["line"] and old["line"] not in lines and any(x.startswith(old["line"] + ".") for x in lines):
            seen["ended"].append(dict(old, status="", end=int(now), ack=True))
    seen["ended"] = [s for s in seen["ended"] if now - s["end"] < END_KEEP_S
                     and s["line"] not in lines][-(MAX_CHAIN - 1):]
    seen["live"] = [dict(s) for s in live]
    if not live:
        keep.pop(k, None)
    items = (seen["ended"] if live else []) + live
    items = items[-MAX_CHAIN:]
    hand = [{"at": nxt["t0"], "why": "ctx" if (prev["ctx"] or 0) >= HANDOFF_AT else "",
             "ack": "gone" if prev["end"] else "ack" if prev.get("ack") else "wait"}
            for prev, nxt in zip(items, items[1:])]
    c, at = (card or ["", None])
    return {"role": role, "card": c, "cardAt": at, "chain": [{x: v for x, v in s.items() if x != "ack"} for s in items],
            "hand": hand}


def read_cards(paths, st):
    """Последняя карточка каждой роли из новых записей журналов продуктов. st — {"off": {slug: n}, "cards": {...}}."""
    offs, cards = st.setdefault("off", {}), st.setdefault("cards", {})
    for slug, path in paths.items():
        try:
            size = os.path.getsize(path)
        except OSError:
            continue
        off = offs.get(slug)
        if off is None or off > size:
            off = max(0, size - JOURNAL_TAIL)
        recs, offs[slug] = read_from(path, off)
        for r in recs:
            if r.get("kind") not in TASK_KINDS:
                continue
            key = card_of(r.get("text"))
            if not key:
                continue
            for role in r.get("to") or []:
                if isinstance(role, str) and ROLE_RE.fullmatch(role):
                    cards.setdefault(slug, {})[role] = [key, _epoch(r.get("ts"))]
    return cards


def _epoch(ts):
    try:
        return int(datetime.fromisoformat(str(ts)).timestamp())
    except ValueError:
        return None


def due(st, snap, now):
    """Публиковать: снимок изменился или прошло HEARTBEAT_S. Хэш — без времени, оно в отметке консоли."""
    h = hashlib.sha256(json.dumps(snap, sort_keys=True).encode()).hexdigest()[:16]
    if h != st.get("hash") or now - (st.get("sent") or 0) >= HEARTBEAT_S:
        return h
    return ""


def put(ctx, snap):
    url = ctx.cfg["queue"]["url"].rstrip("/") + FEED_API
    payload = os.path.join(ctx.state_dir, "sessions-feed.json")
    with open(payload, "w", encoding="utf-8") as f:
        json.dump(snap, f, separators=(",", ":"))
    try:
        code, out, err = sources.run(["curl", "-sS", "-f", "-m", "20", "-X", "PUT", "-H", "@-", "-H",
                                       "Content-Type: application/json", "--data-binary", f"@{payload}", url],
                                      stdin=f"Authorization: Bearer {ctx.oq_token()}\n")
    finally:
        os.remove(payload)
    if code != 0:
        raise RuntimeError(f"PUT {FEED_API}: {err.strip()[:120]}")
    try:
        took = json.loads(out).get("products") or []
    except (ValueError, AttributeError):
        took = []
    want = [p["slug"] for p in snap["products"]]
    if not set(want) <= set(took):
        raise RuntimeError(f"PUT {FEED_API}: консоль не приняла {','.join(want)} — токен продукта их не видит")


_WT = []  # модуль wt_gc, загруженный один раз за жизнь демона
WT_TTL_S = 300   # счёт worktree живёт 5 мин: git — не каждый проход, зависший git держит ленту не чаще раза в 5 мин
STAT_AT_S = 300  # время счёта PR — с точностью 5 мин: иначе оно меняет хэш среза каждый проход GitHub (PUT раз в 60 с)
_WT_CACHE = {}   # repo_root → (время счёта, (wt, предел))


def _wt_gc():
    if not _WT:
        spec = importlib.util.spec_from_file_location("wt_gc", WT_GC)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _WT.append(mod)
    return _WT[0]


def _wt_count(repo, now):
    hit = _WT_CACHE.get(repo)
    if hit and now - hit[0] < WT_TTL_S:
        return hit[1]
    try:
        val = (_wt_gc().count(repo), _wt_gc().LIMIT)
    except Exception:  # noqa: BLE001 — счёт необязателен: лента сессий уходит и без него
        val = (None, 10)
    _WT_CACHE[repo] = (now, val)
    return val


def dev_stats(ctx, now=None):
    """OPS-129: открытые worktree и PR продукта — плитки «Хода работ» на /queue. worktree — wt_gc.count копии продукта
    (без основного checkout и prunable), PR — счёт последнего прохода GitHub этого продукта (gh_source: state
    github.open), без нового вызова gh. Не прочиталось — null, плитка покажет «—»."""
    wt, limit = _wt_count(ctx.cfg["repo_root"], time.time() if now is None else now)
    gh = (ctx.state.get("github") or {}).get("open") or {}
    prs = gh.get("n") if isinstance(gh.get("n"), int) else None
    at = gh.get("at") // STAT_AT_S * STAT_AT_S if prs is not None and isinstance(gh.get("at"), int) else None
    return {"wt": wt, "wtLimit": limit, "prs": prs, "prsAt": at}


def publish(ctx, scan=None, now=None):
    """Проход Нерва по умолчанию: снимок всех продуктов один раз, PUT среза каждого продукта его токеном (токен продукта
    видит только свой продукт), если срез изменился или пора отметиться. Продукт без сессий — пустой срез: консоль
    видит, что Mac на связи. Сбой одного продукта не мешает другим; сбои — одним исключением в конце.
    scan() → (rows, roots, default, order). Возвращает отправленные продукты."""
    now = time.time() if now is None else now
    st = ctx.state.setdefault("sessions_feed", {})
    rows, roots, default, order = (scan or scan_mac)()
    ctxs = {ctx.cfg.get("slug") or default: ctx, **(ctx.peers or {})}
    home = os.path.expanduser("~")
    dirs = {"sessions": os.path.join(home, ".claude", "sessions"),
            "budget": os.environ.get("CTX_BUDGET_DIR") or os.path.join(home, ".claude", "ctx-budget"),
            "projects": os.path.join(home, ".claude", "projects")}
    cards = read_cards({slug: c.journal.path for slug, c in ctxs.items()}, st)
    snap = build(rows, roots, default, order, dirs, cards, st.setdefault("keep", {}), now)
    parts = {p["slug"]: p for p in snap["products"]}
    sent, errors, marks = [], [], st.setdefault("sent", {})
    for slug, c in ctxs.items():
        prod = dict(parts.get(slug) or {"slug": slug, "roles": [], "other": []}, stats=dev_stats(c, now))
        part = {"v": 1, "products": [prod]}
        mark = marks.setdefault(slug, {})
        if now < (mark.get("retry_at") or 0):
            continue
        h = due(mark, part, now)
        if not h:
            continue
        try:
            put(c, part)
        except Exception as e:  # noqa: BLE001 — сбой продукта не мешает отправить остальные
            fails = min((mark.get("fails") or 0) + 1, 16)
            mark.update(fails=fails, retry_at=int(now) + min(60 * 2 ** (fails - 1), RETRY_MAX_S))
            errors.append(f"{slug}: {e}")
            continue
        mark.update(hash=h, sent=int(now))
        mark.pop("fails", None)
        mark.pop("retry_at", None)
        sent.append(slug)
    if errors:
        raise RuntimeError("; ".join(errors))
    return sent


def scan_mac():
    import lineage as L
    import lineage_reap as R
    import team_status as T
    roots = [(slug, T.product_root(root)) for slug, root in T.product_roots()]
    _, rows = R.scan(L.Sys(), idle_hours=24.0, include_waiting=True, roots=[r for _, r in roots])
    return [r for r in rows if R.under(r["cwd"], [x for _, x in roots])], roots, roots[0][0] if roots else "", \
        list(T.ORDER)
