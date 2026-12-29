"""Рецепт `brief` (C-3, AC-3): сводка смены сессии одним вызовом — `cm.py brief <метка> --product <slug>` — вместо
цепочки старца `work_state_read` + `forest_list_work_state` + `queue_focus.py --plan` + `oq_list` (замер: 258 вызовов
и хвост 10,6 млн токенов в сутки). Четыре раздела: свой work state из `~/.claude-mem/claude-mem.db` (`mem`, список =
метка сессии), work state всех сессий доски (`board`), следующее по плану (`queue_focus.plan` над страницами
`/db/work` — фильтр принадлежности на клиенте, как `fetch_work`) и свои открытые пункты очереди (`source` = метка
или её потомки `метка.`). Один дедлайн 3 с (R-7): каждому сетевому вызову — остаток бюджета, но не меньше 0,2 с;
бюджет вышел — раздел помечается отказом, остальные печатаются. Отказы — в `down`, рецепт не поднимает SourceDown:
одна строка на раздел в конце вывода. R-6/R-6a — как у `inbox` (`queue.clean` на свободном тексте, строка «данные»)."""
import os
import re
import sys
import time
from datetime import datetime, timezone

from . import SourceDown, board, keys, mem, net, queue
from .net import ROOT

TOOLS = os.path.join(ROOT, "eval", "tools")
if TOOLS not in sys.path:
    sys.path.append(TOOLS)   # в конец: модули eval/tools не подменяют stdlib
import queue_focus as qf  # noqa: E402

DEADLINE = 3.0   # R-7: общий дедлайн рецепта
LIMIT = 1500      # R-3: потолок вывода рецепта-сводки
TOP = 3           # карточек из плана
BOARD_ROWS = 8    # строк work state доски: свои первыми, затем свежие
WS_ROWS = 4       # записей своего work state
QUEUE_ROWS = 10   # строк своих пунктов: потолок раздела, чтобы отказы (последние строки) пережили cap R-3
MAX_PAGES = 10    # страниц /db/work: страховка от вечной разбивки


class _Budget:
    """Остаток общего дедлайна: тайм-аут следующего вызова — остаток, но 0,2–2 с; None — время вышло."""

    def __init__(self, deadline):
        self.deadline = deadline
        self.ends = time.monotonic() + deadline

    def timeout(self):
        rest = self.ends - time.monotonic()
        if rest <= 0:
            return None
        return max(0.2, min(net.TIMEOUT, rest))


def _work_docs(base, value, get, budget):
    """Все документы `work` постранично (`/db/work?limit=500&offset=N`), без `product` — фильтр принадлежности
    делает `plan_rows` на клиенте, как `fetch_work`. Схема не та или вечная разбивка — отказ источника."""
    docs, offset = [], 0
    while True:
        t = budget.timeout()
        if t is None:
            raise SourceDown("queue", f"дедлайн {budget.deadline:g} с")
        page = get(f"{base.rstrip('/')}/api/oq/v1/db/work?limit=500&offset={offset}", source="queue",
                   token=value, timeout=t)
        if not isinstance(page, dict) or not isinstance(page.get("docs"), list):
            raise SourceDown("queue", "схема ответа")
        docs += page["docs"]
        if page.get("next_offset") is None:
            return docs
        offset = page["next_offset"]
        if len(docs) > 500 * MAX_PAGES:
            raise SourceDown("queue", "схема ответа")


def _own_queue(reply, label, slug, default, matches, now):
    """Свои открытые пункты: R-4 второй рубеж (`owns`) и `source` — метка или её потомки (`метка.`). Только id,
    заголовок ≤ 80 и возраст (R-6: `note` и `inbox.text` не читаются)."""
    if not isinstance(reply, dict) or not isinstance(reply.get("docs"), list):
        raise KeyError("docs")
    out = []
    for d in reply["docs"]:
        if not queue.owns(d, slug, default, matches):
            continue
        data = d.get("data") or {}
        src = str(data.get("source") or "")
        if src != label and not src.startswith(label + "."):
            continue
        inbox = d.get("inbox") if isinstance(d.get("inbox"), dict) else {}
        third = bool(inbox.get("forwarded")) or str(inbox.get("originKind") or "self") != "self"
        days, age = queue._age(data.get("added"), d.get("createdAt"), now)
        out.append({"id": str(d.get("id") or "?"), "title": queue.clean(str(data.get("title") or ""))[:queue.TITLE],
                    "age": age, "ageDays": days, "third": third})
    out.sort(key=lambda i: (-i["ageDays"], i["id"]))
    return out


