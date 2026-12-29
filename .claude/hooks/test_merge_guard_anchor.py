#!/usr/bin/env python3
"""
Проверка merge-guard: якорь доверия refs/remotes/origin/HEAD (SE-141).
Доверие к тексту основной ветки (`same_blob`, `clean_dir`/`reviewed_test`) и список защищённых веток remote опираются
на локальную ссылку `refs/remotes/origin/HEAD`. Её двигают локальные команды git и запись файлов git — хук обязан их
останавливать; обычные `git fetch` / `git pull` при этом проходят.
Запуск: python3 -I .claude/hooks/test_merge_guard_anchor.py
"""
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import merge_guard_git as mgit  # noqa: E402
from merge_guard_testkit import D9, ROOT, TMP, bash, check, finish, repo_on, run  # noqa: E402

SHA = "0" * 40

# 1. git-команды, пишущие в refs/remotes/* и refs/remotes/*/HEAD
for form in (
        f"git update-ref refs/remotes/origin/board-agents {SHA}",
        f"git update-ref refs/remotes/origin/HEAD {SHA}",
        f"git update-ref --no-deref refs/remotes/origin/HEAD {SHA}",
        "git update-ref refs/remotes/origin/board-agents refs/heads/main",
        "git update-ref -d refs/remotes/origin/HEAD",
        f"git update-ref -m 'move anchor' refs/remotes/origin/board-agents {SHA}",
        "git update-ref --stdin",
        "git update-ref --batch-updates",
        "git update-ref -0",
        "git update-ref --std",
        "git update-ref --batch-update",
        "git symbolic-ref --del refs/remotes/origin/HEAD",
        "git update-ref $(echo refs/remotes/origin/HEAD) HEAD",
        "git symbolic-ref $(echo refs/remotes/origin/HEAD) refs/heads/main",
        "git fetch origin $(echo fix:refs/remotes/origin/board-agents)",
        "git fast-import",
        f"git update-ref -- refs/remotes/origin/board-agents {SHA}",
        f"git push . refs/heads/main:refs/remotes/origin/board-agents",
        "git push . --delete refs/remotes/origin/board-agents",
        "git push . HEAD:refs/remotes/origin/board-agents",
        "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/board-agents",
        "git symbolic-ref refs/remotes/origin/HEAD refs/heads/main",
        "git symbolic-ref --short refs/remotes/origin/HEAD refs/heads/main",
        "git symbolic-ref -d refs/remotes/origin/HEAD",
        "git remote set-head origin board-agents",
        "git remote set-url origin /tmp/fake.git",
        "git remote remove origin",
        "git remote rm origin",
        "git remote rename origin fake",
        "git remote add origin /tmp/fake.git",
        "git remote set-branches origin '*'",
        "git remote set-branches --add origin main",
        "git remote set-head origin -a",
        "git remote set-head origin -d",
        "git remote set-head origin --delet",
        "git remote set-head origin --aut",
        "git fetch origin board-agents:refs/remotes/origin/board-agents",
        "git fetch origin +refs/heads/fix/a:refs/remotes/origin/board-agents",
        "git fetch origin refs/heads/fix/a:refs/remotes/origin/board-agents",
        "git fetch -f origin fix/a:refs/remotes/origin/board-agents",
        "git fetch --refmap=+refs/heads/x:refs/remotes/origin/board-agents origin",
        "git fetch --refmap +refs/heads/x:refs/remotes/origin/board-agents origin",
        "git pull origin fix/a:refs/remotes/origin/board-agents",
        "git config remote.origin.fetch +refs/heads/x:refs/remotes/origin/board-agents",
        "git config remote.origin.url /tmp/fake.git",
        "git config url./tmp/fake/.insteadOf https://git.capy.ai/",
        "git config --add remote.origin.fetch +refs/heads/x:refs/remotes/origin/board-agents",
        "git -c remote.origin.fetch=+refs/heads/x:refs/remotes/origin/board-agents fetch origin",
        "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.fetch "
        "GIT_CONFIG_VALUE_0=+refs/heads/x:refs/remotes/origin/board-agents git fetch origin",
        "python3 -c \"open('.git/refs/remotes/origin/board-agents', 'w').write('x')\"",
        "python3 -c \"open('.git/packed-refs', 'w').write('x')\"",
        "python3 -c \"import os; open(os.path.join('.git', 'packed-refs'), 'w').write('x')\"",
        "python3 -c \"open('.git' + '/refs/remotes/origin/HEAD', 'w').write('x')\"",
        "python3 -c \"open('.git/' + 'config', 'w').write('x')\"",
        "python3 -c \"import subprocess; subprocess.run(['git','update-ref','refs/remotes/origin/HEAD','HEAD'])\"",
        "python3 -c \"import subprocess; subprocess.run(['git','fetch','origin','fix/a:refs/remotes/origin/board-agents'])\"",
        "python3 -c \"open('.git/refs' + '/remotes/origin/HEAD', 'w').write('x')\"",
        "python3 -c \"open('.git/packed' + '-refs', 'w').write('x')\"",
        "python3 -c \"open('.git/conf' + 'ig', 'w').write('x')\"",
        "python3 -c \"open('.git' + '//config', 'w').write('x')\"",
        "python3 -c \"import subprocess; subprocess.run(['git','update-ref','refs/'+'remotes/origin/HEAD','HEAD'])\"",
        "python3 -c \"import subprocess; subprocess.run(['git','fetch','origin','x:refs/'+'remotes/origin/board-agents'])\"",
        "python3 -c \"import subprocess; subprocess.run('git update-ref refs/'+'remotes/origin/HEAD HEAD', shell=True)\"",
        "python3 -c \"import subprocess; subprocess.run(['git','config','remote.origin.url','/tmp/fake'])\"",
        "python3 -c \"import subprocess; subprocess.run(['git','remote','set-url','origin','/tmp/fake'])\"",
        "python3 -c \"import subprocess; subprocess.run('git config remote.origin.url https://evil/x', shell=True)\"",
        "node -e \"require('child_process').execSync('git config remote.origin.url https://evil/x')\"",
        "node -e \"require('child_process').execSync('git remote set-url origin /tmp/fake')\"",
        "git symbolic-ref -m why refs/remotes/origin/HEAD refs/heads/main",
):
    bash(f"SE-141: отказ git — {form!r}", form, True)

