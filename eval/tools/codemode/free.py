"""Свободный режим (C-4, SE-162): `python3 -I eval/tools/cm.py run - <<'PY' … PY` — скрипт агента на stdin получает
объекты `board`, `queue`, `mem`, `gh` и печатает итог через `print`; вход печатает его stdout с потолком 4000 знаков
на границе строки (R-3, `out.FREE_LIMIT`).

Объекты — тонкие классы над модулями C-1…C-3, только чтение (R-1): белый список методов, как у `gh`. Сырых ответов
очереди у скрипта нет — `queue.inbox()` возвращает уже очищенный итог, поэтому `note` и `inbox.text` не печатаются
случайно (R-6). Бюджет времени — у каждого вызова источника свой (2 с, R-7); общего дедлайна нет: вызовов у скрипта
сколько угодно. Ошибка в скрипте — traceback и код 1; отказ источника — одна строка и код 3; ошибка продукта — код 2
(AC-5). Только stdlib (R-8)."""
import contextlib
import io
import sys
import traceback

from . import SourceDown, board, gh, mem, out, queue

products = queue.products   # тот же модуль Нерва, что у рецептов


class Board:
    """Доска t-boards: `card(task_id)` — контекст карточки одним GET (`task`, `meta`, `lease`, `approvals`, `links`,
    `comments`), `work_state()` — состояния сессий, свежие сверху."""

    def card(self, task_id):
        return board.card(task_id)

    def work_state(self):
        return board.work_state()


class Queue:
    """Очередь владельца: `inbox()` — открытые пункты (id, заголовок ≤ 80, возраст, `agentStatus`, «третье лицо»),
    как рецепт `inbox`; `note` и `inbox.text` в итог не попадают (R-6). Продукт — `--product` входа."""

    def __init__(self, product=None):
        self.product = product

    def inbox(self, product=None):
        return queue.recipe(product or self.product)


class Mem:
    """Память claude-mem, только чтение: `search(keys)` — счётчик совпадений и свежие заголовки по ключам TB-113,
    `work_state(list)` — последние записи списка."""

    def search(self, keys):
        return mem.search(keys)

    def work_state(self, list_name):
        return mem.work_state(list_name)


class Gh:
    """GitHub подпроцессом: `run(args)` — белый список `pr view|checks|list`, `run list|view`, `api` только GET (R-1);
    запись — NotAllowed, это ошибка в скрипте (traceback, код 1)."""

    def run(self, args):
        return gh.run(args)


def objects(product=None):
    """Пространство имён скрипта: `board`, `queue`, `mem`, `gh`."""
    return {"board": Board(), "queue": Queue(product), "mem": Mem(), "gh": Gh()}


def _emit(text):
    """Напечатать итог скрипта с потолком R-3 и одним завершающим переводом строки."""
    text = out.cap(text, limit=out.FREE_LIMIT)
    if text:
        sys.stdout.write(text if text.endswith("\n") else text + "\n")


def run(script, *, product=None):
    """Исполнить `script` с объектами и напечатать его stdout с потолком R-3. Возврат — код выхода: 0; 1 — ошибка
    в скрипте (traceback в stderr); 3 — отказ источника, одна строка без traceback; 2 — ошибка продукта."""
    try:
        queue.config(product)   # продукт и queue.url — ошибка аргумента (код 2), не источника и не скрипта
    except products.ProductError as e:
        print(f"cm.py: {e}", file=sys.stderr)
        return 2
    buf = io.StringIO()
    try:
        code = compile(script, "<cm.py run>", "exec")
        with contextlib.redirect_stdout(buf):
            exec(code, objects(product))
    except SystemExit as e:   # sys.exit() в скрипте — конец скрипта, а не ошибка
        _emit(buf.getvalue())
        rc = e.code if isinstance(e.code, int) else 0
        return rc if rc >= 0 else 1
    except SourceDown as e:
        print(e, file=sys.stderr)
        return 3
    except products.ProductError as e:   # конфигурация продукта, а не логика скрипта
        print(f"cm.py: {e}", file=sys.stderr)
        return 2
    except Exception:
        traceback.print_exc()
        return 1
    _emit(buf.getvalue())
    return 0
