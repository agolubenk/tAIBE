"""Повтор chat со схемой: корректирующая инструкция без эха прошлого ответа.

Прошлый ответ (до 2КБ) в истории заставлял Ollama пересчитывать растущий контекст на каждой
попытке. Проверяем, что повтор несёт только инструкцию и что результат всё равно доходит.

Запуск — из `selftest.py`.
"""
from __future__ import annotations

from pathlib import Path


def run(tmp: Path, check) -> None:
    import ollama

    bad = "not json " + "x" * 200
    seen: list[list[dict]] = []

    def fake_post(path, body, timeout=None):
        seen.append(list(body["messages"]))
        if len(seen) == 1:
            return {"message": {"content": bad}}, ""
        return {"message": {"content": '{"ok": true}'}}, ""

    client = ollama.OllamaClient(store=None, memory_guard=False)
    client._post = fake_post
    result = client.chat("m", [{"role": "user", "content": "верни JSON"}],
                         schema={"type": "object"}, retries=1)
    check("chat со схемой: повтор не эхоит прошлый ответ в историю",
          result.ok and len(seen) == 2
          and all(m["content"] != bad for m in seen[1])
          and any("невалиден как JSON" in m["content"] for m in seen[1])
          and len(seen[1]) == len(seen[0]) + 1,
          str([len(m["content"]) for m in seen[1]]))

    seen.clear()

    def non_object(path, body, timeout=None):
        seen.append(list(body["messages"]))
        if len(seen) == 1:
            return {"message": {"content": '["a", "b"]'}}, ""
        return {"message": {"content": '{"ok": true}'}}, ""

    client._post = non_object
    result = client.chat("m", [{"role": "user", "content": "верни JSON-объект"}],
                         schema={"type": "object"}, retries=1)
    check("chat со схемой: не-объект — повтор без эха массива",
          result.ok and len(seen) == 2 and all('["a", "b"]' not in m["content"] for m in seen[1]),
          str(seen[1]))
