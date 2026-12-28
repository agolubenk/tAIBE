# -*- coding: utf-8 -*-
"""SE-229: Coord продукта не жив, когда окно сбрасывается, — поднимаем его на сбросе.

Без координатора команда спит: будить роли лимитом некому. На сбросе окна Нерв проверяет жив ли coord
каждого активного продукта (team_status: та же проверка, что у spawn_session.sh --launch). Если мёртв —
в фоне зовёт сторожа команды `team_plan.py up 1`: у него общий замок `team.lock`, границы памяти и хаба,
пауза владельца, проверка живой роли и ретраи. Второй путь запуска рядом со сторожем не нужен — он и открывает
coord первым в плане. `state.json` к этому моменту уже без лимита, иначе сторож увидел бы старый лимит.
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TEAM_PLAN = os.path.abspath(os.path.join(HERE, "..", "tools", "team_plan.py"))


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
    """Пауза владельца — та же, что у подъёма после лимита; ошибка чтения паузы — не зовём.
    Сторож сам паузу тоже уважает; проверка здесь — чтобы не писать событие о том, чего не будет."""
    try:
        import limit_unstick
        return limit_unstick.owner_paused()
    except Exception:  # noqa: BLE001 — без проверки паузы лучше не тревожить команду
        return True


def on_reset(ctx, lim):
    """Сброс окна: для каждого активного продукта с мёртвым coord зовёт сторожа. True — звали хотя бы раз."""
    if owner_paused():
        return False
    try:
        import wake
        ctxs = wake.all_ctxs(ctx)
    except Exception:  # noqa: BLE001
        ctxs = [ctx]
    dead = [c for c in ctxs if _dead(c)]
    if not dead:
        return False
    if hasattr(ctx, "save"):  # team_plan читает state.json: лимит должен быть уже снят
        ctx.save()
    for c in dead:
        slug = str(c.cfg.get("slug") or "")
        request_up(str(c.cfg["repo_root"]))
        ctx.emit_account(f"limit:respawn:{lim.get('reset')}:{slug}", "limit.respawn", "digest", ["coord", "release"],
                         f"{slug or 'продукт'}: coord не жив на сбросе — зову сторожа команды "
                         f"(team_plan up 1, сброс {lim.get('reset')})", "budget")
    return True


def _dead(c):
    """True — coord продукта мёртв; False — жив; None — проверить не вышло/продукта нет на этой машине."""
    root = str(c.cfg.get("repo_root") or "")
    slug = str(c.cfg.get("slug") or "")
    if not root or not os.path.isdir(root):
        return None
    try:
        return not coord_live(slug, root)
    except Exception as e:  # noqa: BLE001 — проверка сломалась: coord не трогаем, скажем Контролю
        c.emit_account(f"limit:respawn:error:{slug}", "nerve.error", "digest", ["release"],
                       f"{slug or 'продукт'}: жив ли coord не проверить ({type(e).__name__}: {e})"[:200], "budget")
        return None
