"""OPS-121: задание роли, чья подписка на журнал не работает, лежит молча — об этом узнаёт координатор.

Поручение доходит до роли только через её tap (Monitor живёт не дольше 30 мин). Подписка кончилась, а сессия её не
перевзвела (ночное правило, лимит) — событие журнала ход ей не даёт. Живой tap пишет `tap-<роль>.json` каждые
`tap.poll_seconds`: файл старше DEAD_S — подписки нет, `offset` в нём — до какого места роль прочла журнал.

Через WAIT_S без подписки coord получает одно `role.asleep` с ролью и seq непрочитанных заданий и пишет роли прямым
сообщением (решение coord 23.12: клавиш вне подъёма после лимита Нерв не нажимает). Спит сам coord — событие Контролю.
Одно событие на пачку заданий; новая пачка той же роли — не раньше REPEAT_S (предел SE-41). Ночью, на лимите и пока
очередь подъёма не кончилась, событий нет, и WAIT_S начинается заново: задание, пришедшее ночью, видно утром.

Спят обе роли (coord и release): событие о спящем некому прочесть, поэтому ОПС-152 заводит один пункт владельцу
ключом очереди продукта — как это делает limit.stuck (wake.alert). Сбой записи в журнал пачку не очищает: событие
уйдёт в следующем проходе.

Роль, у которой файла tap нет, ни разу не подписывалась — не проверяется.
"""
import os
import re
from datetime import datetime, timedelta

import wake
from journal import NERVOUS, addressed, read_from
from state_io import load_json

DEAD_S = 120       # tap пишет файл раз в 15 с
WAIT_S = 300       # решение coord 23.12: 5 мин
REPEAT_S = 600     # SE-41: одно сообщение роли в 10 мин
FRESH = timedelta(hours=24)  # старше — не поднимаем: первый проход после выкладки не вываливает старый журнал
SHOWN = 10         # seq в тексте события
HELD_RE = re.compile(r"НЕРВ \d\d:\d\d ([\w.]+):")  # строка nerve.fmt, придержанная tap на время лимита


def _dt(s):
    return datetime.fromisoformat(s)


def poll(ctx):
    mode = load_json(os.path.join(ctx.state_dir, "mode.json"), {})
    mode = mode if isinstance(mode, dict) else {}
    queue = ((ctx.state.get("budget") or {}).get("wake") or {}).get("lines")
    quiet = bool(mode.get("pause") or mode.get("phase", "day") == "night" or queue)
    for c in wake.all_ctxs(ctx):
        book = c.state.setdefault("asleep", {})
        for role in c.cfg["team"]["roles"]:
            check(c, book, role, ctx.now, quiet, ctx)


def check(c, book, role, now, quiet, ctx=None):
    """Одна роль. Запись book[role]: tap — offset подписки, pos — докуда журнал просмотрен здесь (хвост не читается
    заново каждый проход), new — [seq, ts] заданий, о которых coord ещё не знает, since — с какого прохода ждём."""
    path = os.path.join(c.state_dir, f"tap-{role}.json")
    try:
        alive = now.timestamp() - os.path.getmtime(path) < DEAD_S
    except OSError:
        alive = True  # подписки не было ни разу
    if alive:
        book.pop(role, None)
        return
    w = book.get(role)
    if w is None:
        cur = load_json(path, None)
        if not isinstance(cur, dict) or not isinstance(cur.get("offset"), int):
            return
        w = book[role] = {"pos": cur["offset"], "new": [], "held": held(cur), "since": now.isoformat(), "told": ""}
    if quiet:
        w["since"] = now.isoformat()
    recs, w["pos"] = read_from(os.path.join(c.state_dir, "journal.jsonl"), w["pos"])
    w["new"] += [[r["seq"], r["ts"]] for r in recs if r.get("kind") in wake.TASK_KINDS and addressed(r, role)]
    w["new"] = [x for x in w["new"] if now - _dt(x[1]) < FRESH]
    if quiet or not (w["new"] or w["held"]):
        return
    start = max([_dt(w["since"])] + ([_dt(w["new"][0][1])] if w["new"] else []))
    if now - start < timedelta(seconds=WAIT_S) or w["told"] and now - _dt(w["told"]) < timedelta(seconds=REPEAT_S):
        return
    if not tell(c, ctx, w, role, now):
        return
    w.update(new=[], held=0, told=now.isoformat())


def held(cur):
    """Сколько заданий tap прочёл, но придержал на лимите и не напечатал."""
    return sum(1 for x in cur.get("held") or [] if (m := HELD_RE.match(str(x))) and m.group(1) in wake.TASK_KINDS)


def dead(c, role, now):
    """Подписки роли нет: тот же признак, по которому проверяется сама роль."""
    path = os.path.join(c.state_dir, f"tap-{role}.json")
    try:
        return now.timestamp() - os.path.getmtime(path) >= DEAD_S
    except OSError:
        return False  # подписки не было ни разу — роли нет и проверять нечего


def tell(c, ctx, w, role, now):
    seqs = [x[0] for x in w["new"]]
    what = []
    if seqs:
        what.append("seq " + ", ".join(map(str, seqs[:SHOWN])) +
                    (f" и ещё {len(seqs) - SHOWN}" if len(seqs) > SHOWN else ""))
    if w["held"]:
        what.append(f"придержано на лимите: {w['held']}")
    to = ["release" if role == "coord" else "coord"]
    if not wake._emit_safe(c, f"role.asleep:{role}:{seqs[-1] if seqs else 'held:' + w['since']}", "role.asleep",
                           NERVOUS, to,
                           f"{role} не читает журнал: подписки (tap) нет, задания не прочитаны — {'; '.join(what)}. "
                           "Разбудит только прямое сообщение (SendMessage): взвести tap и прочесть эти записи",
                           "asleep"):
        return False
    if ctx is not None and dead(c, to[0], now):
        owner_note(c, ctx, role, to[0], what, now)
    return True


def owner_note(c, ctx, role, other, what, now):
    """ОПС-152: спят обе роли — событие некому прочесть, пункт владельцу. Один пункт на пару ролей и час."""
    if not (c.deliver and ctx.deliver and (ctx.cfg.get("queue") or {}).get("owner_items")):
        return
    iid = ("" if c is ctx else wake._slug(c) + "-") + "c-asleep-" + now.astimezone(ctx.tz).strftime("%d%m-%H")
    try:
        import actions  # actions импортирует wake: импорт здесь, не в начале
        actions.owner_item(c, iid, f"Нерв: {role} и {other} не читают журнал — задания ждут",
                           f"Подписки (tap) нет у обеих ролей: {role} и {other}. Событие о спящем в журнале есть, но "
                           f"прочесть его некому.\n\n{role}: {'; '.join(what)}.\n\n"
                           f"Что сделать: написать ролям прямое сообщение (SendMessage) или взвести tap — "
                           f"tmux -L agents attach, окна {role} и {other}. Потом отметить «сделано».")
    except Exception as e:  # noqa: BLE001 — очередь недоступна: событие в журнале уже есть
        wake._emit_safe(c, f"asleep.item:{iid}:error", "nerve.error", NERVOUS, ["release"],
                        f"пункт {iid} не создан: {type(e).__name__}: {e}"[:200], "asleep")
