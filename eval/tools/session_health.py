#!/usr/bin/env python3
"""SE-102: здоровье сессий — ежечасный подсчёт живых сессий по продукту и роли.

Считает тот же проход уборки (`lineage_auto.cmd_auto`), отдельного `ps` не делает: rows уже есть (`lineage_reap.scan`).
Раз в час — одна строка в `~/.claude/lineage/sessions-health.jsonl` ({at, products: {продукт: {роль: n}}, over}).
Норма — не больше NORM живых сессий на роль; превышение попадает в `over` и в строку как пометка.
Раз в сутки — неизвестные сессии (нет записи линии: не открыты `spawn_session.sh`): непустой список → событие
`nerve.py emit coord` (не чаще одного раза в сутки), пустой — ничего. Сессии эта карточка не снимает.
Только stdlib.
"""
import json
import os
import subprocess
import sys
import time

NORM = 2
HEALTH_FILE = "sessions-health.jsonl"
STATE_FILE = "sessions-health.json"
NERVE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "nerve", "nerve.py")


def counts(rows):
    """{продукт: {роль: n}} — только записи с ролью; продукт "" — не назван."""
    out = {}
    for r in rows:
        role = r.get("role")
        if not role:
            continue
        prod = r.get("product") or ""
        by = out.setdefault(prod, {})
        by[role] = by.get(role, 0) + 1
    return out


def unknown_rows(rows):
    """Сессии без записи линии: не открыты spawn_session.sh и линии нет в ~/.claude/lineage."""
    return [r for r in rows if not r.get("line")]


def unknown_entry(r):
    return {"pid": r.get("pid"), "cwd": r.get("cwd") or "", "age_h": round(r.get("age_h") or 0.0, 1),
            "idle_h": round(r.get("idle_h") or 0.0, 1)}


def summary(rows, now):
    by = counts(rows)
    over = sorted("%s:%s" % (prod or "?", role) for prod, roles in by.items()
                  for role, n in roles.items() if n > NORM)
    return {"at": int(now), "products": by, "over": over,
            "unknown": [unknown_entry(r) for r in unknown_rows(rows)]}


def hour_key(now):
    return time.strftime("%Y%m%d%H", time.localtime(now))


def day_key(now):
    return time.strftime("%Y%m%d", time.localtime(now))


def due_hourly(state, now):
    return state.get("hour") != hour_key(now)


def due_daily(state, now, unknown):
    return bool(unknown) and state.get("unknown_day") != day_key(now)


def unknown_text(unknown):
    items = "; ".join("pid %s, %s, возраст %.1f ч, простой %.1f ч" % (u["pid"], u["cwd"], u["age_h"], u["idle_h"])
                      for u in unknown[:20])
    more = " и ещё %d" % (len(unknown) - 20) if len(unknown) > 20 else ""
    return "неизвестные сессии (%d): %s%s" % (len(unknown), items, more)


def _load(path):
    try:
        with open(path, encoding="utf-8") as fh:
            d = json.load(fh)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _save(path, data):
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        pass


def _emit_unknown(text):
    try:
        subprocess.run([sys.executable, "-I", NERVE, "emit", "coord", text, "--kind", "sessions.unknown"],
                       capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        pass


def record(rows, now, ldir, emit=None):
    """Записать часовой итог и (при новом дне и непустом списке) событие о неизвестных сессиях.

    Возвращает итог, если был записан часовой итог, иначе None. ldir — каталог записей линий (~/.claude/lineage).
    emit(text) — куда отдать событие (по умолчанию `nerve.py emit coord`)."""
    state_path = os.path.join(ldir, STATE_FILE)
    state = _load(state_path)
    out = None
    if due_hourly(state, now):
        out = summary(rows, now)
        try:
            with open(os.path.join(ldir, HEALTH_FILE), "a", encoding="utf-8") as fh:
                fh.write(json.dumps(out, ensure_ascii=False) + "\n")
        except OSError:
            out = None
        state["hour"] = hour_key(now)
        state["at"] = out["at"] if out else int(now)
    unknown = unknown_rows(rows)
    if due_daily(state, now, unknown):
        text = unknown_text([unknown_entry(r) for r in unknown])
        (emit or _emit_unknown)(text)
        state["unknown_day"] = day_key(now)
    _save(state_path, state)
    return out
