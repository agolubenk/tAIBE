#!/usr/bin/env python3
"""
Проверка merge-guard: имя из IMPLIED_VAR (BASH_ENV, ENV, MAKEFILES, MAKEFLAGS, GNUMAKEFLAGS, NODE_OPTIONS,
npm_config_*, .SHELLFLAGS, …), заданное невидимо (read, printf -v, mapfile, eval, source, declare -x, `${ИМЯ:=…}`,
zsh `ИМЯ[i,j]=…`), — отказ, если дальше в строке команда его читает (make, bash/sh, node, npm/pnpm/yarn). SE-136, SE-142.
Запуск: python3 -I .claude/hooks/test_merge_guard_implied.py
"""
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import merge_guard_git as mgit  # noqa: E402
from merge_guard_testkit import bash, check, finish, repo_on, run  # noqa: E402

d = repo_on("main", prefix="implied-")


def git(*args):
    subprocess.run(["git", "-C", str(d), "-c", "user.email=t@t", "-c", "user.name=t", *args], check=True,
                   capture_output=True)


(d / "Makefile").write_text("x:\n\techo ok\n")
(d / "e.sh").write_text("printf -v MAKEFLAGS %s -Iinc\n")
git("add", "-A")
git("commit", "-q", "-m", "base")
git("update-ref", "refs/remotes/origin/main", "HEAD")
git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
mgit.HOME_REPOS.append(str(d))

# 1. Каждая форма невидимого задания имени из IMPLIED_VAR → отказ, когда дальше make/bash/node читает имя.
for form in (
        "read MAKEFLAGS <<< '-Iinc'; make x",
        "read -r MAKEFLAGS; make x",
        "read BASH_ENV <<< 'm.sh'; bash -c true",
        "printf -v MAKEFLAGS %s -Iinc; make x",
        "printf -vMAKEFLAGS %s -Iinc; make x",
        "printf -v NODE_OPTIONS %s '--import ./m.js'; node -e 1",
        "printf -v MAKEFLAGS %s -Iinc; export MAKEFLAGS; make x",
        "mapfile -t MAKEFLAGS <<< '-Iinc'; make x",
        "mapfile MAKEFLAGS <<< '-Iinc'; make x",
        "readarray -t MAKEFLAGS <<< '-Iinc'; make x",
        'eval "printf -v MAKEFLAGS %s -Iinc"; make x',
        "source e.sh; make x",
        ". e.sh; make x",
        "declare -x MAKEFLAGS; make x",
        "export MAKEFLAGS; make x",
        "read npm_config_script_shell <<< './m.sh'; npm test",
        "printf -v GNUMAKEFLAGS %s -Iinc; make x",
        "command export MAKEFLAGS; make x",
        "time read MAKEFLAGS <<< '-Iinc'; make x",
        "time printf -v MAKEFLAGS %s -Iinc; make x",
        "X=; read MAKEFLAGS$X <<< '-Iinc'; make x",
        "X=; printf -v MAKEFLAGS$X %s -Iinc; make x",
        "read MAKEFLAGS <<< '-Iinc'; bash -c 'make x'",
        "read MAKEFLAGS <<< '-Iinc'; sh -ce 'make x'",
        "read MAKEFLAGS <<< '-Iinc'; eval make x",

        "printf '%s\\n' '-Iinc' | xargs -I{} sh -c 'export MAKEFLAGS={}; make x'"):
    bash(f"SE-136: отказ — {form!r}", form, True, cwd=d)

why = run("Bash", {"command": "printf -v MAKEFLAGS %s -Iinc; make x"}, cwd=d) or ""
check(f"SE-136: причина называет невидимое имя: {why[:90]!r}",
      why if "IMPLIED_VAR" in why or "невидимо" in why else None, True)

# 2. Без читающей команды, с другим именем или с видимым значением — проход.
for form in (
        "make x",
        "read MAKEFLAGS <<< '-Iinc'; ls",
        "read X; make x",
        "read X; bash -c true",
        "printf -v X %s 1; make x",
        "printf -v X %s 1; node -e 1",
        "MAKEFLAGS=-s make x",
        "read MAKEFLAGS <<< '-Iinc'",
        "printf -v MAKEFLAGS %s -Iinc",
        "export X=1; make x",
        "declare -x X; make x",
        "MAKEFLAGS=-s; export MAKEFLAGS; make x",
        "read makeflags; make x",
        "read -p MAKEFLAGS; make x",
        "printf -- -v MAKEFLAGS %s x; make x",
        "git status"):
    bash(f"SE-136: проход — {form!r}", form, False, cwd=d)

# 3. SE-142: значение имени задано через `${ИМЯ:=…}`/`${ИМЯ=…}` (без слова `ИМЯ=…`) и zsh `ИМЯ[i,j]=…` — невидимо.
for form in (
        ": ${MAKEFLAGS:=-Iinc}; make x",
        ": ${MAKEFLAGS:=-Iinc}; export MAKEFLAGS; make x",
        "export MAKEFLAGS=; : ${MAKEFLAGS:=-Iinc}; make x",
        "MAKEFLAGS=; export MAKEFLAGS; : ${MAKEFLAGS:=-Iinc}; make x",
        ": ${MAKEFLAGS=-Iinc}; make x",
        ": ${MAKEFLAGS[1]:=-Iinc}; make x",
        ": ${BASH_ENV:=m.sh}; bash -c true",
        "export BASH_ENV=; : ${BASH_ENV:=m.sh}; bash -c true",
        ": ${NODE_OPTIONS:='--import ./m.js'}; node -e 1",
        "export NODE_OPTIONS=; : ${NODE_OPTIONS:='--import ./m.js'}; node -e 1",
        'export MAKEFLAGS="-s --"; MAKEFLAGS[6,-1]="include-dir=inc"; make x',
        "export MAKEFLAGS=-s; MAKEFLAGS[6,9]=-Iinc; make x",
        "export MAKEFLAGS=-s; MAKEFLAGS[1]=-Iinc; make x"):
    bash(f"SE-142: отказ — {form!r}", form, True, cwd=d)

for form in (
        "MAKEFLAGS=-s make x",
        "export MAKEFLAGS=-s; make x",
        ": ${MAKEFLAGS:-Iinc}; make x",
        ": ${X:=-Iinc}; make x",
        ": ${BASH_ENV:=m.sh}; ls",
        "MAKEFLAGS=-s; MAKEFLAGS[6,9]=-s"):
    bash(f"SE-142: проход — {form!r}", form, False, cwd=d)

finish(" — имена IMPLIED_VAR, заданные невидимо, SE-136, SE-142")