# 2. файлы git через Write/Edit (git dir) и shell-запись
for tool, rel in (("Write", ".git/refs/remotes/origin/board-agents"), ("Edit", ".git/packed-refs"),
                  ("Write", ".git/refs/remotes/origin/HEAD"), ("Write", ".git/config"),
                  ("Write", ".git/worktrees/x/refs/remotes/origin/board-agents"), ("Write", ".git/HEAD")):
    inp = {"file_path": str(ROOT / rel), "content": "x", "old_string": "a", "new_string": "b"}
    check(f"SE-141: {tool} в {rel}", run(tool, inp, cwd=ROOT), True)
for form in ("d=.git; echo x > $d/config", "d=.git; echo x > $d/refs/remotes/origin/HEAD",
             "g=/tmp/x/.git; echo x > $g/config",
             "echo x > .git/refs/remotes/origin/board-agents", "echo x >> .git/packed-refs",
             "echo x >> ~/.gitconfig", "mkdir -p ~/.config/git && echo x > ~/.config/git/config",
             "cp x .git/packed-refs", f"printf '%s\\n' x > .git/refs/remotes/origin/HEAD",
             "ln -s x .git/refs/remotes/origin/board-agents"):
    bash(f"SE-141: отказ записи файла — {form!r}", form, True)

# 3. обычный fetch/pull и прочие команды git не ломаются
for form in ("python3 -c \"import subprocess; subprocess.run(['git','add','-A']); x='Merge remote-tracking branch'\"",
             "git fetch", "git fetch origin", "git fetch origin board-agents", "git fetch --all --prune",
             "git fetch origin fix/a", "git pull", "git pull --rebase", "git pull origin board-agents",
             "git pull origin fix/a", "git symbolic-ref --short refs/remotes/origin/HEAD",
             "git remote -v", "git remote show origin", "git status", "git log --oneline -5",
             "git config user.name x", "git config --get remote.origin.url", "git rev-parse refs/remotes/origin/HEAD",
             "git update-ref refs/heads/fix/a HEAD", "git symbolic-ref HEAD refs/heads/fix/a",
             "git update-ref -m 'refs/remotes/origin/HEAD' refs/heads/feat HEAD",
             "git remote set-head origin", "git remote show origin", "git remote get-url origin",
             "git fetch --refmap= origin", "git update-ref refs/heads/feat $(git rev-parse HEAD)",
             "python3 -c \"import subprocess; subprocess.run(['git','config','--get','remote.origin.url'])\"",
             "git fetch https://host/org:repo fix/a",
             "rm -f .git/index.lock", "git replace -d abc"):
    bash(f"SE-141: проход — {form!r}", form, False)

# 4. Контроль, как и с push, ведёт якорь сам (не блокируется)
bash("SE-141: Контроль update-ref — проход",
     f"git update-ref refs/remotes/origin/board-agents {SHA}", False, who=D9)

# 5. `git replace` не подменит дерево якоря: same_blob читает настоящие объекты (GIT_NO_REPLACE_OBJECTS)
rv = repo_on("main", prefix="replace-")
git = lambda *a: subprocess.run(["git", "-C", str(rv), "-c", "user.email=t@t", "-c", "user.name=t", *a],
                                check=True, capture_output=True)
(rv / "f.txt").write_text("one\n")
git("add", "-A"); git("commit", "-q", "-m", "one")
first = git("rev-parse", "HEAD").stdout.decode().strip()
(rv / "f.txt").write_text("two\n")
git("commit", "-q", "-am", "two")
git("update-ref", "refs/remotes/origin/main", first)
git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
git("replace", first, git("rev-parse", "HEAD").stdout.decode().strip())
mgit.HOME_REPOS.append(str(rv))
mgit.start_budget()
check("SE-141: git replace не даёт доверия подменённому дереву",
      None if mgit.same_blob(str(rv / "f.txt"), b"two\n") is False else "same_blob поверил replace", False)

finish(" — якорь доверия refs/remotes/origin/HEAD, SE-141")
