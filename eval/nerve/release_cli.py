#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Release document for sessions (SE-60 S60-2, `docs/specs/merge-train.md` Ф2). stdlib, python3 -I.

  python3 -I eval/nerve/release_cli.py show [--if-version N] [--product SLUG]
  python3 -I eval/nerve/release_cli.py decide <PR> hold|first|skip|resume "<причина>" [--product SLUG]

Product: --product, else env TAIBE_PRODUCT, else the default product (nerve.resolve_product). From a worktree the
commands read and write the state of the main checkout (SE-171, state_io.SHARED_COMMANDS has "release").

The spec names `nerve.py release …`. nerve.py has 500 lines (limit of `.claude/rules/01-base.md`), so the commands
live here; nerve.py only runs the source.

Contract for leaf L-E (`docs/specs/local-leaves.md`): show_text, row_text, nerve_age, show, decide, main.
context() is part of the contract (Claude).
"""
import argparse  # noqa: F401 — leaf L-E
import json  # noqa: F401 — leaf L-E
import os
import sys
from datetime import datetime, timezone  # noqa: F401 — leaf L-E

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import release_doc  # noqa: E402,F401 — leaf L-E
import release_inbox  # noqa: E402,F401 — leaf L-E
import state_io  # noqa: E402
from heartbeat import heartbeat_stale_after  # noqa: E402,F401 — leaf L-E


def context(product=None):
    """(cfg, pdir, slug, state_dir) of the product: config.json, nerve.resolve_product and the shared state folder of
    the main checkout (SE-171). pdir — folder of the product journal, inbox and release.json; state_dir — folder of the
    heartbeat, mode.json and cycle.json (shared by all products)."""
    import nerve
    nerve.STATE_DIR = state_io.shared_state_dir(nerve.HERE, nerve.STATE_DIR, "release")
    cfg = state_io.load_json(os.path.join(HERE, "config.json"), None)
    if cfg is None:
        raise SystemExit("нет config.json")
    cfg, pdir, slug = nerve.resolve_product(cfg, argparse.Namespace(product=product))
    return cfg, pdir, slug, nerve.STATE_DIR


def nerve_age(cfg, state_dir, now):
    """(age_minutes, stale). hb = state_io.read_heartbeat(state_dir) — ISO time (datetime.fromisoformat; "Z" means
    UTC). age_minutes = int((now - hb) / 60 s). stale = now - hb > heartbeat_stale_after(cfg, mode, cycle), where
    mode = load_json(state_dir/mode.json, {}) and cycle = load_json(state_dir/cycle.json, {}). No heartbeat or a
    heartbeat that does not parse → (None, True)."""
    raise NotImplementedError("leaf L-E")


def row_text(row, decision, full):
    """One line of a row: parts joined by " · ".

    1. f"#{pr} {head}" — head full if full, else head[:9].
    2. "approve " + ", ".join(lenses), plus " (старые)" if row has "old"; no lenses → "approve —".
    3. f"CI {ci}".
    4. merge (MERGEABLE, CONFLICTING or UNKNOWN).
    5. If row has "wait": f"ждёт: {wait}". Else: "вливает Контроль" if via is "control", else f"m-пункт: {why}".
    6. If row has "after": "после мёржа: раздел PR".
    7. If decision: f"{d} ({by}: {why})".
    """
    raise NotImplementedError("leaf L-E")


def show_text(doc, pending, slug, age, stale):
    """Text for show. Lines:

    1. f"релиз {slug or 'по умолчанию'} · v{version} · режим {mode} · Нерв: {age} мин назад" (age None →
       "Нерв: пульса нет"). If stale: add " — УСТАРЕЛ: Нерв молчит дольше 2 проходов, сверять gh pr view".
    2. "порядок:" and then, for each number of doc["order"], f"{i}. " + row_text(row, decision, True), i from 1.
       Empty order → one line "порядок: пусто".
    3. If some rows are not in the order: "ждут:" and then "- " + row_text(row, decision, False) for each of them,
       in rows order.
    4. If pending is not empty: "заявки ждут прохода: " + ", ".join(f"#{pr} {d} ({by})").

    decision of a row = doc["decisions"].get(str(pr)). Returns the lines joined by "\\n".
    """
    raise NotImplementedError("leaf L-E")


def show(if_version, product, now=None):
    """(rc, text). doc = release_doc.load_doc(pdir/release.json). No doc → (1, "документа нет: Нерв его ещё не собрал
    или файл битый — сверять gh pr view"). If if_version == doc["version"] and the Nerve is not stale → (0, "").
    Else (0, show_text(doc, release_inbox.take(pdir)[0], slug, age, stale)). now — datetime in UTC (tests)."""
    raise NotImplementedError("leaf L-E")


def decide(pr, d, why, product, now=None):
    """(rc, text). PR not in load_json(pdir/state.json)["github"]["prs"] → (2, f"#{pr}: Нерв не видит открытого PR —
    заявка не записана"). release_inbox.request(pr, d, why, os.environ.get("TAIBE_LINEAGE", ""), now as
    "%Y-%m-%dT%H:%M:%SZ") → ValueError → (2, str(error)). Else release_inbox.append(pdir, req) and
    (0, f"заявка #{pr} {d} записана — Нерв применит её в следующем проходе")."""
    raise NotImplementedError("leaf L-E")


def main(argv=None):
    """argparse: sub-commands show (--if-version int, --product) and decide (pr int, d choice of
    release_inbox.DECISIONS, why, --product). Print the text if it is not empty (rc 0 → stdout, else stderr);
    return rc."""
    raise NotImplementedError("leaf L-E")


if __name__ == "__main__":
    sys.exit(main())
