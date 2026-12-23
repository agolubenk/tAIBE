"""SE-210: лимит снят, а живых ролей у продукта нет — подниматься некому, об этом узнаёт владелец.

01.12 подъём нашёл 0 панелей ролей в 08:33, и до 14:30 Нерв и сторож (`team_plan.py up`, раз в 10 мин) молчали: роли
открылись только с приходом владельца. Подъём (`wake.start`) ставит отметку; через CHECK_S живые роли считает тот же
код, что у сторожа (`team_plan.live_set`). Ноль — `team.down` в журнал продукта и один пункт владельцу с командой
запуска: она открывает роли всех продуктов. Сам Нерв роли не открывает — это решение владельца (карточка, остаток 1).

Молчит, если за это время пришёл новый лимит (роли поднимет его сброс) или стоит пауза владельца. Роли не прочитались —
проверка повторяется в следующий проход: «не знаю» — не ноль.
"""
import os
from datetime import datetime, timedelta

import wake
from journal import DIGEST, NERVOUS

CHECK_S = 180  # пункт — не позже 5 мин после подъёма; за это время сторож мог открыть роли сам


def watch(ctx, st, tag, label):
    st["down"] = {"tag": tag, "label": label, "at": ctx.now.isoformat()}


def poll(ctx, st):
    w = st.get("down")
    if not w or ctx.now < datetime.fromisoformat(w["at"]) + timedelta(seconds=CHECK_S):
        return
    try:
        import limit_unstick
        import team_plan
        if st.get("limit") or limit_unstick.owner_paused():
            st["down"] = None
            return
        by = {wake._slug(c): c for c in wake.all_ctxs(ctx) if c.deliver}
        live, bad = team_plan.live_set({s: c.cfg["repo_root"] for s, c in by.items()})
    except Exception as e:  # noqa: BLE001 — ps или конфиг команды недоступны: проход бюджета идёт дальше
        wake._emit_safe(ctx, f"team:down:{w['tag']}:error", "nerve.error", DIGEST, ["release"],
                        f"живые роли после подъёма не прочитаны: {type(e).__name__}: {e}"[:200], "budget")
        return
    if bad:
        return
    st["down"] = None
    down = [s for s in by if not any(p == s for p, _ in live)]
    new = [s for s in down if wake._emit_safe(
        by[s], f"team:down:{w['tag']}", "team.down", NERVOUS, ["coord", "release"],
        f"{w['label']}: живых ролей нет, продолжать некому. Нужен владелец (пункт очереди).", "budget")]
    if new:
        item(ctx, by[new[0]], new, w)


def item(ctx, c, slugs, w):
    """Один пункт на подъём — ключом очереди первого из продуктов (SE-240: чужой ключ — 404)."""
    if not (ctx.deliver and (ctx.cfg.get("queue") or {}).get("owner_items")):
        return
    iid = f"c-team-down-{ctx.now.astimezone(getattr(ctx, 'tz', None)):%d%m-%H%M}"
    iid = iid if c is ctx else f"{wake._slug(c)}-{iid}"
    tool = os.path.realpath(os.path.join(os.path.dirname(__file__), "..", "tools", "team_plan.py"))
    home = os.path.expanduser("~")
    tool = "~" + tool[len(home):] if tool.startswith(home + os.sep) else tool
    try:
        import actions  # actions импортирует wake
        actions.owner_item(
            c, iid, f"Лимит снят, а роли не работают: {', '.join(slugs)}",
            f"{w['label']}. Через {CHECK_S // 60} мин после подъёма живых ролей нет: {', '.join(slugs)}.\n\nСторож "
            "команды открывает роли сам раз в 10 минут, пока Mac не спит. Если роли уже видны в «Роли» — отметьте "
            "«сделано». Если нет — разбудите Mac и выполните команду: она откроет до 4 ролей, остальные откроет "
            "сторож.", cmd=f"python3 -I {tool} up 4")
    except Exception as e:  # noqa: BLE001 — очередь недоступна: событие в журнале уже есть
        wake._emit_safe(c, f"team:down:{w['tag']}:item", "nerve.error", DIGEST, ["release"],
                        f"пункт {iid} не создан: {type(e).__name__}: {e}"[:200], "budget")
