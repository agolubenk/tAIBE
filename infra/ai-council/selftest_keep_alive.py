"""Политика выгрузки модели: пер-хост override и валидация значения (OPS-145).

Запуск — из `selftest.py` (раздел 33).
"""
from __future__ import annotations

import os
from pathlib import Path


def run(tmp: Path, check) -> None:
    import ollama
    print("\n33. политика выгрузки модели: пер-хост override (OPS-145)")
    check("ollama: keep_alive_value принимает 0, -1 и длительности, опечатка — дефолт",
          [ollama.keep_alive_value("0"), ollama.keep_alive_value("-1"), ollama.keep_alive_value("10m"),
           ollama.keep_alive_value("90s"), ollama.keep_alive_value("0min"),
           ollama.keep_alive_value("O"), ollama.keep_alive_value("")] == ["0", "-1", "10m", "90s", "10m", "10m", "10m"],
          str([ollama.keep_alive_value(x) for x in ("0", "-1", "10m", "90s", "0min", "O", "")]))
    class Cfg:
        def get(self, key, default=None):
            return {"models.keep_alive_active": "0", "models.ollama_url": "http://127.0.0.1:11434"}.get(key, default)

        def large_models(self):
            return {}

    cfg = Cfg()
    old = os.environ.pop(ollama.KEEP_ALIVE_HOST_ENV, None)
    try:
        check("ollama: без окружения — значение конфига (ai-server выгружает)",
              ollama.build(cfg).keep_alive_active == "0", ollama.build(cfg).keep_alive_active)
        os.environ[ollama.KEEP_ALIVE_HOST_ENV] = "10m"
        check("ollama: AICOUNCIL_KEEP_ALIVE_ACTIVE переопределяет политику хоста",
              ollama.build(cfg).keep_alive_active == "10m", ollama.build(cfg).keep_alive_active)
        os.environ[ollama.KEEP_ALIVE_HOST_ENV] = "0min"
        check("ollama: опечатка в окружении — дефолт 10m, а не 5m Ollama",
              ollama.build(cfg).keep_alive_active == "10m", ollama.build(cfg).keep_alive_active)
    finally:
        os.environ.pop(ollama.KEEP_ALIVE_HOST_ENV, None)
        if old is not None:
            os.environ[ollama.KEEP_ALIVE_HOST_ENV] = old
