"""Inkling-2-Mini через LM Studio — ещё один участник каждого цикла ревью (владелец 16.12, включается после
сброса недели GLM: `review_chain.sh` зовёт его сам с 18.12 21:00 МСК, `REVIEW_INKLING=0` — без него). Канон — `.claude/memory/chunks/process/adversarial-review.md`.

LM Studio (`~/.lmstudio`, сервер `127.0.0.1:1234`, OpenAI-совместимый API) грузит модель по запросу (JIT) и выгружает
сама через `ttl` секунд простоя. Модель тяжёлая: Q4_K_M 16,3 ГБ + mmproj 0,6 ГБ на Mac 24 ГБ — перед вызовом проверяется
доступная память (`ollama.memory_snapshot`); не хватает — участник пропускает ход с причиной, а не гонит своп.
Вызов — под машинным замком локального инференса (`ollama.local_inference_slot`): с Ollama Mac одновременно не идёт.

Интерфейс — как у `owui_client.OwuiClient`: `chat(scope, purpose, model, messages, temperature, max_tokens) -> Result`.
"""
import contextlib
import json
import os
import time
import urllib.error
import urllib.request

from opencode_client import Result

URL = os.environ.get("LMSTUDIO_URL", "http://127.0.0.1:1234").rstrip("/")
MODEL = os.environ.get("INKLING_MODEL", "inkling-2-mini")  # id из `lms ls`
NEED_GB = float(os.environ.get("INKLING_NEED_GB", "18"))  # 16,9 ГБ файлов + KV-кэш и рабочая память
TTL = 120  # с простоя — LM Studio выгружает модель сама
ATTEMPT_TIMEOUT = 900
THINK_END = "</think>"


def memory_ok(snapshot=None) -> tuple:
    """(можно ли грузить, причина). Не macOS или замер не удался — можно (guard не мешает, как в ollama.py)."""
    if snapshot is None:
        import ollama
        snapshot = ollama.memory_snapshot()
    if not snapshot:
        return True, ""
    avail = float(snapshot.get("avail_gb") or 0)
    if avail < NEED_GB:
        return False, f"мало памяти для Inkling: доступно {avail} ГБ, нужно {NEED_GB:g} ГБ"
    return True, ""


class LmStudioClient:
    def __init__(self, timeout: int = ATTEMPT_TIMEOUT, log=None, post=None, snapshot=None):
        self.timeout, self.log = timeout, log
        self._post = post or self._http_post
        self._snapshot = snapshot
        self._warm_until = 0.0  # модель уже загружена этим клиентом: память не проверять (линза 16.12)

    def _http_post(self, body: dict) -> dict:
        req = urllib.request.Request(f"{URL}/v1/chat/completions", data=json.dumps(body).encode("utf-8"),
                                     headers={"content-type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            return json.loads(r.read().decode("utf-8"))

    def chat(self, scope: str, purpose: str, model: str, messages: list, temperature: float = 0.2,
             max_tokens: int = 4000) -> Result:
        name = model if model and model != "lensmap" else MODEL
        body = {"model": name, "messages": messages, "temperature": temperature,
                "max_tokens": max(int(max_tokens or 4000), 2000), "ttl": TTL, "stream": False}
        lock = contextlib.nullcontext()
        if self._post == self._http_post:  # тест подменяет HTTP — без машинного замка
            import ollama
            lock = ollama.local_inference_slot(600, f"review inkling {purpose}")  # ждать замок до 10 мин
        try:
            with lock:
                # Под замком: пока ждали, память могли занять. Загруженная модель (прошлая часть того же ревью, в
                # пределах ttl) сама занимает 17 ГБ — повторная проверка отказала бы ей (линза корректности 16.12).
                if time.time() >= self._warm_until:
                    ok, why = memory_ok(self._snapshot)
                    if not ok:
                        return Result(False, error=why)
                res = self._post(body)
                self._warm_until = time.time() + TTL - 15
        except TimeoutError as e:
            return Result(False, error=f"замок локального инференса занят: {e}")
        except (urllib.error.URLError, OSError, ValueError) as e:
            return Result(False, error=f"LM Studio {URL}: {e}")
        try:
            msg = res["choices"][0]["message"]
            text = msg.get("content") or ""
        except (KeyError, IndexError, TypeError):
            return Result(False, error=f"{name}: ответ без choices: {str(res)[:200]}")
        if THINK_END in text:
            text = text.rsplit(THINK_END, 1)[1].strip()
        if not text.strip():
            why = (res.get("choices") or [{}])[0].get("finish_reason") or "empty"
            return Result(False, error=f"{name}: пустой ответ ({why})")
        return Result(True, text=text, data=None)
