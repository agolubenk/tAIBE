#!/usr/bin/env python3
"""Install or update the tool «Песочница» (sandbox_tool.py) on ai.hrhrm-v2.com through the Open WebUI API (OPS-108).

    python3 -I infra/sandbox-pool/deploy.py                        # create or update tool `taibe_sandbox`
    python3 -I infra/sandbox-pool/deploy.py --attach taibe-code,taibe-deep   # and add it to these model presets
    python3 -I infra/sandbox-pool/deploy.py --dry-run [--attach …]  # print the plan, change nothing

The tool is readable by every user of the service (grant user:* read): a model preset with the tool works for each user,
and each user still gets an own container. deploy.py refuses while self-registered accounts get a role other than
`pending` (an admin approves each new user). The admin key comes from Keychain through infra/local-leaves/owui.py.
"""
import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "local-leaves"))
import owui  # noqa: E402

TOOL_ID = "taibe_sandbox"
PUBLIC_READ = [{"principal_type": "user", "principal_id": "*", "permission": "read"}]


def tool_form(content: str) -> dict:
    return {"id": TOOL_ID, "name": "Песочница", "content": content,
            "meta": {"description": "Python на сервере: свой контейнер у каждого пользователя, без сети (OPS-108)"},
            "access_grants": PUBLIC_READ}


def signup_is_closed() -> str:
    """The tool is readable by every user. A self-registered account must not get it without an admin: signup off, or
    new accounts start as `pending`. Returns "" if safe, else the reason."""
    cfg = owui._ok("GET", "/api/v1/auths/admin/config", None, 30)
    if cfg.get("ENABLE_SIGNUP") and cfg.get("DEFAULT_USER_ROLE") != "pending":
        return f"signup is open and new accounts get role {cfg.get('DEFAULT_USER_ROLE')!r}: set it to pending first"
    return ""


def install_tool(content: str, dry: bool) -> str:
    code, _ = owui.request("GET", f"/api/v1/tools/id/{TOOL_ID}", None, 30)
    path = f"/api/v1/tools/id/{TOOL_ID}/update" if code == 200 else "/api/v1/tools/create"
    if dry:
        return f"would POST {path}"
    owui._ok("POST", path, tool_form(content), 60)
    return f"POST {path}: ok"


def attach(model_id: str, dry: bool) -> str:
    model = owui._ok("GET", f"/api/v1/models/model?id={model_id}", None, 30)
    meta = dict(model.get("meta") or {})
    ids = list(meta.get("toolIds") or [])
    if TOOL_ID in ids:
        return f"{model_id}: already has {TOOL_ID}"
    if dry:
        return f"{model_id}: would add {TOOL_ID} to {ids}"
    meta["toolIds"] = ids + [TOOL_ID]
    form = {k: model[k] for k in ("id", "base_model_id", "name", "params", "is_active", "access_grants") if k in model}
    form["meta"] = meta
    owui._ok("POST", "/api/v1/models/model/update", form, 30)
    return f"{model_id}: toolIds {meta['toolIds']}"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Install the sandbox tool on ai.hrhrm-v2.com (OPS-108)")
    ap.add_argument("--attach", default="", help="comma list of model preset ids")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    with open(os.path.join(HERE, "sandbox_tool.py"), encoding="utf-8") as fh:
        content = fh.read()
    reason = signup_is_closed()
    if reason:
        print(f"refused: {reason}", file=sys.stderr)
        return 2
    print(install_tool(content, a.dry_run))
    for model_id in filter(None, (m.strip() for m in a.attach.split(","))):
        print(attach(model_id, a.dry_run))
    return 0


if __name__ == "__main__":
    sys.exit(main())
