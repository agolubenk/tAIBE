# -*- coding: utf-8 -*-
"""SE-229: Coord продукта не жив, когда окно сбрасывается, — поднимаем его на сбросе.

Без координатора команда спит: будить роли лимитом некому. На сбросе окна Нерв проверяет жив ли coord
каждого активного продукта (team_status: та же проверка, что у spawn_session.sh --launch) и, если мёртв,
открывает только coord (`spawn_session.sh --launch --role coord`, в фоне). Остальных поднимает coord по
процессу. Пауза владельца (team_plan.py pause или ответ «pause» в очереди) подъём не трогает.
"""
import os
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
SPAWN = os.path.join(HERE, "..", "tools", "spawn_session.sh")


def coord_live(slug, root):
    """Есть ли живая сессия coord у продукта (та же проверка, что у spawn_session.sh --launch)."""
    import team_status as TS
    rows = TS.role_rows(TS.Sys(), root, slug or None)
    return "coord" in TS.live_roles(rows)


def spawn_coord(slug, root):
    """Открыть coord продукта в фоне: Нерв не ждёт 90 с подъёма сессии; журнал — в /dev/null."""
    cmd = ["bash", os.path.abspath(SPAWN), "--launch", "--role", "coord"]
    if slug:
        cmd += ["--product", slug]
    env = {**os.environ, "SPAWN_GATE": "off"}
    subprocess.Popen(cmd, cwd=root, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True)


def owner_paused():
    """Пауза владельца — та же, что у подъёма после лимита; ошибка чтения паузы — не спавним."""
    try:
        import limit_unstick
        return limit_unstick.owner_paused()
    except Exception:  # noqa: BLE001 — без проверки паузы лучше не тревожить команду
        return True


def on_reset(ctx, lim):
    """Сброс окна: coord каждого активного продукта, которого нет среди живых, открыть. True — был хотя бы один запуск."""
    if owner_paused():
        return False
    try:
        import wake
        ctxs = wake.all_ctxs(ctx)
    except Exception:  # noqa: BLE001
        ctxs = [ctx]
    spawned = False
    for c in ctxs:
        root = str(c.cfg.get("repo_root") or "")
        slug = str(c.cfg.get("slug") or "")
        if not root or not os.path.isdir(root):
            continue
        try:
            if coord_live(slug, root):
                continue
        except Exception as e:  # noqa: BLE001 — проверка сломалась: coord не трогаем, скажем координатору
            ctx.emit_account(f"limit:respawn:{lim.get('reset')}:{slug}:error", "nerve.error", "digest",
                             ["release"], f"{slug or 'продукт'}: жив ли coord не проверить ({type(e).__name__}: {e})"[:200],
                             "budget")
            continue
        spawn_coord(slug, root)
        spawned = True
        ctx.emit_account(f"limit:respawn:{lim.get('reset')}:{slug}", "limit.respawn", "digest", ["coord", "release"],
                         f"{slug or 'продукт'}: coord не жив на сбросе — поднимаю (сброс {lim.get('reset')})", "budget")
    return spawned
