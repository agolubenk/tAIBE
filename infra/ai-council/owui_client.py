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
TIEL = "hf.co/peculiar-ragdoll/Tiel-Coder-35B-A3B-GGUF:UD-IQ3_S"
# model -> (think, extra options). devstral and glm4 have no reasoning (think -> HTTP 400): field not sent.
MODELS = {
    "devstral:24b": (None, {"num_ctx": 16384}),
    "gpt-oss:20b": ("low", {"repeat_penalty": 1.1}),
    "qwen3.5:9b-q4_K_M": (False, {}),
    "glm4:latest": (None, {}),
    TIEL: (False, {}),
}
# default lenses of glm_pr_review.DEFAULT_LENSES -> a different model each; other lenses go round-robin
LENS_MODELS = {
    "корректность и отказы": "devstral:24b",
    "безопасность и контракт": "gpt-oss:20b",
    "ресурсы": "glm4:latest",
    "продукт и простота": "qwen3.5:9b-q4_K_M",
}
ROTATION = ("devstral:24b", "gpt-oss:20b", TIEL, "qwen3.5:9b-q4_K_M", "glm4:latest")


def model_for(purpose: str, model: str) -> str:
    """The service model for a lens. A concrete `model` (not "lensmap") wins."""
    if model and model != "lensmap":
        return model
    lens = purpose.split(".", 1)[1] if purpose.startswith("pr_review.") else purpose
    if lens in LENS_MODELS:
        return LENS_MODELS[lens]
    return ROTATION[sum(map(ord, lens)) % len(ROTATION)]


class OwuiClient:
    def __init__(self, timeout: int = ATTEMPT_TIMEOUT, num_ctx: int = 32768, log=None):
        self.timeout, self.num_ctx, self.log = timeout, num_ctx, log

    def chat(self, scope: str, purpose: str, model: str, messages: list, temperature: float = 0.2,
             max_tokens: int = 4000) -> Result:
        name = model_for(purpose, model)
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
        return Result(True, text=res["content"], data=None)
