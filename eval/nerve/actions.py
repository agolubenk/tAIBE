# -*- coding: utf-8 -*-
"""Авто-действия Нерва (П8, П10; d-pipe-nerve, владелец 28.10: «автозапуск и авто-действия делаем»).

1. Предвестник лимита: окно 5 ч израсходовано на warn_at от квоты окна → всем активным ролям «допиши шаг и
   work_state». Квота окна — медиана расхода до сбоя в последних волнах лимита (калибруется сама на каждой волне);
   волна помнит аккаунт входа, квота — по волнам своего аккаунта, без них — по тарифу (account.py, 19.11).
2. Лимит аккаунта сработал → тапы молчат до сброса; Координатору — одна строка.
3. Сброс лимита → активные роли будятся строкой «лимит снят». Если сброс ночью — в начале дня.
4. Недельный лимит → пункт владельцу в очереди (вид check), один на сброс.
Авто-пауза — по расходу и по факту отказа, не по 502: связь 502 с лимитом не доказана.
"""
import json
import os
import time
from datetime import datetime, timedelta, timezone

import account
import budget
import respawn
import sources
import wake
from journal import DIGEST, NERVOUS


def _iso(dt):
    return dt.isoformat(timespec="minutes") if dt else ""


def _write_budget_warn(roles, text, at):
    """OPS-36: метка budget.warn для занятых ролей — файл, который печатает хук context-threshold.py."""
    base = os.environ.get("CTX_BUDGET_DIR") or os.path.join(os.path.expanduser("~"), ".claude", "ctx-budget")
    try:
        os.makedirs(base, mode=0o700, exist_ok=True)
        path = os.path.join(base, "warn.json")
        tmp = path + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({"at": at, "roles": list(roles), "text": text}, fh, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        pass


def _dt(s):
    return datetime.fromisoformat(s) if s else None


def calibrate_waves(ctx, meter, days=7):
    """Волны лимита окна за прошедшие дни: [{hit, reset, usd}], по одной на сброс."""
    out = []
    for ts, kind, reset in budget.find_limits(ctx.projects_root, ctx.now - timedelta(days=days), ctx.tz):
        if kind != "session" or not reset:
            continue
        out.append({"hit": _iso(ts.astimezone(ctx.tz)), "reset": _iso(reset),
                    "usd": round(meter.total(reset - timedelta(hours=5), ts), 2)})
    return out


def quota5(st, cfg, acct=account.CURRENT):
    """Квота окна 5 ч: по волнам аккаунта входа, без них — по волнам других, пересчитанным по тарифу (account.quota).
    Источник квоты — в st["quota_src"]: account · tier · all · default."""
    if acct is account.CURRENT:
        acct = account.observe(st, time.time())
    q, st["quota_src"] = account.quota(st["waves"], cfg["budget"]["waves_for_quota"], acct)
    return q if q else cfg["budget"]["quota5h_default"]


def window_quota(st, cfg, meter, now_l):
    """(начало окна 5 ч, квота-оценка, квота по своему тарифу или None) — SE-225."""
    acct = account.observe(st, now_l.timestamp())
    mark, exact = account.anchor(st["waves"], acct, now_l.timestamp())
    seen, key, bound = st.get("window") or {}, [acct["id"], acct["tier"]] if acct else None, None
    if seen and seen["start"] >= (mark or 0):  # отказа с тех пор не было: дальше от прошлого окна, а не от сброса —
        mark, exact = seen["start"], seen["exact"]  # иначе через keep_days без отказа окно снова терялось бы
        bound = seen["bound"] if seen["key"] == key else None
    ws, exact, passed = budget.windows(meter, now_l, datetime.fromtimestamp(mark, now_l.tzinfo) if mark else None, exact)
    # Начало угадано — 5 ч накрывают не больше двух настоящих окон, и в одном из них не меньше половины расхода.
    bound = max([usd if sure else usd / 2 for start, usd, sure in passed if account.whole(acct, start.timestamp())] +
                ([bound] if bound else []), default=None)
    if ws < now_l:
        st["window"] = {"start": ws.timestamp(), "exact": exact, "bound": bound, "key": key}
    gate_q, src = account.known(st["waves"], cfg["budget"]["waves_for_quota"], acct, bound)
    est = quota5(st, cfg, acct)
    if src == "account" or (src == "bound" and gate_q >= est):
        est = gate_q
    if gate_q:
        st["quota_src"] = src
    return ws, est, gate_q


EVOLVE_DIR = os.path.expanduser(os.environ.get("EVOLVE_STATE_DIR") or "~/.claude/evolve")  # как daily_steps.STATE_DIR


def product_roots(ctx):
    """{slug: repo_root} всех продуктов instances/, и неактивных: их сессии тоже тратят окно (SE-66). Сломанный
    instances/ не останавливает бюджет: тогда только свой продукт, остальное — unattributed."""
    try:
        import products
        _, items = products.load()
        return {slug: d["repo_root"] for slug, d in items.items()}
    except (ImportError, OSError, ValueError, KeyError):
        return {ctx.cfg.get("slug") or "default": ctx.cfg.get("repo_root")}


def product_shares(meter, st_meter, share5, q, ws, now_l, evolve_dir=EVOLVE_DIR):
    """Поля mode.json о долях окна по продуктам (SE-66). Сначала только измерение: решения режима от них не зависят,
    поэтому сбой здесь режим и лимит не держит — вместо долей в mode.json причина (share5_by_error)."""
    try:
        by = meter.by_product(ws, now_l)
        overhead, unknown = budget.evolve_overhead(evolve_dir, ws, now_l)
        out = {"share5_by": budget.shares(share5, by, overhead, q)}
        if unknown:
            out["overhead_unknown"] = unknown
        since = _dt(st_meter.get("products_from"))
        if since:
            out.update(products_from=_iso(since.astimezone(now_l.tzinfo)), products_partial=since > ws)
        return out
    except Exception as e:  # noqa: BLE001 — измерение не валит poll_budget до write_mode
        return {"share5_by_error": f"{type(e).__name__}: {e}"[:200]}


def poll_budget(ctx):
    cfg = ctx.cfg
    b = cfg["budget"]
    st = ctx.state.setdefault("budget", {"meter": {}, "waves": [], "limit": None, "checked": "", "warned": ""})
    meter = budget.Meter(st["meter"], products=budget.Products(product_roots(ctx)))
    limits = meter.update(ctx.projects_root, ctx.now)
    if not st["waves"] and not st.get("calibrated"):
        st["waves"] = calibrate_waves(ctx, meter)
        st["calibrated"] = _iso(ctx.now)
    now_l = ctx.now.astimezone(ctx.tz)
    since = _dt(st["checked"]) or ctx.now - timedelta(minutes=b.get("first_pass_minutes", 30))
    for ts, text in limits:
        if ts >= since - timedelta(minutes=2):
            _on_limit(ctx, st, meter, ts, text)
    st["checked"] = _iso(ctx.now)

    lim = st.get("limit")
    if lim:
        hit = _dt(lim["hit"]) or now_l
        early = meter.total(hit + timedelta(minutes=2), now_l) >= b.get("lift_usd", 0.05)
        if now_l >= _dt(lim["resume"]) or early:
            why = "запросы снова проходят — похоже, сменили аккаунт" if early and now_l < _dt(lim["resume"]) \
                else f"сброс {lim['reset'][11:16]}"
            roles = wake.resume_roles(ctx, lim["hit"])
            ctx.emit_account(f"limit:resume:{lim['reset']}", "limit.resume", NERVOUS, roles,
                     f"лимит снят ({why}): продолжай с work_state", "budget")
            st["limit"] = None
            # Сброс прошёл — Esc, и ночью тоже (resume там 08:30, а подъём идёт веткой early). До сброса — смена
            # аккаунта владельцем (SE-187 A): Esc своим ключом, а в сброс — ещё раз (подъём был ложный — роль снова
            # в меню): ключи подъёмов разные, Esc сброса не съеден.
            if now_l >= _dt(lim["reset"]):
                wake.start(ctx, st, lim["reset"], lim["hit"], lim["reset"], f"сброс {_dt(lim['reset']):%d.%m %H:%M}")
            else:
                wake.start(ctx, st, f"early:{lim['hit']}", lim["hit"], lim["reset"], f"ранний подъём (лимит "
                           f"{lim['hit'][11:16]}, сброс {_dt(lim['reset']):%d.%m %H:%M})")
                st.setdefault("unstick_due", []).append({"reset": lim["reset"], "hit": lim["hit"]})
            if ctx.deliver and b.get("respawn", True):
                respawn.on_reset(ctx, st, lim)
            lim = None
    wake.due(ctx, st, now_l)
    if ctx.deliver and b.get("respawn", True):
        respawn.tick(ctx, st, now_l)

    ws, q, gate_q = window_quota(st, cfg, meter, now_l)
    used = meter.total(ws, now_l)
    share5 = used / q if q else None  # оценка: предвестник, пачки, очередь подъёма
    warned = _dt(st.get("warned"))
    if (share5 is not None and share5 >= b["warn_at"] and not lim
            and (not warned or now_l - warned >= timedelta(hours=5))):
        roles = sources.active_roles(ctx) or ["coord"]
        warn_roles = sorted(set(roles + [r for p in (getattr(ctx, "peers", None) or {}).values()
                                         for r in sources.active_roles(p)]))
        warn_text = (f"окно 5 ч израсходовано на {round(share5 * 100)}% (${used:.0f} из ~${q:.0f} до прошлых "
                     f"сбоев): допиши шаг, запиши work_state, тяжёлое не начинай")
        ctx.emit_account(f"budget:warn:{_iso(now_l)}", "budget.warn", NERVOUS, ["coord"], warn_text, "budget")
        st["warned"] = _iso(now_l)
        _write_budget_warn(warn_roles, warn_text, _iso(now_l))
    wake.step(ctx, st, now_l, share5 is not None and share5 >= b["warn_at"])
    mode = budget.decide_mode(now_l, share5, _dt(lim["resume"]) if lim else None, cfg)
    # Предел задач (WIP) читает share5: только по данным своего тарифа, иначе null — «меньше 0.70» не выполнено.
    mode.update(share5=round(used / gate_q, 3) if gate_q else None, share5_est=mode["share5"],
                quota_src=st["quota_src"])
    mode.update(quota5=round(q, 1), used5=round(used, 1), window_from=_iso(ws),
                week_usd=round(meter.total(budget.week_start(now_l, *_week(cfg), _week_anchor(st, ctx.journal))), 1),
                at=_iso(now_l))
    mode.update(product_shares(meter, st["meter"], share5, q, ws, now_l))
    ctx.write_mode(mode)


def _week(cfg):
    w = cfg["budget"]["week_reset"]
    hh, mm = (int(x) for x in w["time"].split(":"))
    return w["weekday"], hh, mm


def _week_anchor(st, journal=None):
    """Наблюдённый сброс недельной квоты: из состояния или из журнала (ключи limit:weekly:<сброс>); иначе None —
    начало недели по календарю (SE-224: календарь Thu 19:00 устарел, а неделя Claude сбрасывается своим временем)."""
    known = _dt(st.get("week_reset_at"))
    if known:
        return known
    out = None
    for k in getattr(journal, "keys", ()):
        if isinstance(k, str) and k.startswith("limit:weekly:"):
            t = _dt(k.split("limit:weekly:", 1)[1])
            if t and (out is None or t > out):
                out = t
    return out



def _on_limit(ctx, st, meter, ts, text):
    m = budget.LIMIT_RE.search(text)
    if not m:
        return
    kind = "weekly" if "weekly" in m.group(1).lower() else "session"
    ts_l = ts.astimezone(ctx.tz)
    reset = budget.parse_reset(m.group(2), ts_l)
    if not reset:
        return
    if kind == "weekly":
        st["week_reset_at"] = _iso(reset)
    key = f"limit:{kind}:{_iso(reset)}"
    if key in ctx.journal.keys:
        return
    ctx.emit_account(key, "limit.hit", NERVOUS, ["coord"],
             f"лимит аккаунта ({'неделя' if kind == 'weekly' else 'окно 5 ч'}) в {ts_l:%H:%M}: команда стоит до "
             f"{reset:%d.%m %H:%M}, Нерв разбудит роли сам", "budget")
    if kind == "session" and all(w.get("reset") != _iso(reset) for w in st["waves"]):
        wave = {"hit": _iso(ts_l), "reset": _iso(reset), "usd": round(meter.total(reset - timedelta(hours=5), ts), 2)}
        acct = account.observe(st, ctx.now.timestamp())
        if acct and acct["since"] <= ts.timestamp():  # вход сменили позже отказа — чей отказ, не знаем: без метки
            wave.update(acct=acct["id"], mult=acct["mult"])
            if account.whole(acct, (reset - timedelta(hours=5)).timestamp()):  # тариф сменили посреди окна — без метки
                wave["tier"] = acct["tier"]
        st["waves"].append(wave)
        st["waves"] = st["waves"][-50:]
    resume = budget.resume_at(reset, ctx.cfg)
    cur = st.get("limit")
    if not cur or _dt(cur["resume"]) < resume:
        st["limit"] = {"kind": kind, "hit": _iso(ts_l), "reset": _iso(reset), "resume": _iso(resume)}
    if kind == "weekly" and ctx.cfg["queue"]["owner_items"] and ctx.deliver:
        owner_item(ctx, f"c-nerve-weekly-{reset:%Y%m%d}",
                   f"Нерв: недельный лимит Claude исчерпан, сброс {reset:%d.%m %H:%M}",
                   f"Отказ «hit your weekly limit» в {ts_l:%d.%m %H:%M}. Команда стоит до сброса.\n\n"
                   f"Нерв сам разбудит активные роли в {resume:%d.%m %H:%M}. Если нужен другой аккаунт раньше — "
                   f"переключите и отметьте «сделано».")


def owner_item(ctx, iid, title, body, cmd=""):
    """Пункт владельцу: сначала GET — существующий не перезаписывается. cmd — одна команда владельцу."""
    base = f"{ctx.cfg['queue']['url'].rstrip('/')}/api/oq/v1/db/items/{iid}"
    hdr = f"Authorization: Bearer {ctx.oq_token()}\n"
    code, out, _ = sources.run(["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "-m", "20", "-H", "@-", base],
                               stdin=hdr)
    if out.strip() == "200":
        return False
    data = {"data": {"kind": "check", "title": title[:200], "body": body, "added": ctx.now.astimezone(ctx.tz).strftime(
        "%Y-%m-%d"), "source": "nerve (supertick-eval/nerve, демон на Mac)", **({"cmd": cmd} if cmd else {})}}
    payload = os.path.join(ctx.state_dir, f"oq-{iid}.json")
    with open(payload, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    try:
        code, out, err = sources.run(["curl", "-sS", "-f", "-m", "20", "-X", "PUT", "-H", "@-", "-H",
                                      "Content-Type: application/json", "--data-binary", f"@{payload}", base],
                                     stdin=hdr)
    finally:
        os.remove(payload)
    if code != 0:
        raise RuntimeError(f"очередь PUT {iid}: {err.strip()[:120]}")
    return True


def utcnow():
    return datetime.now(timezone.utc)
