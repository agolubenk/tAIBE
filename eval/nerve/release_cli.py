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
import argparse
import os
import sys
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import release_doc  # noqa: E402
import release_inbox  # noqa: E402
import state_io  # noqa: E402
from heartbeat import heartbeat_stale_after  # noqa: E402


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
    hb = _parse_time(state_io.read_heartbeat(state_dir))
    if hb is None:
        return None, True
    mode = state_io.load_json(os.path.join(state_dir, "mode.json"), {})
    cycle = state_io.load_json(os.path.join(state_dir, "cycle.json"), {})
    age = now - hb
    return int(age.total_seconds() // 60), age > heartbeat_stale_after(cfg, mode, cycle)


def row_text(row, decision, full):
    """One line of a row: parts joined by " · ".

    1. f"#{pr} {head}" — head full if full, else head[:9].
    2. "approve " + ", ".join(lenses), plus " (старые)" if row has "old"; no lenses → "approve —".
    3. f"CI {ci}".
    4. merge (MERGEABLE, CONFLICTING or UNKNOWN).
    5. If row has "wait": f"ждёт: {wait}". Else: "вливает Контроль" if via is "control", else f"m-пункт: {why}".
    6. If row has "after": "после мёржа: раздел PR".
    7. If row has "deploy": f"деплой: {deploy}".
    8. If decision: f"{d} ({by}: {why})".

    A row of a merged PR (S60-3) has no "head": f"#{pr} · деплой: {deploy}" (+ decision).
    """
    if "head" not in row:
        parts = [f"#{row['pr']}"]
        if row.get("deploy"):
            parts.append(f"деплой: {row['deploy']}")
        if decision:
            parts.append(f"{decision['d']} ({decision['by']}: {decision['why']})")
        return " · ".join(parts)
    head = row["head"] if full else row["head"][:9]
    lenses = row.get("lenses") or []
    parts = [f"#{row['pr']} {head}",
             ("approve " + ", ".join(lenses) + (" (старые)" if row.get("old") else "")) if lenses else "approve —",
             f"CI {row.get('ci', '')}", row.get("merge", "UNKNOWN")]
    if row.get("wait"):
        parts.append(f"ждёт: {row['wait']}")
    elif row.get("via") == "control":
        parts.append("вливает Контроль")
    else:
        parts.append(f"m-пункт: {row.get('why', '')}")
    if row.get("after"):
        parts.append("после мёржа: раздел PR")
    if row.get("deploy"):
        parts.append(f"деплой: {row['deploy']}")
    if decision:
        parts.append(f"{decision['d']} ({decision['by']}: {decision['why']})")
    return " · ".join(parts)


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
    pulse = "Нерв: пульса нет" if age is None else f"Нерв: {age} мин назад"
    head = f"релиз {slug or 'по умолчанию'} · v{doc['version']} · режим {doc['mode']} · {pulse}"
    if stale:
        head += " — УСТАРЕЛ: Нерв молчит дольше 2 проходов, сверять gh pr view"
    decisions = doc.get("decisions") or {}
    by_pr = {row["pr"]: row for row in doc["rows"]}
    lines = [head]
    if doc["order"]:
        lines.append("порядок:")
        lines += [f"{i}. " + row_text(by_pr[n], decisions.get(str(n)), True)
                  for i, n in enumerate(doc["order"], 1) if n in by_pr]
    else:
        lines.append("порядок: пусто")
    waiting = [row for row in doc["rows"] if row["pr"] not in doc["order"]]
    if waiting:
        lines.append("ждут:")
        lines += ["- " + row_text(row, decisions.get(str(row["pr"])), False) for row in waiting]
    if pending:
        lines.append("заявки ждут прохода: " + ", ".join(f"#{r['pr']} {r['d']} ({r['by']})" for r in pending))
    return "\n".join(lines)


def show(if_version, product, now=None):
    """(rc, text). doc = release_doc.load_doc(pdir/release.json). No doc → (1, "документа нет: Нерв его ещё не собрал
    или файл битый — сверять gh pr view"). If if_version == doc["version"] and the Nerve is not stale → (0, "").
    Else (0, show_text(doc, release_inbox.take(pdir)[0], slug, age, stale)). now — datetime in UTC (tests)."""
    cfg, pdir, slug, state_dir = context(product)
    doc = release_doc.load_doc(os.path.join(pdir, release_doc.DOC))
    if doc is None:
        return 1, "документа нет: Нерв его ещё не собрал или файл битый — сверять gh pr view"
    age, stale = nerve_age(cfg, state_dir, now or datetime.now(timezone.utc))
    if if_version == doc["version"] and not stale:
        return 0, ""
    return 0, show_text(doc, release_inbox.take(pdir)[0], slug, age, stale)


def decide(pr, d, why, product, now=None):
    """(rc, text). PR not in load_json(pdir/state.json)["github"]["prs"] → (2, f"#{pr}: Нерв не видит открытого PR —
    заявка не записана"). release_inbox.request(pr, d, why, os.environ.get("TAIBE_LINEAGE", ""), now as
    "%Y-%m-%dT%H:%M:%SZ") → ValueError → (2, str(error)). Else release_inbox.append(pdir, req) and
    (0, f"заявка #{pr} {d} записана — Нерв применит её в следующем проходе")."""
    _cfg, pdir, _slug, _state_dir = context(product)
    state = state_io.load_json(os.path.join(pdir, "state.json"), {})
    prs = ((state.get("github") or {}).get("prs") or {}) if isinstance(state, dict) else {}
    if str(pr) not in prs:
        return 2, f"#{pr}: Нерв не видит открытого PR — заявка не записана"
    at = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        req = release_inbox.request(pr, d, why, os.environ.get("TAIBE_LINEAGE", ""), at)
    except ValueError as e:
        return 2, str(e)
    release_inbox.append(pdir, req)
    return 0, f"заявка #{pr} {d} записана — Нерв применит её в следующем проходе"


def main(argv=None):
    """argparse: sub-commands show (--if-version int, --product) and decide (pr int, d choice of
    release_inbox.DECISIONS, why, --product). Print the text if it is not empty (rc 0 → stdout, else stderr);
    return rc."""
    ap = argparse.ArgumentParser(prog="release_cli.py", description="Документ релиза (SE-60 S60-2)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("show", help="порядок мёржей и путь каждого готового PR")
    s.add_argument("--if-version", type=int, default=None)
    s.add_argument("--product", default=None)
    d = sub.add_parser("decide", help="решение Контроля: заявка в файл входа")
    d.add_argument("pr", type=int)
    d.add_argument("d", choices=release_inbox.DECISIONS)
    d.add_argument("why")
    d.add_argument("--product", default=None)
    a = ap.parse_args(argv)
    if a.cmd == "show":
        rc, text = show(a.if_version, a.product)
    else:
        rc, text = decide(a.pr, a.d, a.why, a.product)
    if text:
        print(text, file=sys.stdout if rc == 0 else sys.stderr)
    return rc



def _parse_time(value):
    """datetime in UTC from an ISO text ("Z" means UTC; no zone — UTC), or None."""
    if not isinstance(value, str) or not value:
        return None
    try:
        t = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


if __name__ == "__main__":
    sys.exit(main())
