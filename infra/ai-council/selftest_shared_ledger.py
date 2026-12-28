#!/usr/bin/env python3
"""AI Council — самопроверка общего журнала `_shared` (Ф1 OPS-23, `ledger.py` + `cloud.py`).

1. Два продукта (два хоста со своими базами) тратят один дневной потолок: расход одного
   упирает потолок другого, отметка квоты видна обоим.
2. Резерв до вызова (BEGIN IMMEDIATE): при остатке на один вызов проходит ровно один,
   второй получает отказ; после ответа строка журнала — факт, а не резерв.
3. Двойная запись: строка расхода/отказа лежит и в общем журнале, и в базе продукта;
   с `AI_COUNCIL_LEDGER=0` бюджет считается по базе продукта, как до Ф1.
4. Путь журнала по умолчанию и отключение env.

    python3 infra/ai-council/selftest_shared_ledger.py
"""
from __future__ import annotations

import copy
import os
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import cloud  # noqa: E402
import ledger  # noqa: E402
from ollama import Completion  # noqa: E402
from store import Store  # noqa: E402

FAILS: list[str] = []


def check(name: str, ok: bool, detail: object = "") -> None:
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + ("" if ok else f"  → {detail}"))
    if not ok:
        FAILS.append(name)


def client(store, led, budget):
    return cloud.CloudClient(
        providers={"zai": {"models": ["glm-5"], "key": "x", "fallback": {}}},
        pricing={}, budget=copy.deepcopy(budget), store=store, ledger=led)


