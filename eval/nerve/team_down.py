"""SE-210: лимит снят, а живых ролей у продукта нет — подниматься некому, об этом узнаёт владелец.

01.12 подъём нашёл 0 панелей ролей в 08:33, и до 14:30 Нерв и сторож (`team_plan.py up`, раз в 10 мин) молчали: роли
открылись только с приходом владельца. Подъём (`wake.start`) ставит отметку; через CHECK_S живые роли считает тот же
код, что у сторожа (`team_plan.live_set`). Ноль — `team.down` в журнал продукта и один пункт владельцу с командой
запуска: она открывает роли всех продуктов. Сам Нерв роли не открывает — это решение владельца (карточка, остаток 1).

Молчит, если за это время пришёл новый лимит (роли поднимет его сброс) или стоит пауза владельца. Роли продукта не
прочитались — это не ноль: проверка повторяется каждый проход, другие продукты её не ждут, а через UNREAD_S владелец
узнаёт и об этом. Очередь не ответила — пункт пишется снова, пока не запишется или роли не поднимутся.
"""
import os
from datetime import datetime, timedelta

import wake
from journal import DIGEST, NERVOUS

CHECK_S = 180  # пункт — не позже 5 мин после подъёма; за это время сторож мог открыть роли сам
UNREAD_S = 900  # роли не читаются 15 мин — строка об ошибке и пункт: сказать «роли есть» тоже нельзя


def watch(ctx, st, tag, label):
    st["down"] = {"tag": tag, "label": label, "at": ctx.now.isoformat()}


def poll(ctx, st):
    w = st.get("down")
    if not w:
        return
    age = ctx.now - datetime.fromisoformat(w["at"])
    if age < timedelta(seconds=CHECK_S):
        return
    by = {wake._slug(c): c for c in wake.all_ctxs(ctx) if c.deliver}
    try:
        import limit_unstick
        import team_plan
        if st.get("limit") or limit_unstick.owner_paused():
            st["down"] = None
            return
        live, bad = team_plan.live_set({s: c.cfg["repo_root"] for s, c in by.items()})
        why = "ps или файлы сессий"
    except Exception as e:  # noqa: BLE001 — ps или конфиг команды недоступны: проход бюджета идёт дальше
        live, bad, why = set(), set(by), f"{type(e).__name__}: {e}"[:160]
    down = [s for s in by if s not in bad and not any(p == s for p, _ in live)]
    for s in down:
        wake._emit_safe(by[s], f"team:down:{w['tag']}", "team.down", NERVOUS, ["coord", "release"],
                        f"{w['label']}: живых ролей нет, продолжать некому. Нужен владелец (пункт очереди).", "budget")
    late = sorted(bad) if age >= timedelta(seconds=UNREAD_S) else []
    for s in late:
        wake._emit_safe(by[s], f"team:down:{w['tag']}:unread", "nerve.error", DIGEST, ["coord", "release"],
                        f"{w['label']}: живые роли не читаются {UNREAD_S // 60} мин ({why})", "budget")
    # Отметка живёт, пока пункт не записан: событие читать некому, пункт — единственный канал (линза backend, B1).
    done = set(w.get("told") or [])
    todo = [s for s in down + late if s not in done]
    if todo and item(ctx, by[todo[0]], todo, down, w):
        done.update(todo)
    w["told"] = sorted(done)
    if not (set(down) | bad) - done:
        st["down"] = None


def item(ctx, c, slugs, down, w):
    """Один пункт на все продукты slugs — ключом очереди первого из них (SE-240: чужой ключ — 404). True — записан или
    пункты выключены. Id — от времени подъёма: повтор после потерянного ответа найдёт тот же пункт."""
    if not (ctx.deliver and (ctx.cfg.get("queue") or {}).get("owner_items")):
        return True
    iid = f"c-team-down-{datetime.fromisoformat(w['at']).astimezone(getattr(ctx, 'tz', None)):%d%m-%H%M}"
    iid = iid if c is ctx else f"{wake._slug(c)}-{iid}"
    if w.get("told"):  # второй пункт того же подъёма: другой продукт прочитался позже
        iid += f"-{len(w['told']) + 1}"
    tool = os.path.realpath(os.path.join(os.path.dirname(__file__), "..", "tools", "team_plan.py"))
    home = os.path.expanduser("~")
    tool = "~" + tool[len(home):] if tool.startswith(home + os.sep) else tool
    none, unread = [s for s in slugs if s in down], [s for s in slugs if s not in down]
    seen = " ".join(filter(None, [none and f"Живых ролей нет: {', '.join(none)}.",
                                  unread and f"Не удалось проверить, есть ли роли: {', '.join(unread)}."]))
    title = f"Лимит снят, а роли не работают: {', '.join(none)}" if none else \
        f"Лимит снят, но не видно, работают ли роли: {', '.join(unread)}"
    try:
        import actions  # actions импортирует wake
        actions.owner_item(
            c, iid, title,
            f"{w['label']}. {seen}\n\nСторож команды открывает роли сам раз в 10 минут, пока Mac не спит. Если роли уже "
            "видны в «Роли» — отметьте «сделано». Если нет — разбудите Mac и выполните команду: она откроет до 4 "
            "ролей, остальные откроет сторож.", cmd=f"python3 -I {tool} up 4")
        return True
    except Exception as e:  # noqa: BLE001 — очередь недоступна: следующий проход попробует снова
        wake._emit_safe(c, f"team:down:{w['tag']}:item", "nerve.error", DIGEST, ["release"],
                        f"пункт {iid} не создан, повторяю каждый проход: {type(e).__name__}: {e}"[:200], "budget")
        return False
