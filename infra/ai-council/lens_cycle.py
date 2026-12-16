"""Линза-цикл ревью PR: модели по очереди договариваются о находках одной части диффа (решение владельца 16.12).

Зачем: одна локальная модель на линзе даёт шум (замер 16.12 на трёх диффах: Kimi ответила в 1 части из 7, devstral —
общими фразами, gpt-oss — ложные «функция не определена»). В цикле участники видят находки друг друга, поддерживают
или снимают их с уликой; вето есть у каждой модели.

Каждый ход видит, обязательно:
  1. исходную задачу целиком — system и user от glm_pr_review (линза, описание PR, часть диффа), без сокращений;
  2. журнал находок с голосами — его ведёт код, не модель;
  3. прежние неудачи: снятые находки с причиной и сорванные ходы этого прогона, неудачи прошлых прогонов этого PR,
     последние снятые находки других PR (частые ошибки рецензентов).
Контекст хода не растёт с числом кругов: задача — до ~9,3 тыс. токенов на части 24 000 симв. (замер 16.12:
8 770 у qwen, 9 264 у devstral), журнал и неудачи — до ~2,5 тыс. Полная переписка в окне devstral (16 384 минус
3 000 на ответ) выдержала бы ~4 хода, поэтому — журнал, а не переписка.

Голос по находке, последний голос модели заменяет прежний:
  agree — поддержать; veto — снять: с уликой (путь из диффа или точная цитата из него) находка снята, без улики —
  спорная; keep — оспорить снятие с уликой: находка спорная.
Состояние: снята — есть вето с уликой и нет keep с уликой; спорная — любое другое вето; подтверждена — ≥ 2 сторонника;
иначе открыта. Конец: каждый участник в строю сходил удачно последним ходом и голосовал по каждой находке, последний ход
не добавил новых; или MAX_CYCLES кругов; или CYCLE_DEADLINE_S. Два сорванных хода подряд — участник выбывает.
Итог — JSON формата SYSTEM glm_pr_review: fail, если жива находка major/critical (подтверждённая, спорная или
открытая — fail локальной линзы перепроверяет следующее звено цепочки), иначе accept.
"""
import hashlib
import json
import os
import re
import time
from pathlib import Path

from opencode_client import Result

MAX_CYCLES = 3
MAX_ITEMS = 10
MAX_NEW = 3
TURN_TOKENS = 3000          # голоса и до 3 новых находок; у Kimi свой num_predict (owui_client.MODELS)
CYCLE_DEADLINE_S = 1200     # на одну часть диффа: ходы 16.12 — 30–240 с, 4–6 ходов
CHARS_PER_TOKEN = 2.6       # замер 16.12: 24 424 симв. = 8 770 (qwen) … 9 264 (devstral) токенов
PR_KEEP, GLOBAL_KEEP = 12, 6
SEVERE = ("critical", "major")
STATE = Path(os.environ.get("LENS_CYCLE_STATE", "~/.local/state/taibe/council/lens-cycle")).expanduser()

CYCLE_NOTE = "\n\nСейчас идёт цикл согласования нескольких рецензентов: формат ответа — в последнем сообщении."
PROTOCOL = """Цикл согласования. Вы — участник «{me}» ({names}), круг {cycle} из {max_cycles}. Другие участники увидят ваши голоса.

{ledger}

Ваш ход:
1. Проверьте КАЖДУЮ находку журнала как оппонент: сначала ищите, почему она ложна, не по линзе или мелочь. Голос: veto — находка ложная или не по линзе (улика — файл и строка, можно вне диффа, или цитата из диффа); agree — дефект виден в диффе (улика — точная цитата строки диффа, где он виден; без цитаты голос не считается); keep — только для снятой находки, если не согласны со снятием (улика — цитата из диффа). Согласие с ложной находкой — ошибка рецензента.
2. Добавьте не больше {max_new} новых находок, которых нет в журнале и в прежних неудачах. Не повторяйте снятое.
3. Ответ — строго JSON, без рассуждений вокруг:
{{"votes":[{{"id":"F1","vote":"agree|veto|keep","reason":"...","evidence":"файл:строка или цитата"}}],"new":[{{"severity":"critical|major|minor","where":"файл:строка","scenario":"...","fix":"..."}}]}}
Новых находок нет — "new": []."""


def short(model: str) -> str:
    return re.split(r"[-:]", model.rsplit("/", 1)[-1])[0].lower() or model