class Cfg:
    def __init__(self, data):
        self.data = data

    def get(self, key, default=None):
        node = self.data
        for part in key.split("."):
            if not isinstance(node, dict) or part not in node:
                return default
            node = node[part]
        return node


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="council-ledger-"))
    led = ledger.SharedLedger(tmp / "ledger.db")
    store_a, store_b = Store(tmp / "a.db"), Store(tmp / "b.db")
    budget = cloud.Budget(enabled=True, window_hours=5, max_calls_per_window=1,
                          max_calls_per_day=100, max_tokens_per_day=100_000,
                          max_usd_per_day=0)
    a, b = client(store_a, led, budget), client(store_b, led, budget)

    # 1. Остаток один: резерв проходит у первого, второй получает отказ.
    rid, why = a._reserve("run-a", "role", "glm-5", "zai", 100, 50)
    check("резерв: первый вызов получил резерв", rid is not None and why == "", (rid, why))
    rid_b, why_b = b._reserve("run-b", "role", "glm-5", "zai", 100, 50)
    check("резерв: при остатке на один второй продукт получил отказ окна", rid_b is None and "окно" in why_b,
          (rid_b, why_b))

    # 2. Факт: резерв заменён на строку с токенами; счёт окна общий.
    fact = Completion(True, "{}", None, "glm-5", 0, 10, 20, "")
    a._finalize(rid, "run-a", "role", "glm-5", "zai", fact)
    check("резерв: после ответа строка — факт (reserved=0), токены записаны",
          led.q1("SELECT ok, reserved, tokens_in, tokens_out FROM cloud_usage WHERE id = ?", (rid,))
          == {"ok": 1, "reserved": 0, "tokens_in": 10, "tokens_out": 20})
    check("счёт окна общий: расход одного видит второй",
          b.spent_in_window()["calls"] == 1 and b._used_since(0)["tokens"] == 30, b.spent_in_window())
    check("потолок окна общий: второй продукт теперь не проходит",
          b.check_budget("run-b", "glm-5")[0] is False and "окно" in b.check_budget("run-b", "glm-5")[1])

    # 3. Отметка квоты в журнале видна обоим хостам.
    until = a._mark_quota("zai", "HTTP 429: quota exceeded")
    check("квота: отметка видна другому продукту", until > 0 and abs(b.quota_until("zai") - until) < 2, until)

    # 4. Двойная запись: отказ и расход лежат в базе продукта и в журнале.
    b.record("run-b", "role", "glm-5", "zai",
             Completion(False, "", None, "glm-5", 0, 0, 0, "HTTP 429: quota"), refused="окно")
    host_rows = store_b.q("SELECT COUNT(*) n FROM cloud_usage WHERE refused = 'окно'")[0]["n"]
    led_rows = led.q1("SELECT COUNT(*) n FROM cloud_usage WHERE refused = 'окно'")["n"]
    check("двойная запись: отказанная строка в базе продукта и в журнале", host_rows == 1 and led_rows == 1,
          (host_rows, led_rows))
    check("двойная запись: факт записан в базу продукта",
          store_a.q1("SELECT COUNT(*) n FROM cloud_usage WHERE ok = 1")["n"] == 1)

    # 5. С `AI_COUNCIL_LEDGER=0` бюджет снова считает база продукта (откат).
    off = client(store_b, None, budget)
    check("откат: без журнала счёт идёт по базе продукта", off.spent_in_window()["calls"] == 0)
    b2 = client(store_a, None, budget)
    check("откат: в базе продукта факт Ф1 на месте", b2.spent_in_window()["calls"] == 1)

    # 6. Длинный промпт: резерв оценивает вход по длине и не пропускает лишний вызов при токен-лимите.
    led2 = ledger.SharedLedger(tmp / "ledger2.db")
    tight = cloud.Budget(enabled=True, window_hours=5, max_calls_per_window=10,
                         max_calls_per_day=100, max_tokens_per_day=3100, max_usd_per_day=0)
    c = client(Store(tmp / "c.db"), led2, tight)
    long_tokens = c._estimate_tokens([{"role": "user", "content": "x" * 8000}])
    id1, why1 = c._reserve("r1", "role", "glm-5", "zai", long_tokens, 100)
    id2, why2 = c._reserve("r2", "role", "glm-5", "zai", long_tokens, 100)
    check("длинный промпт: оценка входа по длине", long_tokens > 2600, long_tokens)
    check("длинный промпт: при остатке на один проходит ровно один",
          id1 is not None and id2 is None and bool(why2), (id1, id2, why2))
    if id1 is not None:
        c._finalize(id1, "r1", "role", "glm-5", "zai",
                    Completion(True, "{}", None, "glm-5", 0, 10, 10, ""))

    # 6b. Перенос текущего окна из базы продукта по маркеру (один раз, без дублей).
    led4 = ledger.SharedLedger(tmp / "ledger4.db")
    store4 = Store(tmp / "d.db")
    now_ts = int(time.time())
    store4.x("INSERT INTO cloud_usage (run_id, role, provider, model, tokens_in, tokens_out, usd, ms, ok, "
             "refused, error, created_at) VALUES ('old','r','zai','glm-5',100,50,0.0,10,1,'','',?)", (now_ts,))
    c4 = client(store4, led4, cloud.Budget(enabled=True, window_hours=5, max_calls_per_window=10,
                                           max_calls_per_day=100, max_tokens_per_day=100_000,
                                           max_usd_per_day=0))
    imported = c4.ensure_import()
    again = c4.ensure_import()
    check("перенос окна: строка базы продукта перенесена с меткой продукта",
          imported == 1 and led4.q1("SELECT COUNT(*) n FROM cloud_usage WHERE run_id = 'old'")["n"] == 1
          and led4.q1("SELECT product FROM cloud_usage WHERE run_id = 'old'")["product"] != "",
          imported)
    check("перенос окна: маркер не даёт импортировать второй раз", again == 0)
    led4.close()
    store4.close()

    # 7. Полный путь chat → резерв → факт → двойная запись.
    led3 = ledger.SharedLedger(tmp / "ledger3.db")
    store3 = Store(tmp / "c3.db")
    c3 = client(store3, led3, cloud.Budget(enabled=True, window_hours=5, max_calls_per_window=10,
                                           max_calls_per_day=100, max_tokens_per_day=100_000,
                                           max_usd_per_day=0))
    c3._openai_compatible = lambda *a, **k: Completion(True, "{}", None, "glm-5", 0, 5, 5, "")
    res = c3.chat("run-3", "role", "glm-5", [{"role": "user", "content": "привет"}])
    check("chat: вызов прошёл и факт лёг в общий журнал без резерва",
          res.ok and led3.q1("SELECT COUNT(*) n FROM cloud_usage WHERE reserved = 0 AND ok = 1")["n"] == 1)
    check("chat: двойная запись — строка есть и в базе продукта",
          store3.q1("SELECT COUNT(*) n FROM cloud_usage WHERE ok = 1")["n"] == 1)
    check("chat: резерва после ответа не осталось",
          led3.q1("SELECT COUNT(*) n FROM cloud_usage WHERE reserved = 1")["n"] == 0)
    led3.close()
    store3.close()

    # 7b. TTL резерва упавшего процесса и факт без строки резерва.
    led5 = ledger.SharedLedger(tmp / "ledger5.db")
    store5 = Store(tmp / "e.db")
    c5 = client(store5, led5, cloud.Budget(enabled=True, window_hours=5, max_calls_per_window=10,
                                           max_calls_per_day=100, max_tokens_per_day=100_000,
                                           max_usd_per_day=0))
    led5.x("INSERT INTO cloud_usage (run_id, product, role, provider, model, tokens_in, tokens_out, usd, "
           "ms, ok, refused, error, created_at, reserved) VALUES ('stuck','unknown','r','zai','glm-5',"
           "10,10,0.0,0,0,'','',?,1)", (int(time.time()) - 7200,))
    check("TTL резерва: просроченный резерв не держит окно и не запирает эскалацию",
          c5.spent_in_window()["calls"] == 0)
    led5.x("INSERT INTO cloud_usage (run_id, product, role, provider, model, tokens_in, tokens_out, usd, "
           "ms, ok, refused, error, created_at, reserved) VALUES ('live','unknown','r','zai','glm-5',"
           "10,10,0.0,0,0,'','',?,1)", (int(time.time()),))
    check("TTL резерва: живой резерв по-прежнему считается",
          c5.spent_in_window()["calls"] == 1)
    purged = c5._purge_stale_reservations()
    check("TTL резерва: упавший процесс не держит окно дольше часа",
          purged == 1 and led5.q1("SELECT reserved FROM cloud_usage WHERE run_id = 'stuck'")["reserved"] == 0)
    c5._finalize(999999, "run-5", "role", "glm-5", "zai", Completion(True, "{}", None, "glm-5", 0, 1, 1, ""))
    check("факт без строки резерва не теряется",
          led5.q1("SELECT COUNT(*) n FROM cloud_usage WHERE run_id = 'run-5' AND ok = 1")["n"] == 1)
    led5.close()
    store5.close()

    # 8. Путь по env: отключение и свой файл.
    check("env: AI_COUNCIL_LEDGER=0 выключает журнал", ledger.path_from_env({"AI_COUNCIL_LEDGER": "0"}) is None)
    check("env: свой путь журнала", str(ledger.path_from_env({"AI_COUNCIL_SHARED_LEDGER": str(tmp / "x.db")}))
          == str(tmp / "x.db"))
    check("env: по умолчанию путь вне продуктов",
          str(ledger.path_from_env({})).endswith(os.path.join(".local", "state", "taibe", "council", "ledger.db")))

    # 8. build() открывает журнал по env и не роняет клиент, если файл недоступен.
    cfg = Cfg({"models": {"cloud": {"enabled": True, "providers": {},
                                     "pricing": {}, "budget": {}}}})
    saved = os.environ.get("AI_COUNCIL_SHARED_LEDGER")
    os.environ["AI_COUNCIL_SHARED_LEDGER"] = str(tmp / "auto.db")
    try:
        built = cloud.build(cfg, store_a)
        check("build: журнал открыт по env", built.ledger is not None and Path(built.ledger.path).name == "auto.db")
        built.ledger.close()
    finally:
        if saved is None:
            os.environ.pop("AI_COUNCIL_SHARED_LEDGER", None)
        else:
            os.environ["AI_COUNCIL_SHARED_LEDGER"] = saved

    led.close()
    led2.close()
    for s in (store_a, store_b):
        s.close()
    print(f"\n{'FAIL: ' + str(len(FAILS)) if FAILS else 'OK'}: {len(FAILS)} ошибок")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
