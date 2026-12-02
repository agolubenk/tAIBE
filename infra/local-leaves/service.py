#!/usr/bin/env python3
"""Apply the desired state of ai.hrhrm-v2.com (service.json): presets (agents), the router «Авто», skills, subagents.

    python3 -I infra/local-leaves/service.py plan              # what would change, no writes
    python3 -I infra/local-leaves/service.py apply             # snapshot, then create or update
    python3 -I infra/local-leaves/service.py subagents on|off  # global switch, max 1 at a time

Idempotent: an object that already matches is not written. Before the first write of a run, the current state of
every object the run touches goes to ~/.local/state/taibe/local-leaves/service-snapshots/<time>.json (rollback by
hand from it). Secrets are not in this file and not in the snapshot (the router decisions key stays empty: routes
use patterns, no extra model call). Spec: docs/specs/local-leaves.md §Группа моделей.
"""
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import owui  # noqa: E402

DESIRED = os.path.join(HERE, "service.json")
SNAPS = os.path.expanduser("~/.local/state/taibe/local-leaves/service-snapshots")


def preset_body(p: dict) -> dict:
    return {"id": p["id"], "base_model_id": p["base"], "name": p["name"], "is_active": True,
            "meta": {"description": p["description"], "subagents": {"model_ids": p.get("subagents", [])},
                     "capabilities": p.get("capabilities"), "builtinTools": {}, "defaultFeatureIds": []},
            "params": p["params"]}


def current_models() -> dict:
    return {m["id"]: m for m in owui.request("GET", "/api/v1/models/export")[1] or []}


def preset_differs(have: dict, want: dict) -> bool:
    return (have.get("base_model_id") != want["base_model_id"] or have.get("name") != want["name"]
            or (have.get("params") or {}) != want["params"]
            or ((have.get("meta") or {}).get("description")) != want["meta"]["description"]
            or ((have.get("meta") or {}).get("subagents") or {}).get("model_ids", []) != want["meta"]["subagents"]["model_ids"]
            or (have.get("meta") or {}).get("capabilities") != want["meta"]["capabilities"])


def router_body(r: dict) -> dict:
    return {"id": r["id"], "name": r["name"], "meta": {"strategy": r["strategy"], "routes": [
        {"model_id": x["model_id"], "pattern": x["pattern"], "condition": None} for x in r["routes"]]},
        "config": {"decisions": None}}


def plan(desired: dict) -> list:
    """Return the list of (kind, id, action, body, before)."""
    steps = []
    models = current_models()
    for p in desired["presets"]:
        want, have = preset_body(p), models.get(p["id"])
        if have is None:
            steps.append(("preset", p["id"], "create", want, None))
        elif preset_differs(have, want):
            steps.append(("preset", p["id"], "update", want, have))
    routers = owui.request("GET", "/api/v1/configs/router_models")[1].get("ROUTER_MODELS") or []
    want_r = router_body(desired["router"])
    others = [r for r in routers if r.get("id") != want_r["id"]]
    have_r = next((r for r in routers if r.get("id") == want_r["id"]), None)
    if have_r is None or have_r.get("meta") != want_r["meta"] or have_r.get("name") != want_r["name"]:
        steps.append(("router", want_r["id"], "set", {"ROUTER_MODELS": others + [want_r]}, {"ROUTER_MODELS": routers}))
    skills = {s["id"]: s for s in owui.request("GET", "/api/v1/skills/export")[1] or []}
    for s in desired["skills"]:
        have = skills.get(s["id"])
        if have is None:
            steps.append(("skill", s["id"], "create", s, None))
        elif have.get("content") != s["content"] or have.get("description") != s["description"]:
            steps.append(("skill", s["id"], "update", s, have))
    return steps


def snapshot(steps: list) -> str:
    os.makedirs(SNAPS, mode=0o700, exist_ok=True)
    path = os.path.join(SNAPS, time.strftime("%Y%m%dT%H%M%S") + ".json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump([{"kind": k, "id": i, "action": a, "before": b} for k, i, a, _, b in steps], fh,
                  ensure_ascii=False, indent=1)
    return path