def diff_paths(task: str) -> set:
    paths = set(re.findall(r'^diff --git "?a/(\S+?)"? ', task, re.M)) | set(re.findall(r"^\+\+\+ b/(\S+)", task, re.M))
    return paths | {p.rsplit("/", 1)[-1] for p in paths}


def quoted(text: str, task: str) -> bool:
    """Есть цитата из задачи от 12 символов: в кавычках или поле evidence целиком."""
    text = (text or "").strip()
    quotes = re.findall(r"[`«\"]([^`»\"]{12,})[`»\"]", text) + ([text] if len(text) >= 12 else [])
    return any(q.strip() in task for q in quotes)


def evidence_ok(text: str, task: str, paths: set, vote: str = "veto") -> bool:
    """Улика голоса. agree и keep — цитата строки диффа, где дефект виден: находки — только по строкам диффа (SYSTEM),
    а согласие без проверки — шум (живой прогон 16.12 на #641: 7 подтверждённых находок, все — шум, вето 0).
    veto — ещё и путь из диффа: снять находку можно ссылкой на код вне диффа («функция есть в модуле, стр. 69»).
    Ложную улику перепроверяет следующее звено цепочки."""
    text = (text or "").strip()
    if len(text) < 8:
        return False
    if vote == "veto" and any(p and p in text for p in paths):
        return True
    return quoted(text, task)


def where_key(where: str) -> str:
    return re.sub(r"\s+", "", str(where or "")).lower()


def state(item: dict) -> str:
    """Подтверждена — автор и ещё один голос agree/keep с цитатой; голос без цитаты виден в журнале, но не считается."""
    votes = item["votes"].values()
    if any(v["vote"] == "veto" and v["evidence"] for v in votes) and not any(
            v["vote"] == "keep" and v["evidence"] for v in votes):
        return "struck"
    if any(v["vote"] == "veto" for v in votes):
        return "disputed"
    return "confirmed" if sum(v["vote"] in ("agree", "keep") and v["evidence"] for v in votes) >= 2 else "open"


STATE_RU = {"struck": "снята", "disputed": "спорная", "confirmed": "подтверждена", "open": "открыта"}


class Store:
    """Неудачи прошлых прогонов: по PR и линзе — PR_KEEP строк, по линзе для всех PR — GLOBAL_KEEP. Сбой записи не
    мешает ревью."""

    def __init__(self, root: Path, scope: str, lens: str, task: str):
        key = scope if not scope.endswith(":pr-0") else scope + ":" + "|".join(sorted(diff_paths(task)))
        self.scope = key
        self.path = root / (hashlib.sha1(f"{key}|{lens}".encode()).hexdigest()[:16] + ".json")
        self.glob = root / ("_global-" + hashlib.sha1(lens.encode()).hexdigest()[:8] + ".json")

    @staticmethod
    def _read(path: Path) -> list:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return [x for x in data.get("fails", []) if isinstance(x, dict)]
        except (OSError, ValueError, AttributeError):
            return []

    @staticmethod
    def _write(path: Path, rows: list) -> None:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"fails": rows}, ensure_ascii=False), encoding="utf-8")
            tmp.replace(path)
        except OSError:
            pass

    def prior(self) -> tuple:
        mine = [x["what"] for x in self._read(self.path)][-PR_KEEP:]
        other = [x["what"] for x in self._read(self.glob) if x.get("scope") != self.scope][-GLOBAL_KEEP:]
        return mine, other

    def save(self, struck: list, failed: list) -> None:
        if struck or failed:
            self._write(self.path, (self._read(self.path) + [{"what": w} for w in struck + failed])[-PR_KEEP:])
        if struck:
            rows = self._read(self.glob) + [{"scope": self.scope, "what": w} for w in struck]
            self._write(self.glob, rows[-GLOBAL_KEEP * 3:])


