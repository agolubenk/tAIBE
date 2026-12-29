#!/usr/bin/env python3
"""
Проверка merge-guard: TB-189 — команда только для чтения в worktree (git status, rev-parse, `time python3 -I
eval/tools/test_*.py`) не получает MAIN_WRITE. Тест eval/tools из чистой папки не разбирается как код (SE-138):
в его тексте есть образцы `git push` и слово `main`, которые обычный разбор принял бы за запись в защищённую ветку.
Запуск: python3 -I .claude/hooks/test_merge_guard_tb189.py
"""
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import merge_guard_git  # noqa: E402
from merge_guard_testkit import bash, finish, repo_on  # noqa: E402

CTX = 'import os\n# main sessions only\nos.system("git push -q origin x")\n'  # образцы из eval/tools/test_context_audit.py
LAYER = ((".claude/hooks/test_s.py", "X = 1\n"), (".claude/scripts/test_s.py", "Y = 1\n"),
         ("eval/tools/test_ctx.py", CTX))


def git(d, *args):
    subprocess.run(["git", "-C", str(d), "-c", "user.email=t@t", "-c", "user.name=t", *args], check=True,
                   capture_output=True)


def worktree_repo(prefix):
    """Репозиторий с чистым слоем на origin/HEAD и worktree на не защищённой ветке."""
    d = repo_on("main", prefix=prefix)
    for name, text in LAYER:
        (d / name).parent.mkdir(parents=True, exist_ok=True)
        (d / name).write_text(text)
    git(d, "add", "-A")
    git(d, "commit", "-q", "-m", "layer")
    git(d, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    git(d, "branch", "feat/read-only")
    wt = d / "worktrees" / "fix" / "read-only"
    git(d, "worktree", "add", "-q", str(wt), "feat/read-only")
    merge_guard_git.HOME_REPOS.append(str(d))
    return d, wt


merge_guard_git.HOME_REPOS = []
d, wt = worktree_repo("tb189-")
for cmd in (
        f"cd {wt} && git status --short | head -5; git rev-parse HEAD; "
        "time python3 -I eval/tools/test_ctx.py 2>&1 | tail -4",
        "python3 -I eval/tools/test_ctx.py",
        'for t in .claude/hooks/test_*.py .claude/scripts/test_*.py eval/tools/test_*.py; do python3 "$t" || exit 1; done'):
    bash(f"worktree на не защищённой ветке, чтение: {cmd!r}", cmd, False, cwd=d)
finish(" — команда только для чтения в worktree не MAIN_WRITE (TB-189)")
