#!/usr/bin/env python3
"""agent-loop — автономный круг из шести ИИ-ролей, который циклически возвращается к владельцу.

    python3 -I infra/agent-loop/agent_loop.py cycle [--dry] [--model M] [--timeout 120]
    python3 -I infra/agent-loop/agent_loop.py outbox            # что ждёт владельца (outbox.md)
    python3 -I infra/agent-loop/agent_loop.py answer a-000001 "текст ответа"
    python3 -I infra/agent-loop/agent_loop.py owner "комментарий владельца"
    python3 -I infra/agent-loop/agent_loop.py permit p-000001 granted "с какими условиями"
    python3 -I infra/agent-loop/agent_loop.py facts              # освежить карту репо для контекста
    python3 -I infra/agent-loop/agent_loop.py status
    python3 -I infra/agent-loop/agent_loop.py serve [--interval 3600] [--retry 600] [--model M]

Состояние — `state/` рядом со скриптом (gitignored): journal.jsonl, outbox.md, facts.md, repo-map.md,
heartbeat.json, loop.lock, STOP.
"""
import argparse
import contextlib
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from core import loop, model, store  # noqa: E402

DEFAULT_ROOT = os.environ.get("AGENT_LOOP_STATE", os.path.join(HERE, "state"))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))


def heartbeat(root, **fields):
    rec = {"at": store.now_iso()}
    rec.update(fields)
    with open(os.path.join(root, "heartbeat.json"), "w", encoding="utf-8") as f:
        json.dump(rec, f, ensure_ascii=False)


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


@contextlib.contextmanager
def run_lock(root):
    os.makedirs(root, exist_ok=True)
    path = os.path.join(root, "loop.lock")
    for _ in range(2):
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, str(os.getpid()).encode())
            os.close(fd)
            break
        except FileExistsError:
            try:
                pid = int(open(path, encoding="utf-8").read().strip() or 0)
            except (ValueError, FileNotFoundError):
                pid = 0
            if pid and _pid_alive(pid):
                raise SystemExit(f"цикл уже идёт (pid {pid}); сними state/loop.lock, если он протух")
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
    else:
        raise SystemExit("не удалось взять state/loop.lock")
    try:
        yield
    finally:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


def dry_call(messages, role):
    rid = role["id"]
    return {
        "dreamer": "Идея: круг сам приносит владельцу одну мысль в час и не ждёт, пока его спросят. (проба)",
        "engineer": "Шаг: записать цикл в journal.jsonl и проверить, что next_id не повторяется. (проба)",
        "critic": "Риск: модель может быть недоступна — цикл должен фиксировать ошибку и не терять журнал. (проба)",
        "researcher": "Из контекста известно только состояние журнала; остальное — не проверял. (проба)",
        "keeper": "Прошлых ответов владельца пока нет — это первый цикл. (проба)",
        "liaison": (
            "ВОПРОС: Подтверждаешь ли права круга: своя ветка, тесты, без пуша в board-agents? "
            "| ЗАЧЕМ: от ответа зависит, что роли смогут делать сами\n"
            "РАЗРЕШЕНИЕ: обучить локальную модель на ночь | ЗАЧЕМ: свой ИИ без внешних ключей "
            "| РИСК: диск и CPU Mac, откат удалением модели\n"
            "Спрашивать больше нечего: остальное в рамках."
        ),
    }.get(rid, "…")


def real_call(model_name, timeout=120):
    return lambda messages, role: model.call_model(messages, model_name, timeout=timeout)


def print_outbox(root):
    print(loop.outbox_text(root), end="")


def print_status(root):
    st = loop.status(root)
    print(f"циклов: {st['cycles']} (последний {st['cycle'] or '—'}, {st['last_status'] or '—'}), мыслей: {st['thoughts']}")
    print(f"открытых вопросов: {len(st['open_asks'])}, ждут разрешения: {len(st['pending_permits'])}")
    for a in st["open_asks"]:
        print(f"  ❓ {a['id']}: {a['text']}")
    for p in st["pending_permits"]:
        print(f"  🔓 {p['id']}: {p['topic']}")
    for e in st["last_errors"]:
        print(f"  ⚠ ошибка роли {e['role']}: {e['error'][:120]}")
    hb = os.path.join(root, "heartbeat.json")
    if os.path.isfile(hb):
        with open(hb, encoding="utf-8") as f:
            print("сердцебиение:", f.read().strip())


