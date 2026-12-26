# -*- coding: utf-8 -*-
"""Аккаунт Claude Code, на котором сейчас идёт команда: короткий id и множитель тарифа.

Зачем: квота окна 5 ч — медиана волн лимита. Волны одного аккаунта не годятся для другого: 18–19.11 после смены
Max 20x → Max 5x квота осталась ~$165 (медиана волн 20x), а окно кончалось на $28 и $45 — предвестник на 80 % не
сработал ни разу, 11 ролей съели окно за 15 мин. Волна теперь помнит аккаунт, квота берётся по своему аккаунту, а без
его волн — по волнам других, пересчитанным по множителю тарифа (`default_claude_max_20x` → 20, `…_5x` → 5).

Источник — `~/.claude.json`, поле `oauthAccount` (его пишет `/login`; путь — `$NERVE_CLAUDE_JSON`, для тестов). В
состояние Нерва идёт только sha256(accountUuid)[:12] и множитель: ни email, ни имени. Файла или поля нет — None:
квота считается по всем волнам, как до разделения.

SE-225: лимит одного аккаунта тоже меняется (22.12: волны $41–45 → $113–135), и не у каждого тарифа есть «NNx». Волна
помнит ещё метку тарифа (`tier` — поля тарифа из файла как есть), и для предела задач (`share5`) годится только квота
из данных своей метки (`known`). Пересчёт по множителю и волны без метки — оценка (`quota`): по ней идут предвестник,
режим пачек и очередь подъёма.
"""
import hashlib
import json
import os
import re
from datetime import datetime

import budget

ENV = "NERVE_CLAUDE_JSON"
CURRENT = object()  # значение по умолчанию у actions.quota5: прочитать аккаунт входа
TIER_RE = re.compile(r"(\d+)x(?:$|[^a-z0-9])")
PRO_RE = re.compile(r"(?:^|_)pro(?:$|_)")
TIER_KEYS = ("organizationType", "organizationRateLimitTier", "seatTier", "userRateLimitTier")
SLACK_S = 15 * 60  # начало окна округлено вниз до 10 мин, а вход Нерв видит на своём проходе


def path():
    return os.environ.get(ENV) or os.path.expanduser("~/.claude.json")


def tier_mult(tier):
    """Множитель окна по `organizationRateLimitTier`: «…_max_20x» → 20, «…_max_5x» → 5, «…pro…» → 1, иначе None."""
    if not isinstance(tier, str):
        return None
    m = TIER_RE.search(tier.lower())
    if m:
        return int(m.group(1)) or None
    return 1 if PRO_RE.search(tier.lower()) else None


def label(a):
    """Метка тарифа из полей `oauthAccount`; None — ни одного поля нет."""
    parts = [a.get(k) if isinstance(a.get(k), str) else "" for k in TIER_KEYS]
    return "/".join(parts) if any(parts) else None


