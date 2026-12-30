# -*- coding: utf-8 -*-
"""IDEA-7: бесплатные провайдеры для несекретного текста (OpenAI-совместимый chat/completions).

Ключи — только в окружении/Keychain (не в репозитории): <ID>_API_KEY или своё имя из KEY_ENV.
Переопределения модели и адреса: <ID>_MODEL, <ID>_BASE_URL. Ключа нет — провайдер не участвует.
"""
import json
import os
import subprocess
import time
import urllib.error
import urllib.request

# Порядок — приоритет при переборе: сначала быстрые для триажа и классификации.
PROVIDERS = (
    {"id": "groq", "key": "GROQ_API_KEY", "url": "https://api.groq.com/openai/v1",
     "model": "llama-3.3-70b-versatile"},
    {"id": "cerebras", "key": "CEREBRAS_API_KEY", "url": "https://api.cerebras.ai/v1",
     "model": "llama-3.3-70b"},
    {"id": "google", "key": "GOOGLE_AI_STUDIO_API_KEY",
     "url": "https://generativelanguage.googleapis.com/v1beta/openai", "model": "gemini-2.5-flash"},
    {"id": "mistral", "key": "MISTRAL_API_KEY", "url": "https://api.mistral.ai/v1",
     "model": "mistral-small-latest"},
    {"id": "github", "key": "GITHUB_MODELS_TOKEN", "url": "https://models.github.ai/inference",
     "model": "openai/gpt-4o-mini"},
    {"id": "cloudflare", "key": "CLOUDFLARE_WORKERS_AI_TOKEN",
     "url": "https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1",
     "model": "@cf/meta/llama-3.1-8b-instruct"},
    {"id": "nvidia", "key": "NVIDIA_NIM_API_KEY", "url": "https://integrate.api.nvidia.com/v1",
     "model": "meta/llama-3.1-70b-instruct"},
    {"id": "sambanova", "key": "SAMBANOVA_API_KEY", "url": "https://api.sambanova.ai/v1",
     "model": "Meta-Llama-3.1-70B-Instruct"},
    {"id": "huggingface", "key": "HF_TOKEN", "url": "https://router.huggingface.co/v1",
     "model": "meta-llama/Llama-3.1-8B-Instruct"},
)


def _read_env_file(path):
    out = {}
    try:
        with open(path, encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                out[k.strip().removeprefix("export ").strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out


REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


def main_repo(path=REPO):
    """Main checkout (where `.git` lives) — from a worktree the shared .env lives there."""
    try:
        common = subprocess.run(
            ["git", "-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"],
            capture_output=True, text=True, timeout=5,
        ).stdout.strip()
        if common:
            return os.path.dirname(common)
    except (OSError, subprocess.SubprocessError):
        pass
    return path


def configured(env=None):
    """Провайдеры с ключом в окружении: [{id, key, url, model}] в порядке приоритета."""
    if env is None:
        shared = os.path.join(main_repo(), "infra", "llm-gateway", ".env")
        env = {**_read_env_file(shared), **os.environ}
    out = []
    for spec in PROVIDERS:
        key = (env.get(spec["key"]) or "").strip()
        if not key:
            continue
        prefix = spec["id"].upper()
        url = (env.get(prefix + "_BASE_URL") or spec["url"]).rstrip("/")
        if "{" in url:
            try:
                url = url.format(**env)
            except (KeyError, IndexError):
                continue
        out.append({
            "id": spec["id"],
            "key": key,
            "url": url,
            "model": (env.get(prefix + "_MODEL") or spec["model"]).strip(),
        })
    return out


def call(provider, messages, timeout):
    """Один запрос к провайдеру: (текст ответа, модель, секунд)."""
    data = json.dumps({
        "model": provider["model"],
        "messages": messages,
        "temperature": 0.1,
        "stream": False,
    }).encode()
    req = urllib.request.Request(
        provider["url"] + "/chat/completions",
        data=data,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {provider['key']}"},
    )
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            out = json.load(r)
    except urllib.error.HTTPError as e:
        status, body = e.code, e.read().decode('utf-8', 'replace')[:200]
        e.close()  # HTTPError wraps a temp file: an unclosed error object leaks it
        raise RuntimeError(f"{provider['id']} {status}: {body}") from None
    if out.get("error"):
        raise RuntimeError(f"{provider['id']}: {str(out['error'])[:200]}")
    msg = (out.get("choices") or [{}])[0].get("message") or {}
    return msg.get("content") or "", out.get("model", provider["model"]), time.time() - t0
