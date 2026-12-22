"""The council on the models of ai.hrhrm-v2.com: an OllamaClient that talks to the Ollama proxy of the service.

Owner 02.12: the council works through our models; every process calls the models one at a time with the previous
one unloaded, and a chat of the site has priority. `ollama.build()` returns this client when `[models] ollama_url`
starts with https://. Chat calls go through `infra/local-leaves/owui.serial_call` (curl with the Keychain key, the
shared slot of the Mac, wait for an idle service, preemption by chats, keep_alive 0). Streaming avoids the 100 s
limit of Cloudflare. Embeddings stay on the Ollama of this Mac (`[models] embed_url`): the index of the council is
built with qwen3-embedding, which the service does not have, and an embedding model on the service would push the
chat model out of its memory.
"""
import json
import sys
import time
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "local-leaves"))
from ollama import OllamaClient  # noqa: E402
import owui  # noqa: E402

# models of the service without reasoning: any "think" value is HTTP 400 there
NO_THINK = ("devstral:24b", "glm4:latest")


@dataclass
class RemoteOllamaClient(OllamaClient):
    embed_url: str = "http://127.0.0.1:11434"

    def _post(self, path: str, body: dict, timeout: int | None = None) -> tuple[dict | None, str]:
        wait = int(timeout or self.request_timeout)
        if path == "/api/embed":
            local = OllamaClient(base_url=self.embed_url, request_timeout=wait, memory_guard=False)
            return local._post(path, body, timeout)
        if path == "/api/generate" and body.get("keep_alive") == 0:
            owui.unload(body["model"])
            return {"done": True}, ""
        if path != "/api/chat":
            code, data = owui.request("POST", "/ollama" + path, body, timeout=min(wait, 90))
            return (data, "") if code == 200 and isinstance(data, dict) else (None, f"HTTP {code}: {str(data)[:300]}")
        options = dict(body.get("options") or {})
        think = body.get("think")
        if body["model"] in NO_THINK:
            think = None
        extra = {"format": body["format"]} if body.get("format") is not None else None
        try:
            res = owui.serial_call(body["model"], body["messages"], options, wait, think=think, extra=extra,
                                   log=lambda m: print(m, file=sys.stderr, flush=True))
        except owui.Busy as e:
            return None, f"ai.hrhrm-v2.com занят: {e}"
        except owui.ServiceError as e:
            return None, f"сеть/сервис: {e}"
        if res["error"]:
            return None, f"{body['model']}: {res['error']}"
        msg = {"role": "assistant", "content": res["content"]}
        if res["thinking"]:
            msg["thinking"] = res["thinking"]
        return {"model": body["model"], "message": msg, "done": True, **(res["stats"] or {})}, ""

    def alive(self) -> bool:
        try:
            return owui.request("GET", "/ollama/api/version", timeout=10)[0] == 200
        except owui.ServiceError:
            return False

    def installed_models(self) -> list[str]:
        """Models of the service plus the embedding models of this Mac (embed_url serves the embed role)."""
        try:
            code, data = owui.request("GET", "/ollama/api/tags", timeout=20)
        except owui.ServiceError:
            code, data = 0, None
        names = [m["name"] for m in (data or {}).get("models", [])] if code == 200 and isinstance(data, dict) else []
        local = OllamaClient(base_url=self.embed_url, memory_guard=False).installed_models()
        return names + [n for n in local if "embed" in n and n not in names]

    def loaded_models(self) -> list[dict]:
        try:
            return [{"name": n} for n in owui.loaded()]
        except owui.ServiceError:
            return []

    def memory_check(self, model: str) -> tuple[bool, str]:
        return True, ""                     # the memory of this Mac says nothing about the service


def build(base: OllamaClient, embed_url: str) -> RemoteOllamaClient:
    """The remote client with the settings of `base` (built from config by ollama.build)."""
    fields = {k: getattr(base, k) for k in ("base_url", "request_timeout", "keep_alive_active", "store", "holder",
                                             "large", "num_ctx", "large_threshold_gb")}
    return RemoteOllamaClient(**fields, memory_guard=False, embed_url=embed_url)


def ping() -> dict:
    """One short call per model of the council roles is too costly; this only checks the key and the list."""
    t0 = time.time()
    return {"alive": RemoteOllamaClient(base_url=owui.BASE + "/ollama").alive(), "s": round(time.time() - t0, 1),
            "loaded": owui.loaded()}


if __name__ == "__main__":
    print(json.dumps(ping(), ensure_ascii=False))
