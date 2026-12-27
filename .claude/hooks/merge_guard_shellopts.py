"""
Опции shell уровня сессии между вызовами Bash (SE-236): харнесс держит один и тот же shell, поэтому
`shopt -s nocaseglob` (или `setopt extendedglob`) из прошлого вызова меняет раскрытие маски в следующем.
Хук видит только текст текущего вызова; здесь — снимок опций, которые включил прошлый вызов этой сессии.

Состояние — JSON-карта `session_id → {опция: true}` в `~/.claude/merge-guard-shellopts.json` (пишет сам хук,
не Bash). Опция из прошлого вызова, влияющая на маску (`nocaseglob`, `nullglob`, `failglob`, `extglob`,
`dotglob`, `globstar`, `braceccl`, `globsubst`, `kshglob`, `caseglob`, `casepaths`), — консервативный отказ
записи по маске (`active()`), пока `shopt -u` / `setopt no…` / `unsetopt` её не снимут.

Решений о командах не принимает. Отдельный модуль — чтобы хук оставался в пределах 500 строк (01-base).
"""
import json
import os
import re

OPTS = ("nocaseglob", "nullglob", "failglob", "extglob", "extendedglob", "dotglob", "globstar",
        "braceccl", "globsubst", "kshglob", "caseglob", "casepaths")
# zsh называет расширенный glob иначе
ALIAS = {"extendedglob": "extglob"}
SHOPT = re.compile(r"\bshopt\s+(?P<flag>-[su]+|--set|--unset)\s+(?P<names>[^;&|\n]+)")
SETOPT = re.compile(r"\bsetopt\s+(?P<names>[^;&|\n]+)")
UNSETOPT = re.compile(r"\bunsetopt\s+(?P<names>[^;&|\n]+)")

_prev, _cur = {}, {}
_session, _home = [""], [""]


def _state_path():
    home = _home[0] or os.path.join(os.environ.get("HOME", os.path.expanduser("~")), ".claude")
    return os.path.join(home, "merge-guard-shellopts.json")


def _load():
    try:
        with open(_state_path(), encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save(data):
    path = _state_path()
    tmp = path + ".tmp"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, path)
    except OSError:
        pass


def begin(session_id, home_claude=None):
    """Снимок опций прошлых вызовов этой сессии (`~/.claude/merge-guard-shellopts.json`)."""
    _session[0] = str(session_id or "")
    _home[0] = str(home_claude) if home_claude else ""
    _prev.clear()
    _cur.clear()
    if not _session[0]:
        return
    own = _load().get(_session[0])
    if isinstance(own, dict):
        _prev.update({k: bool(v) for k, v in own.items() if k in ALIAS or k in OPTS})
    _cur.update(_prev)


def drop(session_id):
    """Убрать снимок сессии (тесты; и сессия, которой сняли опции, остаётся пустой записью — не растёт)."""
    data = _load()
    if data.pop(str(session_id), None) is not None:
        _save(data)


def active():
    """Опция из ПРОШЛОГО вызова этой сессии включена — маска в текущем вызове раскрывается иначе."""
    return any(_prev.values())


def _names(text):
    return [x.strip("'\"") for x in re.split(r"\s+", text.strip()) if x.strip("'\"")]


def record(cmd):
    """Применить к снимку опции, которые включает/снимает этот вызов: `shopt -s/-u`, `setopt [no]…`, `unsetopt`."""
    if not _session[0]:
        return
    for m in SHOPT.finditer(cmd):
        on = m.group("flag") in ("-s", "--set")
        for name in _names(m.group("names")):
            if name in OPTS:
                _cur[ALIAS.get(name, name)] = on
    for m in SETOPT.finditer(cmd):
        for name in _names(m.group("names")):
            if name.startswith("no") and name[2:] in OPTS:
                _cur[ALIAS.get(name[2:], name[2:])] = False
            elif name in OPTS:
                _cur[ALIAS.get(name, name)] = True
    for m in UNSETOPT.finditer(cmd):
        for name in _names(m.group("names")):
            if name in OPTS:
                _cur[ALIAS.get(name, name)] = False
    if _cur != _prev:
        data = _load()
        data[_session[0]] = {k: v for k, v in _cur.items() if v}
        if len(data) > 200:
            data = dict(list(data.items())[-200:])
        _save(data)
