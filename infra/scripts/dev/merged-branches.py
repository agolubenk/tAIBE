#!/usr/bin/env python3
"""Ветки, влитые в основную ветку: только чтение по умолчанию; удаление — по явному списку и «да» владельца (OPS-58).

    python3 infra/scripts/dev/merged-branches.py [<repo>] [--base board-agents] [--list]
    python3 infra/scripts/dev/merged-branches.py [<repo>] --delete <ветка>… --owner-yes

Чтение печатает таблицу групп (префикс ветки до «/»): число веток, последняя дата коммита, есть ли открытый PR и
живой worktree. board-agents, ветки с открытым PR и ветки живых worktree из удаления исключены. Удаление без
явного списка веток и слова --owner-yes не запускается.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

BASE_DEFAULT = "board-agents"
PROTECTED = {"board-agents", "main", "master"}


def _run(cmd: list[str], cwd: str) -> tuple[int, str, str]:
    try:
        p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=60)
        return p.returncode, p.stdout.strip(), p.stderr.strip()
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 1, "", str(exc)


def _branch_name(ref: str) -> str:
    return ref[len("refs/heads/"):] if ref.startswith("refs/heads/") else (
        ref[len("refs/remotes/origin/"):] if ref.startswith("refs/remotes/origin/") else ref)


@dataclass
class Branch:
    name: str
    where: str                       # local | origin
    date: str = ""                   # ISO committerdate
    protected_by: list[str] = field(default_factory=list)


def worktree_branches(repo: str) -> set[str]:
    code, out, _ = _run(["git", "worktree", "list", "--porcelain"], repo)
    names: set[str] = set()
    if code:
        return names
    for line in out.splitlines():
        if line.startswith("branch refs/heads/"):
            names.add(line[len("branch refs/heads/"):])
    return names


def open_pr_heads(repo: str) -> set[str] | None:
    """Ветки открытых PR GitHub; None — gh недоступен (удаление тогда не предлагается)."""
    code, out, _ = _run(["gh", "pr", "list", "--state", "open", "--json", "headRefName", "--limit", "500"], repo)
    if code:
        return None
    try:
        rows = json.loads(out)
    except ValueError:
        return None
    return {r.get("headRefName") for r in rows if isinstance(r, dict) and r.get("headRefName")}


def merged_refs(repo: str, base: str) -> tuple[list[Branch], str]:
    """Ветки (local и origin), влитые в base, и название базы для сравнения."""
    base_ref = base
    code, _, _ = _run(["git", "rev-parse", "--verify", base_ref], repo)
    if code:
        code, _, _ = _run(["git", "rev-parse", "--verify", f"origin/{base}"], repo)
        if code:
            return [], base
        base_ref = f"origin/{base}"
    out: list[Branch] = []
    for refs, where in (("refs/heads", "local"), ("refs/remotes/origin", "origin")):
        code, text, err = _run(["git", "for-each-ref", refs, f"--merged={base_ref}",
                                "--format=%(refname) %(committerdate:iso8601)"], repo)
        if code:
            raise RuntimeError(err or "git for-each-ref не ответил")
        for line in text.splitlines():
            ref, _, date = line.partition(" ")
            name = _branch_name(ref)
            if not name or name == "HEAD" or name == base:
                continue
            out.append(Branch(name=name, where=where, date=date))
    return out, base_ref


def group_of(name: str) -> str:
    return name.split("/", 1)[0] if "/" in name else "(без префикса)"


def inventory(repo: str, base: str) -> tuple[list[Branch], bool]:
    branches, _ = merged_refs(repo, base)
    wts = worktree_branches(repo)
    prs = open_pr_heads(repo)
    pr_known = prs is not None
    for b in branches:
        if b.name in PROTECTED:
            b.protected_by.append("защищена")
        if b.name in wts:
            b.protected_by.append("worktree")
        if prs is not None and b.name in prs:
            b.protected_by.append("открытый PR")
        if not pr_known:
            b.protected_by.append("PR неизвестен")
    return branches, pr_known


def print_table(branches: list[Branch]) -> None:
    groups: dict[str, list[Branch]] = {}
    for b in branches:
        groups.setdefault(group_of(b.name), []).append(b)
    print(f"{'группа':<18} {'веток':>5} {'последняя':<12} {'PR':>4} {'worktree':>9} {'к удалению':>10}")
    total = 0
    for name in sorted(groups, key=lambda g: (-len(groups[g]), g)):
        rows = groups[name]
        dates = sorted(b.date[:10] for b in rows if b.date)
        last = dates[-1] if dates else "—"
        prs = sum("открытый PR" in b.protected_by for b in rows)
        wts = sum("worktree" in b.protected_by for b in rows)
        safe = sum(not b.protected_by for b in rows)
        total += safe
        print(f"{name:<18} {len(rows):>5} {last:<12} {prs:>4} {wts:>9} {safe:>10}")
    print(f"\nВсего к удалению: {total}. Список — --list; удаление — --delete <ветки…> --owner-yes.")


def list_branches(branches: list[Branch]) -> None:
    for b in branches:
        why = f"  (не трогать: {', '.join(b.protected_by)})" if b.protected_by else ""
        print(f"{b.where:<6} {b.date[:10]:<12} {b.name}{why}")


def delete_branches(repo: str, base: str, names: list[str], owner_yes: bool) -> int:
    if not names:
        print("удаление: укажите ветки явным списком (--delete <ветка>…)", file=sys.stderr)
        return 2
    if not owner_yes:
        print("удаление: нужно «да» владельца на группу — добавьте --owner-yes", file=sys.stderr)
        return 2
    branches, _ = inventory(repo, base)
    code = 0
    for name in names:
        targets = [b for b in branches if b.name == name]
        if not targets:
            print(f"не удаляю {name}: ветки нет среди влитых в {base}", file=sys.stderr)
            code = 1
            continue
        why = sorted({w for b in targets for w in b.protected_by})
        if why:
            print(f"не удаляю {name}: {', '.join(why)}", file=sys.stderr)
            code = 1
            continue
        for b in targets:
            if b.where == "local":
                rc, _, err = _run(["git", "branch", "-D", name], repo)
            else:
                rc, _, err = _run(["git", "push", "origin", "--delete", name], repo)
            if rc:
                print(f"не удаляю {b.where} {name}: {err[:200]}", file=sys.stderr)
                code = 1
            else:
                print(f"удалена {b.where} {name}")
    return code


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Ветки, влитые в основную ветку (OPS-58)")
    ap.add_argument("repo", nargs="?", default=".")
    ap.add_argument("--base", default=BASE_DEFAULT)
    ap.add_argument("--list", action="store_true", help="показать каждую ветку и причину не трогать")
    ap.add_argument("--delete", nargs="+", metavar="BRANCH", help="удалить названные ветки (только с --owner-yes)")
    ap.add_argument("--owner-yes", action="store_true", help="«да» владельца на удаление этой группы")
    args = ap.parse_args(argv)
    repo = str(Path(args.repo).resolve())
    if args.delete is not None:
        if not Path(repo, ".git").exists():
            print(f"не git-репозиторий: {repo}", file=sys.stderr)
            return 2
        return delete_branches(repo, args.base, args.delete, args.owner_yes)
    try:
        branches, pr_known = inventory(repo, args.base)
    except RuntimeError as exc:
        print(f"merged-branches: {exc}", file=sys.stderr)
        return 1
    print_table(branches)
    if not pr_known:
        print("gh недоступен — открытые PR не проверены; удаление не предлагается.")
    if args.list:
        print()
        list_branches(branches)
    return 0


if __name__ == "__main__":
    sys.exit(main())