def cmd_cycle(args):
    call = dry_call if args.dry else real_call(args.model or model.DEFAULT_MODEL, timeout=args.timeout)
    res = loop.run_cycle(args.root, call, model="dry" if args.dry else (args.model or model.DEFAULT_MODEL), dry=args.dry)
    print(f"цикл {res['cycle']}: мыслей {len(res['thoughts'])}"
          + (f", ошибок {len(res['errors'])}" if res["errors"] else ""))
    for e in res["errors"]:
        print(f"  ⚠ {e['role']}: {e['error'][:120]}", file=sys.stderr)
    if res["ask"]:
        print(f"❓ {res['ask']['id']}: {res['ask']['text']}")
    for p in res["permits"]:
        print(f"🔓 {p['id']}: {p['topic']}")
    if not res["ask"] and not res["permits"]:
        print("спрашивать нечего")
    return res


def cmd_cycle_cli(args):
    with run_lock(args.root):
        res = cmd_cycle(args)
        heartbeat(args.root, cycle=res["cycle"], error=None)
    return res


def cmd_serve(args):
    with run_lock(args.root):
        while True:
            if os.path.exists(os.path.join(args.root, "STOP")):
                print("STOP найден — выхожу")
                return
            started = time.time()
            try:
                args.dry = False
                res = cmd_cycle(args)
                heartbeat(args.root, cycle=res["cycle"], error=None, interval=args.interval)
                sleep_s = args.interval
            except Exception as e:  # цикл не должен умирать из-за одной ошибки модели
                print(f"ошибка цикла: {e}", file=sys.stderr)
                heartbeat(args.root, error=str(e)[:300], interval=args.interval)
                sleep_s = min(args.interval, args.retry)
            time.sleep(max(1, sleep_s - (time.time() - started)))


def cmd_facts(args):
    text = loop.build_repo_map(REPO)
    os.makedirs(args.root, exist_ok=True)
    path = os.path.join(args.root, "repo-map.md")
    with open(path, "w", encoding="utf-8") as f:
        f.write(text + "\n")
    print(f"карта репо: {len(text)} символов → {path}")


def main(argv=None):
    p = argparse.ArgumentParser(prog="agent_loop.py")
    p.add_argument("--root", default=DEFAULT_ROOT, help="каталог состояния (по умолчанию state/)")
    sub = p.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("cycle")
    c.add_argument("--dry", action="store_true", help="без вызова модели (шаблонные мысли)")
    c.add_argument("--model", default="")
    c.add_argument("--timeout", type=int, default=120, help="предел на ответ модели, с")
    c.set_defaults(fn=cmd_cycle_cli)

    o = sub.add_parser("outbox")
    o.set_defaults(fn=lambda a: print_outbox(a.root))

    s = sub.add_parser("status")
    s.set_defaults(fn=lambda a: print_status(a.root))

    a = sub.add_parser("answer")
    a.add_argument("ask_id")
    a.add_argument("text")
    a.set_defaults(fn=lambda a: (loop.answer(a.root, a.ask_id, a.text), print(f"ответ на {a.ask_id} записан"))[1])

    n = sub.add_parser("owner")
    n.add_argument("text")
    n.set_defaults(fn=lambda a: (loop.owner_note(a.root, a.text), print("комментарий владельца записан"))[1])

    pm = sub.add_parser("permit")
    pm.add_argument("permit_id")
    pm.add_argument("verdict", choices=loop.PERMIT_VERDICTS)
    pm.add_argument("conditions", nargs="?", default="")
    pm.set_defaults(fn=lambda a: (loop.decide_permit(a.root, a.permit_id, a.verdict, a.conditions),
                                  print(f"разрешение {a.permit_id}: {a.verdict}"))[1])

    f = sub.add_parser("facts")
    f.set_defaults(fn=cmd_facts)

    sv = sub.add_parser("serve")
    sv.add_argument("--interval", type=int, default=3600)
    sv.add_argument("--retry", type=int, default=600, help="пауза после ошибки цикла, с")
    sv.add_argument("--dry", action="store_true")
    sv.add_argument("--model", default="")
    sv.add_argument("--timeout", type=int, default=120)
    sv.set_defaults(fn=cmd_serve)

    args = p.parse_args(argv)
    try:
        args.fn(args)
    except (ValueError, RuntimeError) as e:
        print(f"ошибка: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
