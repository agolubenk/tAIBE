# -*- coding: utf-8 -*-
"""Merge route of a PR row in the release document (SE-60 S60-2, `docs/specs/merge-train.md` Ф2): «m-пункт» (the owner
merges by a queue item) or «вливает Контроль» (Control merges with `--match-head-commit`).

This is the security part of the release document: it decides which PR may go past the owner. It is Claude work, not
a local leaf (`docs/specs/local-leaves.md`, criterion 6). Every doubt gives «m-пункт»:

- `github.merge` is missing, its mode is unknown, or the block does not parse — mode `owner_item`;
- mode `control`: a file of the head starts with a path from `owner_paths` (case-insensitive: a checkout on the Mac
  writes `.CLAUDE/x` into `.claude/x`); with `md_only`, a file of the head is not Markdown (`.md`) or a rename comes
  from one; `changedFiles` is more than the `files` list; a file without a path; a workflow file that is not only
  modified (added, copied or renamed into `.github/workflows/`); a renamed file whose old path (REST
  `previous_filename`) is under `owner_paths`, or REST does not answer in full.

Commands go through sources.run — one point of substitution in the tests.
"""
import hashlib
import json

import sources

MODES = ("owner_item", "control")
WORKFLOWS = ".github/workflows/"
PLAIN = ("MODIFIED", "CHANGED", "DELETED")   # changeType of a workflow file that does not add a workflow


def merge_mode(cfg):
    """`github.merge` → {"mode", "owner_paths", "md_only", "key", "note"}. Not a dict, an unknown mode, `owner_paths`
    that is not a list of non-empty strings or `md_only` that is not a bool — `owner_item` and a note (spec «Отказы»).
    `key` changes with mode and paths: a route computed under the old rule is not used."""
    m = (cfg.get("github") or {}).get("merge")
    mode, paths, md_only, note = "owner_item", [], False, ""
    if m is None:
        note = "нет github.merge"
    elif not isinstance(m, dict) or m.get("mode") not in MODES:
        note = "github.merge не разобран"
    elif not isinstance(m.get("owner_paths", []), list) or \
            not all(isinstance(x, str) and x.strip() for x in m.get("owner_paths", [])):
        note = "github.merge.owner_paths не разобран"
    elif not isinstance(m.get("md_only", False), bool):
        note = "github.merge.md_only не разобран"
    else:
        mode, paths, md_only = m["mode"], list(m.get("owner_paths", [])), m.get("md_only", False)
    key = hashlib.sha1(json.dumps([mode, paths, md_only], ensure_ascii=False).encode()).hexdigest()[:12]
    return {"mode": mode, "owner_paths": paths, "md_only": md_only, "key": key, "note": note}


def owned(path, owner_paths):
    """The entry of owner_paths that the path starts with, case-insensitive, or ""."""
    low = path.casefold()
    return next((o for o in owner_paths if low.startswith(o.casefold())), "")


def _workflow(path):
    return path.casefold().startswith(WORKFLOWS)


def _md(path):
    return path.casefold().endswith(".md")


def check_files(repo, n, head, owner_paths, md_only=False):
    """("control", "") or ("m", reason) by the files of the head. gh pr view fails or gives another head — exception:
    the caller keeps the old route and tries again in the next pass."""
    code, out, err = sources.run(["gh", "pr", "view", str(n), "--repo", repo, "--json",
                                  "files,changedFiles,headRefOid"])
    if code != 0:
        raise RuntimeError(f"gh pr view {repo}#{n} files: {err.strip()[:200]}")
    d = json.loads(out)
    if d.get("headRefOid") != head:
        raise RuntimeError(f"#{n}: файлы головы {str(d.get('headRefOid'))[:9]}, в строке {head[:9]}")
    files, total = d.get("files") or [], d.get("changedFiles")
    if not isinstance(total, int) or total > len(files):
        return "m", f"файлов {total} > списка {len(files)}"
    renamed = False
    for f in files:
        path = f.get("path") or ""
        if not path:
            return "m", "файл без пути"
        hit = owned(path, owner_paths)
        if hit:
            return "m", f"путь {hit}"
        if md_only and not _md(path):
            return "m", f"файл не .md: {path}"[:60]
        if _workflow(path) and f.get("changeType") not in PLAIN:
            return "m", f"новый workflow {path}"[:60]
        renamed = renamed or f.get("changeType") == "RENAMED"
    return _check_renames(repo, n, total, owner_paths, md_only) if renamed else ("control", "")


def _check_renames(repo, n, total, owner_paths, md_only=False):
    """GraphQL has no old path of a rename (spec Ф2 «Переименования»): REST pulls/<n>/files gives previous_filename.
    One page of 100 is enough — more files than that already went «m» by changedFiles."""
    try:
        code, out, _ = sources.run(["gh", "api", f"repos/{repo}/pulls/{n}/files?per_page=100"])
        rest = json.loads(out) if code == 0 else None
    except Exception:  # noqa: BLE001 — timeout or a broken answer: the doubt goes to the owner
        rest = None
    if not isinstance(rest, list):
        return "m", "переименование: REST не ответил"
    if len(rest) < total:
        return "m", "переименование: REST неполон"
    for f in rest:
        prev = (f.get("previous_filename") if isinstance(f, dict) else None) or ""
        hit = owned(prev, owner_paths)
        if hit:
            return "m", f"путь {hit} (переименование)"
        if md_only and not _md(prev):
            return "m", f"не .md (переименование): {prev}"[:60]
    return "control", ""


def route(ctx, n, p):
    """Fills p["route"] = {"head", "key", "via": "m" | "control", "why"} for the head of a ready PR. A route of the same
    head and key is kept. owner_item — no request. control — one gh pr view and, with a rename, one REST call.
    A failed read raises; p["route"] stays old, and the row shows «m» because its head or key differ."""
    mm = merge_mode(ctx.cfg)
    head, old = p["head"], p.get("route") or {}
    if old.get("head") == head and old.get("key") == mm["key"]:
        return
    if mm["mode"] == "owner_item":
        via, why = "m", "режим owner_item"   # причина блока — в шапке документа (release.mode_text)
    else:
        via, why = check_files(ctx.cfg["github"]["repo"], n, head, mm["owner_paths"], mm["md_only"])
    p["route"] = {"head": head, "key": mm["key"], "via": via, "why": why}
