#!/usr/bin/env python3
"""
PreToolUse (Edit|Write|MultiEdit|NotebookEdit) — SE-37: правка отслеживаемого файла в главном checkout.

Правило «изменения строятся и проверяются в worktree» (07-worktrees): роль, сидящая в главном checkout, правит там
только неотслеживаемые файлы (заметки, хендофф, временные). Отслеживаемый файл в главном checkout — отказ с подсказкой
про worktree. В worktree и вне git — проход; неотслеживаемый файл в главном checkout — проход.

Главный checkout — репозиторий, у которого `git-dir` совпадает с `git-common-dir`; в worktree `git-dir` —
`<common>/worktrees/<name>`. Файл — `file_path` (Edit/Write/MultiEdit) или `notebook_path` (NotebookEdit).
Обход — MAIN_CHECKOUT_GUARD=0 в окружении. Fail-open: любой сбой хука — пропуск.
"""
import json
import os
import subprocess
import sys

TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}


def target_path(tool_input, cwd=""):
    if not isinstance(tool_input, dict):
        return ""
    p = tool_input.get("file_path") or tool_input.get("notebook_path") or ""
    if not isinstance(p, str) or not p:
        return ""
    p = os.path.expanduser(p)
    if not os.path.isabs(p):
        p = os.path.join(cwd or os.getcwd(), p)
    return p


def git(dir_, *args):
    try:
        r = subprocess.run(["git", "-C", dir_, *args], capture_output=True, text=True, timeout=5)
        return r.returncode, r.stdout
    except (OSError, subprocess.SubprocessError):
        return 1, ""


def existing_dir(path):
    d = os.path.dirname(os.path.realpath(path))
    while d and not os.path.isdir(d):
        parent = os.path.dirname(d)
        if parent == d:
            break
        d = parent
    return d


def reason(data):
    if os.environ.get("MAIN_CHECKOUT_GUARD") == "0":
        return None
    if data.get("tool_name") not in TOOLS:
        return None
    cwd = data.get("cwd") if isinstance(data.get("cwd"), str) else ""
    path = target_path(data.get("tool_input"), cwd)
    if not path:
        return None
    d = existing_dir(path)
    if not d:
        return None
    rc, out = git(d, "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir",
                  "--git-common-dir")
    if rc != 0:
        return None
    lines = out.strip().splitlines()
    if len(lines) < 3:
        return None
    top, gitdir, common = (os.path.realpath(x) for x in lines[:3])
    if gitdir != common:
        return None
    target = os.path.realpath(path)
    if os.path.commonpath([top, target]) != top:
        return None
    rel = os.path.relpath(target, top)
    # pathspec — от корня (rel посчитан от top), поэтому git запускается в top, а не в каталоге файла
    rc, _ = git(top, "ls-files", "--error-unmatch", "--", rel)
    if rc != 0:
        return None
    return (f"main-checkout-guard: {rel} — отслеживаемый файл главного checkout. Правки — в worktree "
            f"(worktrees/<track>/<topic>, правило 07-worktrees) или через PR; обход — MAIN_CHECKOUT_GUARD=0.")


def main():
    try:
        data = json.loads(sys.stdin.read() or "{}")
        r = reason(data if isinstance(data, dict) else {})
    except Exception:  # fail-open: сбой хука не останавливает работу
        return
    if r:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": r}},
            ensure_ascii=False))


if __name__ == "__main__":
    main()