def current(p=None):
    """{"id": 12 hex, "mult": int|None, "tier": метка|None} аккаунта входа или None (файла нет, не JSON, нет
    accountUuid). Pro виден только в organizationType: его organizationRateLimitTier — «default_claude_ai»."""
    try:
        with open(p or path(), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    a = data.get("oauthAccount") if isinstance(data, dict) else None
    if not isinstance(a, dict):
        return None
    uid = a.get("accountUuid")
    if not isinstance(uid, str) or not uid:
        return None
    return {"id": hashlib.sha256(uid.encode("utf-8")).hexdigest()[:12],
            "mult": tier_mult(a.get("organizationRateLimitTier")) or tier_mult(a.get("organizationType")),
            "tier": label(a)}


def observe(st, now_ts, p=None):
    """Аккаунт входа и `since` — когда Нерв увидел его первым (st["acct_seen"]; mtime ~/.claude.json не годится:
    Claude Code пишет файл постоянно). Зовётся каждый проход бюджета, поэтому `since` точен до прохода: отказ не
    старше `since` — уже на этом аккаунте; старше — до смены входа, чей он — не знаем. `tier_since` — то же для метки
    тарифа; `switched` — до этого входа Нерв видел другой."""
    a = current(p)
    seen = st.get("acct_seen") or {}
    if not a:  # файл пишется в этот миг или его нет: последний виденный вход, если был
        return dict(seen) if seen.get("id") else None
    if any(seen.get(k) != a[k] for k in ("id", "mult", "tier")):
        same = seen.get("id") == a["id"]
        seen = st["acct_seen"] = dict(
            a, since=seen["since"] if same else now_ts,
            tier_since=seen["tier_since"] if same and "tier_since" in seen and seen.get("tier") == a["tier"] else now_ts,
            switched=bool(seen.get("switched")) if same else bool(seen.get("id")))
    return dict(seen)


def whole(acct, start_ts):
    """Окно с началом start_ts целиком прошло на этом аккаунте и этой метке тарифа."""
    return bool(acct and acct.get("tier") and max(acct["since"], acct["tier_since"]) <= start_ts + SLACK_S)


def anchor(waves, acct, now_ts):
    """(ts, верно ли): откуда считать окна — последний прошедший сброс или отказ. Если вход сменили после отказа,
    сброс старого аккаунта не в счёт: точка — сам вход. Верно — только сброс своего аккаунта."""
    marks = []
    switch = acct["since"] if acct and acct.get("switched") else None
    if switch is not None:
        marks.append((switch, False))
    for w in waves:
        hit, reset = (datetime.fromisoformat(w[k]).timestamp() if w.get(k) else None for k in ("hit", "reset"))
        if hit is not None:
            marks.append((hit + 120, False))  # хвост ответов в минуту отказа — ещё старое окно
        if reset is not None and not (switch is not None and hit is not None and hit < switch):
            marks.append((reset, True))
    marks = [m for m in marks if m[0] <= now_ts]
    return max(marks) if marks else (None, False)


def known(waves, n, acct, bound=None):
    """(квота, источник) только по данным своей метки тарифа; (None, "unknown") — их нет.
    bound — наибольший расход окна без отказа после последнего отказа: квота не меньше него. Без волн своей метки
    доля от bound не меньше настоящей, поэтому предел задач она раньше времени не откроет."""
    own = []
    if acct and acct.get("tier"):
        own = [w["usd"] for w in waves if (w.get("usd") or 0) > 0 and w.get("acct") == acct["id"]
               and w.get("tier") == acct["tier"]][-n:]
    if own:
        m = budget.median(own)
        return (bound, "bound") if bound and bound > m else (m, "account")
    return (bound, "bound") if bound else (None, "unknown")


def quota(waves, n, acct):
    """Квота окна ($) по волнам [{usd, acct?, mult?}] и аккаунту входа; None — волн нет. Порядок:
    1) последние n волн этого аккаунта (другой тариф того же аккаунта — по множителю); 2) последние n волн с известным множителем, пересчитанные на множитель
    аккаунта; 3) последние n волн вообще (как до разделения по аккаунтам: волны до этого PR меток не имеют). Возвращает
    (квота, источник)."""
    ws = [w for w in waves if (w.get("usd") or 0) > 0]
    if acct:
        own = [_scaled(w, acct["mult"]) for w in ws if w.get("acct") == acct["id"]][-n:]
        if own:  # тот же аккаунт сменил тариф — волны старого тарифа по множителю
            return budget.median(own), "account"
        if acct.get("mult"):
            scaled = [w["usd"] * acct["mult"] / w["mult"] for w in ws if w.get("mult")][-n:]
            if scaled:
                return budget.median(scaled), "tier"
    allw = [w["usd"] for w in ws][-n:]
    return (budget.median(allw), "all") if allw else (None, "default")


def _scaled(w, mult):
    return w["usd"] * mult / w["mult"] if mult and w.get("mult") and w["mult"] != mult else w["usd"]
