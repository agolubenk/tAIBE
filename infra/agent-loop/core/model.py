"""Модель для круга: шлюз llm-gateway (OpenAI-совместимый) или локальная Ollama."""
import json
import os
import subprocess
import threading
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))

DEFAULT_MODEL = os.environ.get("AGENT_LOOP_MODEL", "ollama:claude-mem-qwythos9b:latest")
GW_URL = os.environ.get("AGENT_LOOP_GW_URL", "http://127.0.0.1:8789/v1/chat/completions")
OLLAMA_URL = os.environ.get("AGENT_LOOP_OLLAMA_URL", "http://127.0.0.1:11434/api/chat")


def _main_repo():
    try:
        out = subprocess.run(
            ["git", "rev-parse", "--git-common-dir"],
            cwd=REPO, capture_output=True, text=True, timeout=5,
        )
        if out.returncode != 0:
            return None
        common = out.stdout.strip()
        if not os.path.isabs(common):
            common = os.path.join(REPO, common)
        return os.path.dirname(os.path.abspath(common))
    except (OSError, subprocess.SubprocessError):
        return None


def gateway_token():
    candidates = [os.environ.get("AGENT_LOOP_GW_TOKEN_FILE")]
    candidates.append(os.path.join(REPO, "infra/llm-gateway/.state/token"))
    main = _main_repo()
    if main and main != REPO:
        candidates.append(os.path.join(main, "infra/llm-gateway/.state/token"))
    for path in candidates:
        if path and os.path.isfile(path):
            with open(path, encoding="utf-8") as f:
                token = f.read().strip()
            if token:
                return token
    return None


def _post(url, payload, headers, timeout):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:400]
        raise RuntimeError(f"модель ответила {e.code}: {body}") from None
    except urllib.error.URLError as e:
        raise RuntimeError(f"модель недоступна: {e.reason}") from None


def call_model(messages, model=None, timeout=120):
    """Жёсткий предел на ответ: висящий сокет не должен держать цикл вечно."""
    result = {}

    def work():
        try:
            result["text"] = _call(messages, model, timeout)
        except Exception as e:  # noqa: BLE001 — ошибка уходит в поток-хозяин
            result["err"] = e

    t = threading.Thread(target=work, daemon=True)
    t.start()
    t.join(timeout)
    if t.is_alive():
        raise RuntimeError(f"модель не ответила за {timeout} с")
    if "err" in result:
        raise result["err"]
    return result["text"]


def _call(messages, model=None, timeout=120):
    model = model or DEFAULT_MODEL
    if model.startswith("ollama:"):
        out = _post(
            OLLAMA_URL,
            {"model": model.split(":", 1)[1], "messages": messages, "stream": False},
            {"Content-Type": "application/json"},
            timeout,
        )
        return (out.get("message") or {}).get("content", "").strip()
    token = gateway_token()
    if not token:
        raise RuntimeError("нет токена шлюза: задай AGENT_LOOP_GW_TOKEN_FILE или подними llm-gateway")
    out = _post(
        GW_URL,
        {"model": model, "messages": messages, "temperature": 0.4, "stream": False},
        {"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        timeout,
    )
    choices = out.get("choices") or []
    if not choices:
        raise RuntimeError(f"пустой ответ модели: {str(out)[:200]}")
    return (choices[0].get("message") or {}).get("content", "").strip()
