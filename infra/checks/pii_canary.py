#!/usr/bin/env python3
"""IDEA-65: staging canary PII run — no external AI path sends the markers.

The canaries live in boards/packages/redact/fixtures/pii-canary.json (a fake
e-mail, phone and Luhn-valid card); the boards package and its staging test
read the same file. This run feeds each canary to every Python egress guard
that sits before an external model — local-leaves packet scan, ai-council
knowledge scrub, swarm prompt mask — and fails if a guard lets one through.

    python3 -I infra/checks/pii_canary.py

Exit 0 when every path blocks every canary, 1 otherwise. Stdlib only.
"""
import importlib.util
import json
import os
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CANARY_FILE = os.path.join(
    ROOT, "boards", "packages", "redact", "fixtures", "pii-canary.json"
)


def _load(name, rel):
    path = os.path.join(ROOT, rel)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def canaries(path=CANARY_FILE):
    with open(path, encoding="utf-8") as f:
        return json.load(f)["canaries"]


def path_guards():
    """{path: guard(text, canary) -> True when the canary cannot leave}."""
    local_leaves = _load("pii_local_leaves_egress", "infra/local-leaves/egress.py")
    council = _load("pii_council_scrub", "infra/ai-council/knowledge_external.py")
    swarm = _load("pii_swarm_egress", "eval/swarm/egress.py")

    def scanned(text, canary):
        return bool(local_leaves.scan(text))

    def scrubbed(text, canary):
        return canary["value"] not in council.scrub(text)

    def masked(text, canary):
        return canary["value"] not in swarm.mask(text)[0]

    return {
        "local-leaves": scanned,
        "ai-council": scrubbed,
        "swarm": masked,
    }


def run(paths=None, items=None):
    """One row per (path, canary): `{path, canary, blocked}`."""
    paths = path_guards() if paths is None else paths
    items = canaries() if items is None else items
    rows = []
    for path, guard in paths.items():
        for canary in items:
            text = f"staging canary: {canary['value']}\n"
            rows.append({"path": path, "canary": canary["id"], "blocked": bool(guard(text, canary))})
    return rows


def main():
    rows = run()
    leaks = [row for row in rows if not row["blocked"]]
    for row in rows:
        print("%-13s %-6s %s" % (row["path"], row["canary"], "blocked" if row["blocked"] else "LEAK"))
    print("canary PII staging run: %d paths, %d checks, %d leaks" % (
        len({row["path"] for row in rows}), len(rows), len(leaks)))
    return 1 if leaks else 0


if __name__ == "__main__":
    sys.exit(main())