def apply_step(kind: str, oid: str, action: str, body: dict) -> str:
    if kind == "preset":
        path = "/api/v1/models/create" if action == "create" else f"/api/v1/models/model/update?id={oid}"
    elif kind == "router":
        path = "/api/v1/configs/router_models"
    else:
        path = "/api/v1/skills/create" if action == "create" else f"/api/v1/skills/id/{oid}/update"
    code, data = owui.request("POST", path, body)
    return f"{kind} {oid}: {action} -> HTTP {code}" + ("" if code == 200 else f" {str(data)[:200]}")


def sync_docs(spec: dict, repo: str) -> int:
    """Knowledge base `spec["name"]`: upload the listed repo files that are missing or changed (by sha256 in meta).

    Each file passes egress.scan first (secrets, personal data); a finding skips the file. Files keep their repo path
    as the name, so the owner picks one document in the chat (#) instead of the whole base.
    """
    import hashlib
    import tempfile
    import egress
    kbs = owui._ok("GET", "/api/v1/knowledge/").get("items") or []
    kb = next((k for k in kbs if k.get("name") == spec["name"]), None)
    if kb is None:
        kb = owui._ok("POST", "/api/v1/knowledge/create", {"name": spec["name"], "description": spec["description"]})
        print(f"knowledge {spec['name']}: created")
    have = {f.get("filename") or (f.get("meta") or {}).get("name"): f
            for f in owui._ok("GET", f"/api/v1/knowledge/{kb['id']}/files?limit=200").get("items") or []}
    bad = 0
    for rel in spec["files"]:
        if ":" in rel:                      # "<git ref>:<path>" — a document that lives on another branch
            ref, rel = rel.split(":", 1)
            r = subprocess.run(["git", "-C", repo, "show", f"{ref}:{rel}"], capture_output=True, text=True)
            if r.returncode != 0:
                print(f"  {ref}:{rel}: {r.stderr.strip()[:120]}, skipped")
                continue
            text = r.stdout
        elif os.path.isfile(os.path.join(repo, rel)):
            text = open(os.path.join(repo, rel), encoding="utf-8").read()
        else:
            print(f"  {rel}: no such file, skipped")
            continue
        found = egress.scan(text)
        if found:
            print(f"  {rel}: not sent, egress {found[:3]}")
            bad += 1
            continue
        name = rel.replace("/", "__")
        body = f"<!-- source: {rel} -->\n{text}"
        old = have.get(name)
        if old and old.get("hash") == hashlib.sha256(body.encode()).hexdigest():
            continue
        with tempfile.TemporaryDirectory() as tmp:
            local = os.path.join(tmp, name)
            with open(local, "w", encoding="utf-8") as fh:
                fh.write(body)
            f = owui.upload(local, name)
        if old:
            owui.request("POST", f"/api/v1/knowledge/{kb['id']}/file/remove?delete_file=true", {"file_id": old["id"]})
        code, data = owui.request("POST", f"/api/v1/knowledge/{kb['id']}/file/add", {"file_id": f["id"]})
        print(f"  {rel}: {'updated' if old else 'added'} -> HTTP {code}")
        bad += code != 200
    return 1 if bad else 0


def main(argv) -> int:
    with open(DESIRED, encoding="utf-8") as fh:
        desired = json.load(fh)
    cmd = argv[0] if argv else "plan"
    if cmd == "docs":
        repo = os.path.realpath(os.path.join(HERE, "..", ".."))
        return max(sync_docs(spec, repo) for spec in desired.get("knowledge", []))
    if cmd == "subagents":
        on = len(argv) > 1 and argv[1] == "on"
        body = {"ENABLE_SUBAGENTS": on, "SUBAGENTS_MAX_CONCURRENT": 1, "SUBAGENTS_MAX_ASYNC": 1,
                "SUBAGENTS_MAX_ITERATIONS": 8, "SUBAGENTS_MAX_OUTPUT": 8000, "SUBAGENTS_SYSTEM_PROMPT": ""}
        before = owui.request("GET", "/api/v1/configs/subagents")[1]
        print("snapshot:", snapshot([("subagents", "config", "set", body, before)]))
        print("subagents ->", owui.request("POST", "/api/v1/configs/subagents", body)[0])
        return 0
    steps = plan(desired)
    for k, i, a, _, _ in steps:
        print(f"{k} {i}: {a}")
    if not steps:
        print("nothing to change")
        return 0
    if cmd != "apply":
        return 0
    print("snapshot:", snapshot(steps))
    bad = 0
    for k, i, a, body, _ in steps:
        line = apply_step(k, i, a, body)
        bad += "HTTP 200" not in line
        print(line)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
