"""PR review lenses on the local models of ai.hrhrm-v2.com (`glm_pr_review.py --backend owui`).

Owner 02.12: our processes run on our models first; every lens is a different model (adversarial), the models run one
at a time with the previous one unloaded, and a chat of the site has priority over our calls. The transport, the
shared slot and the chat priority are `infra/local-leaves/owui.serial_call` (curl: Python of this Mac has no CA store
for the service; the key is read from Keychain once per process, never in argv or logs).

Live review of PR #573 (02.12): devstral at num_ctx 32768 took 751 s per lens, mostly on CPU (GPU ~14 GB < weights);
Tiel-Coder on the resources lens accepted 10 of 10 parts with 0 findings. So devstral runs at num_ctx 16384 and the
resources lens is glm4. An input that fills the window (prompt_eval_count >= num_ctx - num_predict) is a failed
result: the chain sends the part to the next link instead of trusting a verdict on a cut input.

Interface as `opencode_client.OpencodeClient.chat`: `chat(scope, purpose, model, messages, temperature, max_tokens)
-> Result`. `model` "lensmap" picks the model by the lens in `purpose` ("pr_review.<lens>").
"""
import sys
from pathlib import Path

from opencode_client import Result

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "local-leaves"))
import owui  # noqa: E402

ATTEMPT_TIMEOUT = 600
THINK_START, THINK_END = "◁think▷", "◁/think▷"
TIEL = "hf.co/peculiar-ragdoll/Tiel-Coder-35B-A3B-GGUF:UD-IQ3_S"
HUIHUI = "hf.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:UD-IQ3_S"  # qwen35 27B, на сервисе с 12.12
KIMI = "hf.co/mradermacher/Kimi-VL-A3B-Thinking-2506-GGUF:Q4_K_M"  # deepseek2 16B MoE
# model -> (think, extra options). devstral and glm4 have no reasoning (think -> HTTP 400): field not sent.
MODELS = {
    "devstral:24b": (None, {"num_ctx": 16384}),
    "gpt-oss:20b": ("low", {"repeat_penalty": 1.1}),
    "qwen3.5:9b-q4_K_M": (False, {}),
    "glm4:latest": (None, {}),
    TIEL: (False, {}),
    HUIHUI: (False, {}),
    KIMI: (None, {"num_predict": 12000}),  # 16.12: при 6000 рассуждение не дошло до ответа
}
# default lenses of glm_pr_review.DEFAULT_LENSES -> a different model each; other lenses go round-robin
# Решение владельца 16.12 (docs/ai/LOCAL_OLLAMA_MODELS.md): четыре семейства — gpt-oss, qwen35, mistral, deepseek2.
# Корректность — gpt-oss: замер 03.12 нашёл 5 из 6 ошибок против 0 из 6 у devstral (local-leaves-eval-2026-12-03.md).
LENS_MODELS = {
    "корректность и отказы": "gpt-oss:20b",
    "безопасность и контракт": HUIHUI,
    "ресурсы": "devstral:24b",
    # Владелец 16.12: линза продукта — цикл согласования трёх моделей с вето у каждой (lens_cycle.py). Порядок —
    # по замеру 16.12: Huihui дала единственную принятую находку и задаёт журнал, Kimi и devstral проверяют.
    "продукт и простота": (HUIHUI, KIMI, "devstral:24b"),
}
ROTATION = ("devstral:24b", "gpt-oss:20b", TIEL, HUIHUI, KIMI, "qwen3.5:9b-q4_K_M", "glm4:latest")


def model_for(purpose: str, model: str):
    """The service model for a lens, or a tuple of models for a negotiation cycle (lens_cycle.py). A concrete `model`
    (not "lensmap") wins."""
    if model and model != "lensmap":
        return model
    lens = purpose.split(".", 1)[1] if purpose.startswith("pr_review.") else purpose
    if lens in LENS_MODELS:
        return LENS_MODELS[lens]
    return ROTATION[sum(map(ord, lens)) % len(ROTATION)]