def render(items: list, fails: list, prior: tuple, cut: int = 0) -> str:
    """Журнал и неудачи. cut: 1 — без других PR, 2 — без прошлых прогонов, 3 — короткие сценарии."""
    n = 120 if cut >= 3 else 400
    lines = ["Журнал находок:" if items else "Журнал находок пуст: вы первым ищете дефекты по линзе."]
    for it in items:
        votes = ", ".join(f"{m}: {v['vote']}" + ("" if v["evidence"] else " без улики")
                          + (f" («{v['reason'][:120]}»)" if v["vote"] != "agree" else "")
                          for m, v in it["votes"].items())
        lines.append(f"{it['id']} [{it['severity']}] {it['where']} — {it['scenario'][:n]}"
                     + (f" Исправление: {it['fix'][:n // 2]}" if it.get("fix") else "")
                     + f" | автор {it['by']} | голоса: {votes} | {STATE_RU[state(it)]}")
    mine, other = prior
    rows = [f"- этот прогон: {w}" for w in fails]
    if cut < 2:
        rows += [f"- прошлый прогон этого PR: {w}" for w in mine]
    if cut < 1:
        rows += [f"- другой PR: {w}" for w in other]
    if rows:
        lines += ["", "Прежние неудачи — не повторять:"] + rows
    return "\n".join(lines)


def apply(items: list, me: str, parsed: dict, task: str, paths: set, fails: list) -> int:
    """Голоса и новые находки одного хода; возвращает число новых находок."""
    by_id = {it["id"]: it for it in items}
    for v in parsed.get("votes") or []:
        if not isinstance(v, dict):
            continue
        it = by_id.get(str(v.get("id", "")).strip().upper())
        vote = str(v.get("vote", "")).strip().lower()
        if not it or vote not in ("agree", "veto", "keep"):
            continue
        reason = str(v.get("reason") or "").strip()
        ev = (me == it["by"] and vote == "veto") or evidence_ok(str(v.get("evidence") or ""), task, paths, vote) \
            or evidence_ok(reason, task, paths, vote)
        it["votes"][me] = {"vote": vote, "reason": reason[:200], "evidence": bool(ev)}
    added = 0
    for f in (parsed.get("new") or [])[:MAX_NEW]:
        if not isinstance(f, dict) or not str(f.get("where", "")).strip() or not str(f.get("scenario", "")).strip():
            continue
        key = where_key(f["where"])
        dup = next((it for it in items if it["key"] == key), None)
        if dup:
            dup["votes"].setdefault(me, {"vote": "agree", "reason": "та же находка", "evidence": True})
            continue
        if len(items) >= MAX_ITEMS:
            fails.append(f"журнал полон ({MAX_ITEMS}): находка {me} в {str(f['where'])[:60]} не принята")
            continue
        sev = str(f.get("severity", "minor")).lower()
        items.append({"id": f"F{len(items) + 1}", "key": key, "by": me,
                      "severity": sev if sev in ("critical", "major", "minor") else "minor",
                      "where": str(f["where"])[:120], "scenario": str(f["scenario"])[:400],
                      "fix": str(f.get("fix") or "")[:200],
                      "votes": {me: {"vote": "agree", "reason": "автор", "evidence": True}}})
        added += 1
    return added


def settled(items: list, took: set, active: list, ok_last: dict, added: int) -> bool:
    """Согласие: каждый участник в строю сходил удачно последним ходом (сорванный ходит ещё раз, пока не выбыл) и
    голосовал по каждой находке, а последний ход не добавил новых."""
    if added or len(active) < 2 or any(m not in took or not ok_last.get(m) for m in active):
        return False
    return all(m in it["votes"] for it in items for m in active)


