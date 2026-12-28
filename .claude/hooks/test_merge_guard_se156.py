#!/usr/bin/env python3
"""
Проверка merge-guard: SE-156 — встроенные подкоманды git (merge-tree, patch-id, commit-tree, merge-file и другие)
в GIT_BUILTINS: для них хук не спрашивает `git config --get alias.<sub>` (у линз — 2625 лишних вызовов в 400
транскриптах).
Запуск: python3 -I .claude/hooks/test_merge_guard_se156.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import merge_guard_git as mgit  # noqa: E402
from merge_guard_files import blind  # noqa: E402
from merge_guard_testkit import ROOT, bash, check, finish  # noqa: E402

se156 = ("merge-tree", "patch-id", "commit-tree", "merge-file")
for sub in se156:
    check(f"SE-156: {sub} в GIT_BUILTINS", None if sub in mgit.GIT_BUILTINS else sub, False)
for sub in ("merge-file", "merge-index", "unpack-file"):  # пишут файлы рабочей папки — как и до списка встроенных
    check(f"SE-156: {sub} пишет файлы вслепую (GIT_BLIND)", None if blind(["git", sub, "a", "b", "c"]) else sub, False)

calls = []
real = mgit.git_out
mgit.git_out = lambda gdir, *args: (calls.append(args), "")[1]
try:
    for sub in se156:
        calls.clear()
        mgit.classify_git(["git", sub, "HEAD", "origin/main"], str(ROOT))
        lookups = [c for c in calls if c[:2] == ("config", "--get") and c[2].startswith("alias.")]
        check(f"SE-156: {sub} — без `git config --get alias.*`", lookups or None, False)
    calls.clear()
    mgit.classify_git(["git", "se156-no-such-sub", "x"], str(ROOT))
    check("SE-156: подкоманда не из списка по-прежнему ищет псевдоним",
          None if ("config", "--get", "alias.se156-no-such-sub") in calls else calls, False)
finally:
    mgit.git_out = real

for form in ("git merge-tree --write-tree HEAD origin/board-agents", "git patch-id --stable < a.diff",
             "git commit-tree HEAD^{tree} -m msg", "git merge-file -p a.txt b.txt c.txt",
             "git check-ref-format refs/heads/x"):
    bash(f"SE-156: проход встроенной подкоманды: {form!r}", form, False, cwd=ROOT)

if __name__ == "__main__":
    finish(" — встроенные подкоманды git, SE-156")
