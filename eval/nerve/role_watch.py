"""SE-219, пункты 1 и 3 карточки: дозор тишины роли (не путать с `pass_watch.silence_alarm` — тишиной самого Нерва).
Событие, после которого роль должна работать, ставит запись в `state["role_watch"]` продукта; проход Нерва смотрит,
вырос ли с того времени транскрипт роли (`sources.map_roles`).

- `lift`: подъём нажал роли Enter (row `woke`), а за SILENCE_S её транскрипт не вырос или его нет за active_hours —
  роль стоит: `wake.alert` (событие `limit.stuck` coord и Контролю, кроме самой роли, и пункт владельцу). Роль вне
  `team.roles` (псевдоним `backend-2`) `map_roles` не видит — тревоги нет: проверить нельзя, а ложный пункт будит
  владельца. Роли без задания подъём Enter не жмёт (D7).
- `stuck` (SE-240): роль с заданием подъём не разбудил. Через RECHECK_S — та же тревога, если роль с тех пор не
  ответила. Роста файла мало: Esc подъёма тоже может дописать транскрипт, поэтому нужна запись assistant новее подъёма.
  Новый отказ по лимиту — тоже ответ: ввод до роли дошёл, её поднимет следующий сброс, а не владелец.
- `answer`: ответ владельца ушёл coord, а за SILENCE_S транскрипт coord не вырос (или его нет) — копия ответа Контролю
  (`owner.answer`, ключ ответа + «:copy»). Сессия владельца читает журнал продукта: запись и есть её копия.

Транскрипт вырос — запись снята без события. Ключ записи — ключ события, которое она ждёт: второй раз её не ставит.
Срок — `budget.silence_s` (по умолчанию SILENCE_S), у `stuck` — RECHECK_S.
"""
from datetime import datetime, timedelta

import budget
import sources
import wake
from journal import NERVOUS

SILENCE_S = 900  # 15 мин — карточка SE-219, п. 1 и 3
RECHECK_S = 300  # 5 мин: 22.12 роли продолжили сами за 3 мин после подъёма


def _iso(dt):
    return dt.isoformat(timespec="seconds")


def watch(c, kind, role, at, key, text, **extra):
    """Ждать роста транскрипта роли role продукта c после at (aware datetime). Тот же ключ — одна запись."""
    if not role:
        return
    lst = c.state.setdefault("role_watch", [])
    if any(w["key"] == key for w in lst):
        return
    lst.append(dict(extra, kind=kind, role=role, at=_iso(at), key=key, text=text))


def poll(ctx):
    """Проход: записи всех продуктов, у которых вышел срок. Транскрипт роли менялся после at — роль работала, записи
    нет; не менялся — событие. Время файла только растёт, поэтому смотреть его достаточно в срок: транскрипты
    (`map_roles`, сотни файлов) читаются только при записи в срок."""
    for c in wake.all_ctxs(ctx):
        lst = c.state.get("role_watch") or []
        limit = timedelta(seconds=(c.cfg.get("budget") or {}).get("silence_s", SILENCE_S))
        due = [w for w in lst if ctx.now >= datetime.fromisoformat(w["at"]) + (  # время прохода по умолчанию
            timedelta(seconds=RECHECK_S) if w["kind"] == "stuck" else limit)]
        if not due:
            continue
        roles = sources.map_roles(c)  # сбой — до снятия записей: они ждут следующего прохода
        c.state["role_watch"] = [w for w in lst if w not in due]
        for w in due:  # wake.alert и _emit_safe сбои глотают; ключи событий те же — повтор не дублирует
            seen = roles.get(w["role"])
            if not (answered if w["kind"] == "stuck" else grew)(w, seen):
                fire(ctx, c, w, seen, int(limit.total_seconds() // 60))


def grew(w, seen):
    return bool(seen) and seen[1] > datetime.fromisoformat(w["at"]).timestamp()


def answered(w, seen):
    """Роль ответила после подъёма. В хвосте выросшего файла нет записи assistant — там новый большой вывод: работает."""
    if not grew(w, seen):
        return False
    try:
        last = budget.last_assistant(seen[0])
    except OSError:
        return False
    if last is None:
        return True
    return bool(last[0]) and last[0] > datetime.fromisoformat(w["at"])


def fire(ctx, c, w, seen, minutes):
    if w["kind"] == "stuck":
        wake.alert(c, ctx, w["pre"], {"label": w["label"], "reset": w["reset"]},
                   {"role": w["role"], "line": w["line"], "pane": w["pane"],
                    "action": f"{w['text']}, затем {RECHECK_S // 60} мин без ответа"})
        return
    if w["kind"] == "lift":
        if not seen and w["role"] not in c.cfg["team"]["roles"]:
            return
        wake.alert(c, ctx, w["pre"], {"label": w["label"], "reset": w["reset"]},
                   {"role": w["role"], "line": w["line"], "pane": w["pane"],
                    "action": f"{w['text']}, затем {minutes} мин тишины (транскрипт не растёт)"})
    elif w["kind"] == "answer":
        wake._emit_safe(c, w["key"] + ":copy", "owner.answer", NERVOUS, ["release"],
                        f"копия Контролю: coord молчит {minutes} мин после ответа — {w['text']}"[:500], "queue")