def run(client, scope: str, purpose: str, models: tuple, messages: list, temperature: float = 0.2,
        state_dir: Path | None = None, clock=time.monotonic) -> Result:
    lens = purpose.split(".", 1)[1] if purpose.startswith("pr_review.") else purpose
    system = next((m["content"] for m in messages if m.get("role") == "system"), "")
    task = next((m["content"] for m in reversed(messages) if m.get("role") == "user"), "")
    log = getattr(client, "log", None) or (lambda _msg: None)
    room = getattr(client, "room", None)
    paths, store = diff_paths(task), Store(state_dir or STATE, scope, lens, task)
    prior = store.prior()
    names = [short(m) for m in models]
    items, fails, struck_seen, turns = [], [], set(), []
    took, ok_last, misses, active = set(), {}, {}, list(names)
    started, cycles, consensus, stop = clock(), 0, False, ""
    for cycle in range(1, MAX_CYCLES + 1):
        cycles = cycle
        for model, me in zip(models, names):
            if me not in active:
                continue
            if clock() - started > CYCLE_DEADLINE_S:
                stop = f"потолок {CYCLE_DEADLINE_S // 60} мин на часть"
                break
            base = len(system) + len(CYCLE_NOTE) + len(task) + len(PROTOCOL)
            limit = (room(model, TURN_TOKENS) * CHARS_PER_TOKEN * 0.95) if room else float("inf")
            cut, ledger = 0, render(items, fails, prior)
            while base + len(ledger) > limit and cut < 3:
                cut += 1
                ledger = render(items, fails, prior, cut)
            msgs = [{"role": "system", "content": system + CYCLE_NOTE}, {"role": "user", "content": task},
                    {"role": "user", "content": PROTOCOL.format(me=me, names=", ".join(names), cycle=cycle,
                                                                max_cycles=MAX_CYCLES, ledger=ledger,
                                                                max_new=MAX_NEW)}]
            t0 = clock()
            res = client.chat(scope, f"{purpose}.цикл", model, msgs, temperature=temperature, max_tokens=TURN_TOKENS)
            took.add(me)
            parsed = _parse(res.text) if res.ok else None
            if parsed is None:
                why = res.error if not res.ok else "ответ не по протоколу (нужен JSON с votes и new)"
                ok_last[me], misses[me] = False, misses.get(me, 0) + 1
                fails.append(f"ход {me} сорван: {str(why)[:160]} — отвечайте коротко и строго JSON")
                if misses[me] >= 2:
                    active.remove(me)
                    fails.append(f"{me} выбыл: два сорванных хода подряд")
                turns.append({"model": me, "ok": False, "seconds": round(clock() - t0)})
                log(f"  цикл «{lens}» круг {cycle}: {me} — сорван ({str(why)[:100]})")
                continue
            ok_last[me], misses[me] = True, 0
            added = apply(items, me, parsed, task, paths, fails)
            for it in items:
                if state(it) == "struck" and it["id"] not in struck_seen:
                    struck_seen.add(it["id"])
                    who = next((m for m, v in it["votes"].items() if v["vote"] == "veto" and v["evidence"]), "?")
                    fails.append(f"{it['id']} ({it['where']}: {it['scenario'][:100]}) снята {who}: "
                                 f"«{it['votes'][who]['reason'][:140]}»")
            turns.append({"model": me, "ok": True, "added": added, "seconds": round(clock() - t0)})
            log(f"  цикл «{lens}» круг {cycle}: {me} — новых {added}, в журнале {len(items)} ({turns[-1]['seconds']} с)")
            if settled(items, took, active, ok_last, added):
                consensus = True
                break
        if consensus or stop or len(active) < 2:  # один участник не договаривается
            break
    if not any(t["ok"] for t in turns):
        return Result(False, error="цикл: ни один ход не удался — " + "; ".join(fails[-3:])[:300])
    live = [it for it in items if state(it) != "struck"]
    struck = [f for f in fails if " снята " in f]
    store.save(struck, [f for f in fails if f.startswith("ход ")])
    counts = {s: sum(state(it) == s for it in items) for s in STATE_RU}
    summary = (f"цикл {'+'.join(names)}: кругов {cycles}, ходов {sum(t['ok'] for t in turns)}/{len(turns)}, "
               f"{'согласие' if consensus and not counts['disputed'] else 'без согласия' + (f' ({stop})' if stop else '')}; "
               + ", ".join(f"{STATE_RU[s]} {n}" for s, n in counts.items()))
    log(f"  {summary}")
    return Result(True, text=json.dumps({
        "verdict": "fail" if any(it["severity"] in SEVERE for it in live) else "accept",
        "findings": [{"severity": it["severity"], "where": it["where"], "scenario": it["scenario"], "fix": it["fix"],
                      "state": STATE_RU[state(it)], "by": it["by"],
                      "votes": {m: v["vote"] for m, v in it["votes"].items()}} for it in live],
        "checked": [summary] + struck[:3]}, ensure_ascii=False))


def _parse(text: str):
    """JSON хода: целиком, внутри ```json или между первой { и последней }. strict=False — переводы строк внутри
    строк (частая ошибка моделей). Без импорта cloud: его сбой на импорте ронял бы всё ревью."""
    text = text or ""
    fenced = re.search(r"```(?:json)?\s*(.+?)```", text, re.S)
    for cand in (text, fenced.group(1) if fenced else "", text[text.find("{"):text.rfind("}") + 1]):
        try:
            parsed = json.loads(cand, strict=False)
        except ValueError:
            continue
        if isinstance(parsed, dict) and {"votes", "new"} & set(parsed):
            return parsed
    return None
