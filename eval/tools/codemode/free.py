"""Свободный режим (C-4, SE-162): `python3 -I eval/tools/cm.py run - [--product <slug>] [--session <метка>]
<<'PY' … PY` — скрипт агента на stdin получает объекты `board`, `queue`, `mem`, `gh` и печатает итог через `print`;
вход печатает его stdout с потолком 4000 знаков на границе строки (R-3, `out.FREE_LIMIT`).

Объекты — тонкие классы над модулями C-1…C-3, только чтение (R-1): белый список методов, как у `gh`. Сырых ответов
очереди у скрипта нет — `queue.inbox()` возвращает уже очищенный итог, поэтому `note` и `inbox.text` не печатаются
случайно (R-6); раз данные очереди дошли, итог получает метку «данные» (R-6a). Бюджет времени — у каждого вызова
источника свой (2 с, R-7); общего дедлайна нет: вызовов у скрипта сколько угодно, страж — тайм-аут вызывающего shell.
Захват stdout и stderr скрипта ограничен по памяти (`STORE`): печатается всё равно только начало, но runaway-печать
не растит процесс; строка «сверх буфера» о размере хвоста входит в потолок R-3. Ошибка в скрипте — traceback и код 1,
включая `sys.exit("причина")`: причина печатается в stderr, как у python, а ненулевой код скрипта сворачивается в 1,
чтобы не маскироваться под коды входа (2 и 3); отказ источника — частичный итог, одна строка и код 3; ошибка
продукта — код 2 (AC-5). Токены приходят из env (R-5), а env виден и самому скрипту: не печатайте его целиком.
Только stdlib (R-8)."""
import contextlib
import sys
import traceback

from . import SourceDown, board, gh, mem, net, out, queue

products = queue.products   # тот же модуль Нерва, что у рецептов

STORE = 65536   # потолок захвата stdout/stderr скрипта: печатается начало (R-3), хвост не хранится


class _Capped:
    """Буфер захвата с потолком памяти: хранит первые `store` символов, про остальное помнит только длину —
    runaway-печать не растит процесс. `write` возвращает длину — протокол файла."""

    def __init__(self, store=STORE):
        self._store = store
        self._parts = []
        self._size = 0
        self.dropped = 0   # символов сверх буфера

    def write(self, text):
        room = self._store - self._size
        if len(text) <= room:
            self._parts.append(text)
            self._size += len(text)
        else:
            if room > 0:
                self._parts.append(text[:room])
                self._size += room
            self.dropped += len(text) - max(room, 0)
        return len(text)

    def flush(self):
        pass

    def head(self):
        return "".join(self._parts)


class Board:
    """Доска t-boards: `card(task_id)` — контекст карточки одним GET (`task`, `meta`, `lease`, `approvals`, `links`,
    `comments`), `card_by_key(key)` — тот же контекст по ключу доски (`SE-237`), `work_state()` — состояния сессий,
    свежие сверху. `--session` входа — метка в заголовке `x-t-boards-session`, как у `brief`; без неё запрос
    анонимный."""

    def __init__(self, session=None):
        self.session = session

    def card(self, task_id):
        return board.card(task_id, session=self.session)

    def card_by_key(self, key):
        return board.card_by_key(key, session=self.session)

    def work_state(self):
        return board.work_state(session=self.session)


class Queue:
    """Очередь владельца: `inbox()` — открытые пункты (id, заголовок ≤ 80, возраст, `agentStatus`, «третье лицо»),
    как рецепт `inbox`; `plan()` — строки плана продукта (id, заголовок ≤ 80, track, status, who, planStart,
    planEnd, cards) в порядке чтения, без `note` и `link` (R-6, `SE-237`). Продукт — `--product` входа. После
    удачного `inbox()` или `plan()` итог свободного режима получает метку «данные» (R-6a)."""

    def __init__(self, product=None):
        self.product = product
        self.used = False

    def inbox(self, product=None):
        value = queue.recipe(product or self.product)
        self.used = True   # метка «данные» — когда данные реально пришли, не при отказе источника
        return value

    def plan(self, product=None):
        value = queue.plan(product or self.product)
        self.used = True
        return value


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


def objects(product=None, session=None):
    """Пространство имён скрипта: `board`, `queue`, `mem`, `gh` и `__name__` — как у настоящего скрипта."""
    return {"board": Board(session), "queue": Queue(product), "mem": Mem(), "gh": Gh(),
            "__name__": "__main__"}


def _capped_text(head, dropped, extra=()):
    """`head` с потолком R-3, где строка о хвосте сверх буфера и строки `extra` резервят себе место — метки
    не отбрасываются обрезкой, а итог остаётся в пределах потолка."""
    tail = list(extra)
    if dropped:
        tail.append(f"…+{dropped} симв. сверх буфера захвата")
    room = out.FREE_LIMIT - sum(len(line) + 1 for line in tail)
    text = out.cap(head, limit=max(room, 0), advice=out.FREE_ADVICE) if head else ""
    for line in tail:
        text = (text + "\n" if text else "") + line
    return text


def _finish(ns, out_buf, err_buf):
    """Напечатать накопленное после исполнения: итог в stdout — с меткой «данные», если данные очереди дошли
    (R-6a); stderr скрипта — с тем же потолком, чтобы диагностика не лилась без границы."""
    note = (queue.NOTE,) if ns["queue"].used and queue.NOTE not in out_buf.head() else ()
    text = _capped_text(out_buf.head(), out_buf.dropped, extra=note)
    if text:
        sys.stdout.write(text if text.endswith("\n") else text + "\n")
    err = _capped_text(err_buf.head(), err_buf.dropped)
    if err:
        sys.stderr.write(err if err.endswith("\n") else err + "\n")


def run(script, *, product=None, session=None):
    """Исполнить `script` с объектами и напечатать его stdout с потолком R-3. Возврат — код выхода: 0; 1 — ошибка
    в скрипте (traceback в stderr); 3 — отказ источника, частичный итог и одна строка без traceback; 2 — ошибка
    продукта или аргумента (`--product`, `--session`)."""
    try:
        queue.config(product)   # продукт и queue.url — ошибка аргумента (код 2), не источника и не скрипта
    except products.ProductError as e:
        print(f"cm.py: {e}", file=sys.stderr)
        return 2
    if session is not None and not net.session_ok(session):
        print(f"cm.py: метка сессии не в форме доски: {str(session)[:40]!r}", file=sys.stderr)
        return 2
    ns = objects(product, session)
    out_buf, err_buf = _Capped(), _Capped()
    try:
        code = compile(script, "<cm.py run>", "exec")
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
            exec(code, ns)
    except SystemExit as e:   # конец скрипта: 0 и None — успех; остальное сворачивается в 1 (код 1 — «ошибка»)
        _finish(ns, out_buf, err_buf)
        if e.code is None or e.code == 0:
            return 0
        if not isinstance(e.code, int):
            print(e.code, file=sys.stderr)   # python печатает причину sys.exit("…") в stderr и выходит с 1
        return 1
    except SourceDown as e:
        _finish(ns, out_buf, err_buf)
        print(e, file=sys.stderr)
        return 3
    except products.ProductError as e:   # конфигурация продукта, а не логика скрипта
        _finish(ns, out_buf, err_buf)
        print(f"cm.py: {e}", file=sys.stderr)
        return 2
    except Exception:
        _finish(ns, out_buf, err_buf)
        traceback.print_exc()
        return 1
    _finish(ns, out_buf, err_buf)
    return 0
