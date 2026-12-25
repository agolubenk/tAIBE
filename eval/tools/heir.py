#!/usr/bin/env python3
"""
Наследник, которого роль открывает сама (OPS-143, решение владельца taibe-d-spawn-heir-2312 = A): пропуск и метка «один
наследник на сессию». Зовёт только spawn_session.sh --handoff, запущенный внутри сессии Claude Code.

  heir.py claim --role KEY     пропуск (team_status.py gate; SPAWN_GATE здесь не читается), затем метка (mark_path).
                               0 — можно открывать, в stdout ключ отмены; 6 — пропуск закрыт или не проверен;
                               7 — наследник у этой линии уже есть или линия не известна
  heir.py release              окно не открылось — снять свою метку; ключ отмены — в stdin

Метка создаётся атомарно (O_EXCL): два одновременных вызова не откроют двух наследников. Ключ отмены знает только
вызвавший скрипт, в метке — его sha256: снять метку отдельной командой нельзя. Прерванный запуск метку оставляет —
второго наследника не будет: снять её может только владелец. Кто и чьего наследника открывает, проверяет merge_guard_heir.py.
Только stdlib, запуск python3 -I.
"""
import argparse
import hashlib
import json
import os
import secrets
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lineage as L  # noqa: E402

RC_GATE = 6
RC_TAKEN = 7
GATE_CLOSED = 3  # team_status.py gate: мало памяти или сессий уже max_sessions


def own_line():
    """Линия вызвавшей сессии: окружение, иначе первый промпт (сессия после --resume). "" — линии нет."""
    line = os.environ.get("TAIBE_LINEAGE", "")
    if not line:
        sx = L.Sys()
        me = L.ancestor_claude(sx.procs(), os.getpid())
        line = (L.session_line(sx, me) if me else None) or ""
    return line if L.valid_line(line) else ""


def mark_path(line):
    """Метка наследника линии. Не в папке линий: ту правят агенты, а реестр сессий merge-guard закрывает целиком."""
    return L.sessions_dir() / "heirs" / (L.line_key(line) + ".heir")


def heir_of(line, role):
    """Чем занято место наследника линии: метка или запись открытого окна той же роли; "" — свободно. Записи других
    ролей не в счёт: Координатор открывает роли, и их линии продолжают его линию."""
    if os.path.lexists(mark_path(line)):
        return f"метка {mark_path(line).name}"
    for child, path in L.line_records():
        if child.rpartition(".")[0] == line and ((L.read_json(path) or {}).get("role") or "") == role:
            return f"запись линии {child}"
    return ""


def gate():
    """None — пропуск открыт; иначе причина. Сломанная проверка — тоже отказ."""
    try:
        r = subprocess.run([sys.executable, "-I", str(Path(__file__).resolve().with_name("team_status.py")), "gate"],
                           capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.SubprocessError) as exc:
        return f"пропуск не проверен: {exc.__class__.__name__}"
    if r.returncode == 0:
        return None
    said = (r.stdout or r.stderr).strip()[-300:]
    return said if r.returncode == GATE_CLOSED else f"пропуск не проверен (код {r.returncode}): {said}"


def claim(role):
    line = own_line()
    if role and not line:
        print("heir: линия этой сессии не известна — одного наследника на сессию не проверить, не открываю. Сообщи "
              "координатору.", file=sys.stderr)
        return RC_TAKEN
    if line and (busy := heir_of(line, role)):
        print(f"heir: у линии {line} наследник уже есть ({busy}) — второго не открываю. Он не поднялся — сообщи "
              "координатору: метку снимает только владелец.", file=sys.stderr)
        return RC_TAKEN
    if why := gate():
        print(f"heir: наследник не открыт: {why}. Пропуск из сессии не выключается: запиши handoff и сообщи "
              "координатору.", file=sys.stderr)
        return RC_GATE
    if not line:  # сессия без линии (не роль, открыта руками): метить нечего
        return 0
    key = secrets.token_hex(16)
    path = mark_path(line)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        print(f"heir: у линии {line} наследник уже открывается — второго не открываю.", file=sys.stderr)
        return RC_TAKEN
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump({"line": line, "role": role, "at": L.stamp(), "key": digest(key)}, f, ensure_ascii=False)
    print(key)
    return 0


def digest(key):
    return hashlib.sha256(key.encode()).hexdigest()


def release(key):
    line = own_line()
    path = mark_path(line) if line else None
    if not key or path is None or (L.read_json(path) or {}).get("key") != digest(key):
        print("heir: метка не снята — ключ отмены не подходит", file=sys.stderr)
        return RC_TAKEN
    os.unlink(path)
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="heir.py", description=__doc__.split("\n\n", 1)[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("claim").add_argument("--role", default="")
    sub.add_parser("release")
    a = ap.parse_args(argv)
    try:
        return claim(a.role) if a.cmd == "claim" else release(sys.stdin.read().strip())
    except OSError as exc:  # папка меток не пишется — без метки не открываем
        print(f"heir: {exc}", file=sys.stderr)
        return RC_TAKEN


if __name__ == "__main__":
    sys.exit(main())