class OwuiClient:
    def __init__(self, timeout: int = ATTEMPT_TIMEOUT, num_ctx: int = 32768, log=None):
        self.timeout, self.num_ctx, self.log = timeout, num_ctx, log

    def room(self, model: str, max_tokens: int) -> int:
        """Tokens of input that fit the window of `model` next to its answer (the cut check of chat)."""
        _think, extra = MODELS.get(model, (None, {}))
        return (extra.get("num_ctx") or self.num_ctx) - (extra.get("num_predict") or max(int(max_tokens or 4000), 2000))

    def chat(self, scope: str, purpose: str, model: str, messages: list, temperature: float = 0.2,
             max_tokens: int = 4000) -> Result:
        name = model_for(purpose, model)
        if isinstance(name, tuple):
            import lens_cycle
            return lens_cycle.run(self, scope, purpose, name, messages, temperature)
        think, extra = MODELS.get(name, (None, {}))
        options = {"num_ctx": self.num_ctx, "num_predict": max(int(max_tokens or 4000), 2000),
                   "temperature": temperature, **extra}
        try:
            res = owui.serial_call(name, messages, options, self.timeout, think=think, log=self.log)
        except owui.Busy as e:
            return Result(False, error=f"ai.hrhrm-v2.com занят: {e}")
        except owui.ServiceError as e:
            return Result(False, error=f"ai.hrhrm-v2.com: {e}")
        if res["error"]:
            return Result(False, error=f"{name}: {res['error']}")
        seen = res["stats"].get("prompt_eval_count") or 0
        if seen >= options["num_ctx"] - options["num_predict"]:
            return Result(False, error=f"{name}: вход срезан ({seen} ток. при num_ctx {options['num_ctx']})")
        if not res["content"].strip():
            why = res["stats"].get("done_reason") or "empty"
            return Result(False, error=f"{name}: пустой ответ ({why}, рассуждение {len(res['thinking'])} симв.)")
        text = res["content"]
        if res["stats"].get("done_reason") == "length":  # 16.12: «не JSON» у Huihui — срез или формат? видно сразу
            return Result(False, error=f"{name}: ответ срезан по num_predict {options['num_predict']}")
        if text.lstrip().startswith(THINK_START) and THINK_END not in text:
            return Result(False, error=f"{name}: рассуждение не закончено (num_predict {options['num_predict']})")
        if THINK_END in text:  # Kimi-VL-Thinking пишет рассуждение в ответ: ◁think▷ … ◁/think▷ JSON (замер 16.12)
            text = text.rsplit(THINK_END, 1)[1].strip()
            if not text:  # находка Huihui 16.12: иначе — успех с пустым текстом
                return Result(False, error=f"{name}: после рассуждения ответа нет")
        return Result(True, text=text, data=None)


def find_model(match: str):
    """The Ollama tag of the service for `match`: the tag itself if present, else the first tag that contains it
    (case ignored). Inkling-2-Mini joins each review cycle from 18.12 by the name it gets on the service (owner 16.12:
    the same API as the other models, not the hardware of this Mac). None — no such model."""
    tags = [m.get("name") or m.get("model") for m in owui._ok("GET", "/ollama/api/tags").get("models") or []]
    if match in tags:
        return match
    return next((t for t in tags if t and match.lower() in t.lower()), None)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "find":
        try:
            tag = find_model(sys.argv[2])
        except owui.ServiceError as e:
            print(f"owui_client: ai.hrhrm-v2.com: {e}", file=sys.stderr)
            sys.exit(2)
        if not tag:
            print(f"owui_client: на ai.hrhrm-v2.com нет модели «{sys.argv[2]}»", file=sys.stderr)
            sys.exit(1)
        print(tag)
        sys.exit(0)
    print("usage: owui_client.py find <tag or part of it>", file=sys.stderr)
    sys.exit(2)
