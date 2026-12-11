"""SE-115: relay mark of a product while its coordinator listens through the Nerve tap (HR Q-2, variant B).

Contract for leaf L1 (`docs/specs/local-leaves.md`, v0.6). Tests: `eval/nerve/test_relay_beat.py`.

The console page /queue shows "relay alive" for a product if a session sent PUT /api/oq/v1/relay in the last 3
minutes (`infra/ops-console/server/queue/relay.ts`, RELAY_STALE_MS). The coordinator of a product reads its inbound
items through the Nerve tap (`nerve.py tap coord`); the tap writes its cursor file `tap-coord.json` in the state folder
of the product every 15 s. While that file is fresh, the Nerve sends the relay mark for the product. There is no new
launchd job: the system pass of the Nerve calls publish(). A product sends the mark only if its config has
`queue.relay_beat` = the product slug (a non-empty str; `instances/<slug>.json`).
"""
import json
import os
import time

import sources  # noqa: F401 — leaf L1: put() calls sources.run

RELAY_API = "/api/oq/v1/relay"
SESSION = "nerve-coord"          # session name of the mark: latin letters, digits, ".", "_", "-" (relayBeatSchema)
TAP_FILE = "tap-coord.json"
TAP_FRESH_S = 120                # the tap writes every 15 s: 2 min without a write = the coordinator does not listen
BEAT_S = 60                      # the console waits 3 min (RELAY_STALE_MS) for the next mark


def tap_age(path, now, mtime=os.path.getmtime):
    """Seconds since the last write of the file `path`: now - mtime(path). None if mtime raises OSError (no file)."""
    try:
        return now - mtime(path)
    except OSError:
        return None


def due(age, last_sent, now):
    """True if the tap is fresh and the last mark is old enough:
    age is not None and age < TAP_FRESH_S and now - (last_sent or 0) >= BEAT_S. Else False."""
    return age is not None and age < TAP_FRESH_S and now - (last_sent or 0) >= BEAT_S


def body(product):
    """The JSON body of the mark: {"session": SESSION, "relayed": [], "product": product}."""
    return {"session": SESSION, "relayed": [], "product": product}


def put(ctx, product):
    """PUT body(product) to ctx.cfg["queue"]["url"].rstrip("/") + RELAY_API with the token of ctx.

    1. Write body(product) with json.dump(..., separators=(",", ":")) to the file
       os.path.join(ctx.state_dir, "relay-beat.json") (encoding utf-8).
    2. Call sources.run with exactly these arguments:
       sources.run(["curl", "-sS", "-f", "-m", "20", "-X", "PUT", "-H", "@-", "-H", "Content-Type: application/json",
                    "--data-binary", f"@{payload}", url], stdin=f"Authorization: Bearer {ctx.oq_token()}\\n")
       It returns (code, out, err).
    3. Remove the payload file in a `finally` block: it is removed also if sources.run raises.
    4. code != 0 -> raise RuntimeError(f"PUT {RELAY_API} {product}: {err.strip()[:120]}").
    """
    url = ctx.cfg["queue"]["url"].rstrip("/") + RELAY_API
    payload = os.path.join(ctx.state_dir, "relay-beat.json")
    with open(payload, "w", encoding="utf-8") as f:
        json.dump(body(product), f, separators=(",", ":"))
    try:
        code, out, err = sources.run(["curl", "-sS", "-f", "-m", "20", "-X", "PUT", "-H", "@-", "-H",
                                      "Content-Type: application/json", "--data-binary", f"@{payload}", url],
                                     stdin=f"Authorization: Bearer {ctx.oq_token()}\n")
    finally:
        os.remove(payload)
    if code != 0:
        raise RuntimeError(f"PUT {RELAY_API} {product}: {err.strip()[:120]}")


def publish(ctx, now=None, mtime=os.path.getmtime):
    """Send the mark of each product whose coordinator tap is fresh. Return the list of products that got the mark.

    1. now = time.time() if now is None else now.
    2. marks = ctx.state.setdefault("relay_beat", {}) — {product: int time of the last mark}. Only the state of the
       `ctx` argument holds the marks, also for the products of ctx.peers.
    3. For each c in [ctx] + list((ctx.peers or {}).values()), in this order:
       a. product = (c.cfg.get("queue") or {}).get("relay_beat"). Not a str, or an empty str -> skip c.
       b. age = tap_age(os.path.join(c.state_dir, TAP_FILE), now, mtime). due(age, marks.get(product), now) is
          False -> skip c.
       c. put(c, product) — the token and the folder of c. An exception -> add f"{product}: {e}" to the errors and
          go to the next c (one failed product does not stop the others).
       d. marks[product] = int(now); add product to the result.
    4. If there are errors, raise RuntimeError("; ".join(errors)) after the loop. Else return the result.
    """
    if now is None:
        now = time.time()
    marks = ctx.state.setdefault("relay_beat", {})
    result, errors = [], []
    for c in [ctx] + list((ctx.peers or {}).values()):
        product = (c.cfg.get("queue") or {}).get("relay_beat")
        if not isinstance(product, str) or not product:
            continue
        age = tap_age(os.path.join(c.state_dir, TAP_FILE), now, mtime)
        if not due(age, marks.get(product), now):
            continue
        try:
            put(c, product)
        except Exception as e:
            errors.append(f"{product}: {e}")
            continue
        marks[product] = int(now)
        result.append(product)
    if errors:
        raise RuntimeError("; ".join(errors))
    return result
