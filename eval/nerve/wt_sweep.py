# -*- coding: utf-8 -*-
"""Повторная уборка worktree влитых PR (OPS-81, продолжение OPS-52).

После мёржа Нерв один раз зовёт `wt_gc.py branch` (gh_source._gc_worktree). Worktree, в котором работали меньше часа
назад или работал процесс, остаётся, и к нему больше никто не возвращается. Здесь — тот же `wt_gc.py sweep` раз в
SWEEP_MINUTES на продукт, в проходе GitHub: правила безопасности — его (без --force, ветки остаются, грязные и ушедшие
дальше головы PR копии не трогаются).

- Ветки открытых PR (из списка этого же прохода) идут в --skip: ветку взяли заново — worktree не трогается.
- Один вызов gh на продукт за проход: `gh pr list --state merged --limit LIMIT` внутри sweep.
- Удалён — запись в журнал без доставки. Оставлен — координатору под тем же ключом, что и отказ после мёржа
  (`wt:gc:<PR>:<путь>`): журнал не пишет ключ дважды, поэтому координатор получает об этом worktree одно событие.
- Лишние (OPS-81, владелец 25.12: «один worktree — под открытый PR»): при полном списке открытых PR туда же идёт
  `--extras` — worktree с веткой не из открытых PR и не из влитых уходит после 72 ч простоя (wt_gc.EXTRAS_S), по тем
  же правилам. Удалён — `wt:extra:removed:<путь>` в журнал; оставлен — `wt:extra:kept:<путь>` координатору один раз.
- Список открытых PR неполон (сбой, догон, частичный ответ gh) — `--extras` не шлётся: только влитые, как раньше.
- После прохода при полном списке сверяется предел: worktree больше WT_LIMIT — координатору `wt:overlimit:<продукт>:<день>`.
- Сбой уборки не валит проход GitHub: координатору одно событие в сутки.
"""
import json
import os
import sys
from datetime import timedelta

import sources
from journal import DIGEST

WT_GC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools", "wt_gc.py")
SWEEP_MINUTES = 60   # окно простоя wt_gc.ACTIVE_S — тоже час: оставленный «работали N мин назад» уходит следующим проходом
LIMIT = 200          # окно последних мёржей: worktree старше — дело ручного `wt_gc.py sweep` (окно 2000)
BUDGET_S = 45        # после него новое удаление не начинается; вызов ждём до 300 с, одно удаление — до 240 с
WT_LIMIT = 5         # предел worktree продукта — как wt_gc.DEFAULT_LIMIT (владелец 01.01.2027)


def due(ctx):
    """Пора ли проход: прошло SWEEP_MINUTES с прошлого. Продукт меняет период полем `github.wt_sweep_minutes` в
    instances/<slug>.json (PRODUCT, products.py; у продукта по умолчанию его выносит в config.json `render`).
    0, не число или нет repo_root — выключено: удаление не начинается, проход GitHub не падает."""
    every = (ctx.cfg.get("github") or {}).get("wt_sweep_minutes", SWEEP_MINUTES)
    if isinstance(every, bool) or not isinstance(every, (int, float)) or every <= 0 or not ctx.cfg.get("repo_root"):
        return False
    last = sources._ts(ctx.state.get("wt_sweep", {}).get("at", ""))
    return last is None or ctx.now - last >= timedelta(minutes=every)


def poll(ctx, open_branches, complete=False):
    """Проход уборки, если пора. open_branches — ветки открытых PR этого прохода; complete — список полон (тогда же
    убираются лишние не под открытым PR — --extras — и сверяется предел; при неполном список не доверяем).
    Исключения не выпускает."""
    if not due(ctx):
        return
    ctx.state["wt_sweep"] = {"at": ctx.now.strftime("%Y-%m-%dT%H:%M:%SZ")}  # и при сбое: повтор — через час
    cmd = [sys.executable, "-I", WT_GC, "sweep", ctx.cfg["repo_root"], "--json", "--limit", str(LIMIT),
           "--budget", str(BUDGET_S)]
    for b in sorted(open_branches) or [""]:   # пусто — открытых PR нет: --skip "" это и говорит wt_gc
        cmd += ["--skip", b]
    if complete:
        cmd += ["--extras"]
    try:
        code, out, err = sources.run(cmd, timeout=300)
        res = json.loads(out) if code == 0 and out else None
    except Exception as e:  # noqa: BLE001 — таймаут или сбой разбора: только событие
        res, err = None, str(e)
    if res is None:
        ctx.emit(f"wt:sweep:fail:{ctx.now:%Y-%m-%d}", "wt.gc", DIGEST, ["coord"],
                 f"повторная уборка worktree не удалась: {(err or '')[:120]} — wt_gc.py sweep", "github")
        return
    for r in res:
        if r.get("extra"):
            kept = not r["removed"]
            ctx.emit(("wt:extra:kept:" if kept else "wt:extra:removed:") + r["path"], "wt.gc", DIGEST,
                     ["coord"] if kept else [],
                     f"worktree {r['path']} (ветка {r['branch']}) не под открытым PR — "
                     + (f"оставлен — {r['reason']}" if kept else "удалён уборкой"), "github")
            continue
        n = r.get("pr") or "?"
        if r["removed"]:
            ctx.emit(f"wt:sweep:{n}:{r['path']}", "wt.gc", DIGEST, [],
                     f"#{n}: worktree {r['path']} удалён повторной уборкой", "github")
        else:
            ctx.emit(f"wt:gc:{n}:{r['path']}", "wt.gc", DIGEST, ["coord"],
                     f"#{n} влит, worktree {r['path']} оставлен — {r['reason']}", "github")
    if complete:
        _overlimit(ctx, len(open_branches))


def _overlimit(ctx, open_prs):
    """OPS-81 (владелец 25.12): worktree больше предела WT_LIMIT — координатору раз в сутки, а не каждый час."""
    try:
        code, out, _ = sources.run([sys.executable, "-I", WT_GC, "count", ctx.cfg["repo_root"]], timeout=60)
        n = int(out) if code == 0 and out.strip().isdigit() else None
    except Exception:  # noqa: BLE001 — счёт не прочитался: следующий проход через час
        return
    if n is None or n <= WT_LIMIT:
        return
    ctx.emit(f"wt:overlimit:{ctx.cfg.get('slug', '')}:{ctx.now:%Y-%m-%d}", "wt.gc", DIGEST, ["coord"],
             f"worktree {n} при открытых PR {open_prs} — предел {WT_LIMIT}", "github")
