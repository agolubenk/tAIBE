# -*- coding: utf-8 -*-
"""SE-229: Coord продукта не жив — поднимаем его на сбросе окна и, если надо, без лимита.

Без координатора команда спит: будить роли лимитом некому. Нерв проверяет жив ли coord каждого активного
продукта (team_status: та же проверка, что у spawn_session.sh --launch). Если мёртв — в фоне зовёт сторожа
команды `team_plan.py up 1`: у него общий замок `team.lock`, границы памяти и хаба, пауза владельца, проверка
живой роли и ретраи. `state.json` к этому моменту уже без лимита, иначе сторож увидел бы старый лимит.

Подъём подтверждается делом: сразу после зова пишется `limit.respawn ... зову`, успех `... поднят` — только
когда coord_live на следующем проходе увидел сессию; не поднялся за CONFIRM_S — ошибка в журнал.
Проверка идёт на сбросе (немедленно) и раз в CHECK_S без лимита — coord, умерший посреди окна (краш, перезагрузка
Mac, закрытая панель), тоже поднимается, без нового демона. Пауза владельца проверку не зовёт молча (событие не
пишется: это нормальный режим, не сбой).
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TEAM_PLAN = os.path.abspath(os.path.join(HERE, "..", "tools", "team_plan.py"))
CHECK_S = 300       # как часто проверять coord без лимита
CONFIRM_S = 300     # сколько ждать, что поднятая сессия coord появится


def coord_live(slug, root):
    """Есть ли живая сессия coord у продукта (та же проверка, что у spawn_session.sh --launch)."""
    import team_status as TS
    rows = TS.role_rows(TS.Sys(), root, slug or None)
    return "coord" in TS.live_roles(rows)


def request_up(root):
    """Попросить сторожа команды открыть недостающую роль (coord — первая в плане), в фоне."""
    env = {**os.environ, "SPAWN_GATE": "off"}
    subprocess.Popen([sys.executable, "-I", TEAM_PLAN, "up", "1"], cwd=root, env=env,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)


def owner_paused():
    """Пауза владельца — та же, что у подъёма после лимита; ошибка чтения паузы — считаем, что пауза."""
    try:
        import limit_unstick
        return limit_unstick.owner_paused()
    except Exception:  # noqa: BLE001 — без проверки паузы лучше не тревожить команду
        return True


def _dt(s):
    from datetime import datetime
    return datetime.fromisoformat(str(s)) if s else None


def _iso(dt):
    return dt.isoformat(timespec="seconds")


def on_reset(ctx, st, lim):
    """Сброс окна: проверка coord в этом же проходе (tick), даже если плановая ещё не подошла."""
    r = st.setdefault("respawn", {})
    r["last"] = ""
    r["reset"] = str(lim.get("reset") or "")


def _emit(ctx, key, text, to=("coord", "release"), kind="limit.respawn"):
    ctx.emit_account(key, kind, "digest", list(to), text[:300], "budget")


def tick(ctx, st, now):
    """Один проход: подтвердить висящий подъём или (по плану) найти мёртвый coord и позвать сторожа.

    Продукты обходятся по очереди (`respawn.next`): запуск идёт не больше одного за тик, но первым пробуется
    следующий по кругу продукт, а не всегда первый в списке (SE-256).
    """
    r = st.setdefault("respawn", {})
    pend = r.get("pending")
    if isinstance(pend, dict) and pend.get("root") and pend.get("slug") is not None:
        slug, root, token = pend["slug"], pend["root"], pend.get("token") or ""
        try:
            alive = coord_live(slug, root)
        except Exception as e:  # noqa: BLE001 — проверка сломалась: повторим на следующем проходе
            _emit(ctx, f"limit:respawn:{token}:chkerr", f"{slug or 'продукт'}: жив ли coord не проверить "
                  f"({type(e).__name__}: {e})", ("release",), "nerve.error")
            alive = False
        if alive:
            r.pop("pending", None)
            r["last"] = _iso(now)
            _emit(ctx, f"limit:respawn:{token}:ok", f"{slug or 'продукт'}: coord поднят")
            return True
        started = _dt(pend.get("at")) or now
        if (now - started).total_seconds() >= CONFIRM_S:
            r.pop("pending", None)
            r["last"] = _iso(now)
            _emit(ctx, f"limit:respawn:{token}:fail", f"{slug or 'продукт'}: coord не поднялся за {CONFIRM_S} с "
                  f"(сброс {r.get('reset') or '—'})", ("release",))
        return False
    if st.get("limit") or owner_paused():
        return False
    last = _dt(r.get("last") or "")
    if last and (now - last).total_seconds() < CHECK_S:
        return False
    r["last"] = _iso(now)
    try:
        import wake
        ctxs = wake.all_ctxs(ctx)
    except Exception:  # noqa: BLE001
        ctxs = [ctx]
    prods = []
    for c in ctxs:
        root = str(c.cfg.get("repo_root") or "")
        slug = str(c.cfg.get("slug") or "")
        if root and os.path.isdir(root):
            prods.append((f"{slug}\t{root}", root, slug))
    start = r.get("next") or ""
    keys = [p[0] for p in prods]
    if start in keys:  # SE-256: продукты обходятся по очереди, неудача одного не отнимает попытку у других
        at = keys.index(start)
        prods = prods[at:] + prods[:at]
    for i, (key, root, slug) in enumerate(prods):
        try:
            if coord_live(slug, root):
                continue
        except Exception as e:  # noqa: BLE001
            _emit(ctx, f"limit:respawn:err:{slug}:{_iso(now)}", f"{slug or 'продукт'}: жив ли coord не проверить "
                  f"({type(e).__name__}: {e})", ("release",), "nerve.error")
            continue
        r["next"] = prods[(i + 1) % len(prods)][0]
        if hasattr(ctx, "save"):  # team_plan читает state.json: лимит должен быть уже снят
            ctx.save()
        try:
            request_up(root)
        except Exception as e:  # noqa: BLE001 — сбой запуска в журнал, Нерв не падает
            _emit(ctx, f"limit:respawn:spawnerr:{slug}:{_iso(now)}", f"{slug or 'продукт'}: coord не жив, "
                  f"сторож не запущен ({type(e).__name__}: {e})", ("release",), "nerve.error")
            return False
        token = f"{int(now.timestamp())}:{slug}"
        r["pending"] = {"slug": slug, "root": root, "at": _iso(now), "token": token}
        _emit(ctx, f"limit:respawn:{token}:start", f"{slug or 'продукт'}: coord не жив на сбросе — зову сторожа "
              f"команды (team_plan up 1, сброс {r.get('reset') or '—'})")
        return True
    return False