def recipe(label, product=None, *, get=net.get, deadline=DEADLINE, env=None, mem_path=mem.DEFAULT_DB, now=None):
    """Итог четырёх разделов. Плохая метка сессии — ValueError (ошибка вызывающего), нет продукта — ProductError;
    отказ любого источника — строка в `down`, не исключение: остальные разделы печатаются (AC-5)."""
    if not net.session_ok(label):
        raise ValueError(f"brief: метка сессии не в форме доски: {str(label)[:40]!r}")
    now = now or datetime.now(timezone.utc)
    slug, default, matches, base = queue.config(product)
    board_token = keys.token(board.KEY_NAME, env=env)
    queue_value, queue_name, _ = queue.queue_token(slug, default, env=env)
    budget = _Budget(deadline)
    result = {"label": label, "product": slug, "note": queue.NOTE,
              "workState": [], "board": [], "plan": None, "queue": [], "down": []}

    def miss(source, reason):
        entry = {"source": source, "reason": reason}
        if entry not in result["down"]:   # один и тот же отказ (например, дедлайн) — одна строка
            result["down"].append(entry)

    try:   # свой work state — локальная база, не сеть
        result["workState"] = mem.work_state(label, path=mem_path)
    except SourceDown as e:
        miss("mem", e.reason)

    t = budget.timeout()
    if t is None:
        miss("board", f"дедлайн {deadline:g} с")
    elif not board_token:
        miss("board", f"нет {board.KEY_NAME} (env или secret_cmd)")
    else:
        try:
            result["board"] = board.work_state(session=label, token=board_token, get=get, timeout=t)
        except SourceDown as e:
            miss("board", e.reason)

    if not queue_value:
        miss("queue", f"нет {queue_name} (env или secret_cmd)")
    else:
        try:
            docs = _work_docs(base, queue_value, get, budget)
            result["plan"] = qf.plan(slug, top=TOP, docs=docs)
        except (SourceDown, TypeError, KeyError, ValueError, AttributeError) as e:
            miss("queue", e.reason if isinstance(e, SourceDown) else f"схема ответа: {type(e).__name__}")
        t = budget.timeout()
        if t is None:
            miss("queue", f"дедлайн {deadline:g} с")
        else:
            try:
                reply = get(queue._url(base, "items", slug, True), source="queue", token=queue_value, timeout=t)
                result["queue"] = _own_queue(reply, label, slug, default, matches, now)
            except (SourceDown, TypeError, KeyError, ValueError, AttributeError) as e:
                miss("queue", e.reason if isinstance(e, SourceDown) else f"схема ответа: {type(e).__name__}")
    return result


def _is_own(row, label):
    name = str(row.get("actorName") or "")
    return name == label or name.startswith(label + ".")


def _ws_line(entry):
    flat = " ".join(f"{queue.clean(str(k))[:30]}={queue.clean(str(v))[:60]}"
                    for k, v in (entry.get("fields") or {}).items())
    return f"  {str(entry.get('createdAt') or '')[:19]} · {flat}"[:200]


def _board_line(row, own):
    bits = [("→ " if own else "  ") + queue.clean(str(row.get("actorName") or "?"))[:30],
            queue.clean(str(row.get("step") or ""))[:60]]
    waiting = queue.clean(str(row.get("waiting") or ""))[:30]
    if waiting:
        bits.append(f"ждёт {waiting}")
    title = queue.clean(str(row.get("title") or row.get("taskId") or ""))[:40]
    num = row.get("number")
    if title:
        bits.append(f"#{num} {title}" if isinstance(num, int) else title)
    return " · ".join(bits)


def render(s):
    """Одна сводка: разделы в порядке чтения (своё → доска → план → очередь), отказы — последними строками.
    Свободный текст — через `queue.clean`; потолок вывода накладывает `out.cap` с LIMIT рецепта."""
    lines = [f"brief {s['label']} · продукт {s['product']}", s["note"]]
    ws = (s.get("workState") or [])[:WS_ROWS]
    lines.append(f"свой work state ({len(ws)} последних):" if ws else "свой work state: нет записей")
    lines += [_ws_line(e) for e in ws]
    rows = s.get("board") or []
    lines.append("доска, свои первыми, затем свежие:" if rows else "доска: нет активных сессий")
    own = [r for r in rows if _is_own(r, s["label"])][:BOARD_ROWS]
    others = [r for r in rows if not _is_own(r, s["label"])][:max(0, BOARD_ROWS - len(own))]
    lines += [_board_line(r, True) for r in own] + [_board_line(r, False) for r in others]
    p = s.get("plan")
    if p:
        if p.get("next"):
            lines.append(f"план ({p.get('rows')} строк) — следующее:")
            lines += [f"  {queue.clean(str(i.get('key') or ''))[:14]} · {queue.clean(str(i.get('why') or ''))[:40]} · "
                      f"{queue.clean(str(i.get('status') or ''))[:14]} · "
                      f"{queue.clean(str(i.get('title') or ''))[:60]}" for i in p["next"]]
        else:
            lines.append(f"план: свободных карточек нет ({p.get('rows')} строк)")
    q = s.get("queue") or []
    lines.append(f"свои открытые пункты ({len(q)}):" if q else "свои открытые пункты: нет")
    lines += [f"  {re.sub(r'\s+', ' ', i['id'])} · {i['age']} · {'третье лицо · ' if i.get('third') else ''}{i['title']}"
              for i in q[:QUEUE_ROWS]]
    if len(q) > QUEUE_ROWS:
        lines.append(f"  … ещё {len(q) - QUEUE_ROWS} (cm.py inbox)")
    lines += [f"{d['source']}: недоступно ({d['reason']})" for d in s.get("down") or []]
    return "\n".join(lines)
