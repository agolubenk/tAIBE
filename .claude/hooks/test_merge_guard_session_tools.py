#!/usr/bin/env python3
"""
Проверка merge-guard: служебные инструменты линии из eval/tools (OPS-143) — агент роли запускает наследника
(spawn_session.sh) и пишет квитанцию приёма (lineage.py ack), хотя в их тексте есть защищённые для хука действия.
Доверие — только прямому запуску файла из чистого дерева eval/tools основной ветки origin; изменённый файл, чужая
форма запуска и мёрж в той же команде — отказ.
Запуск: python3 -I .claude/hooks/test_merge_guard_session_tools.py
"""
import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import TMP, bash, check, finish, repo_on  # noqa: E402
import merge_guard_git  # noqa: E402
import merge_guard_identity as identity  # noqa: E402

CONF = TMP / "session-tools-conf"
(CONF / ".claude").mkdir(parents=True)
(CONF / ".claude" / "merge-guard.json").write_text(json.dumps({"control": [], "protected": ["board-agents"]}))
identity.MAIN_ROOT = CONF  # защита board-agents из своего списка, а не из основной папки машины

SPAWN = ('#!/bin/bash\n'
         '# образец: в тексте защищённые для хука действия\n'
         'git update-ref refs/remotes/origin/main HEAD\n'
         'gh pr merge 1\n'
         'tmux new-window claude\n')
LINEAGE = ('#!/usr/bin/env python3\n'
           'import os\n'
           'os.system("gh pr merge 1")\n'
           '# git rev-list --count HEAD --not --remotes\n'
           'open(".claude/merge-guard.local.json", "a")\n')
OTHER = '#!/bin/bash\ngh pr merge 9\n'


def expect(label, ok):
    check(label, None if ok else "не так", False)


def git(d, *args):
    subprocess.run(["git", "-C", str(d), "-c", "user.email=t@t", "-c", "user.name=t", *args], check=True,
                   capture_output=True)


def tools_repo(prefix, origin=True):
    """Репозиторий с инструментами линии в eval/tools на основной ветке origin, в HOME_REPOS хука."""
    d = repo_on("main", prefix=prefix)
    files = ((".claude/hooks/merge_guard_helper.py", "X = 1\n"),
             (".claude/scripts/dams_common.py", "Y = 1\n"),
             ("eval/tools/spawn_session.sh", SPAWN), ("eval/tools/spawn_lib.sh", "# lib\n"),
             ("eval/tools/lineage.py", LINEAGE), ("eval/tools/lineage_retire.py", "R = 1\n"),
             ("eval/tools/other.sh", OTHER))
    for name, text in files:
        (d / name).parent.mkdir(parents=True, exist_ok=True)
        (d / name).write_text(text)
    git(d, "add", "-A")
    git(d, "commit", "-q", "-m", "layer")
    if origin:
        git(d, "update-ref", "refs/remotes/origin/main", "HEAD")
        git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    merge_guard_git.HOME_REPOS.append(str(d))
    return d


merge_guard_git.HOME_REPOS = []
ok = tools_repo("session-tools-ok-")

for form in ("bash eval/tools/spawn_session.sh --help",
             "bash eval/tools/spawn_session.sh --handoff H.md --role backend",
             f"bash {ok}/eval/tools/spawn_session.sh --launch --role coord --dry-run",
             "./eval/tools/spawn_session.sh --handoff H.md --role backend",
             "python3 -I eval/tools/lineage.py ack",
             "python3 eval/tools/lineage.py retire --child L --guard .",
             "python3 -I -B eval/tools/lineage.py ack"):
    bash(f"агент роли (не Контроль), проход: {form!r}", form, False, cwd=ok)

for form in ("bash eval/tools/spawn_session.sh --handoff H.md; gh pr merge 1",
             "python3 -I eval/tools/lineage.py ack; git push origin board-agents",
             "echo x > eval/tools/lineage.py; python3 -I eval/tools/lineage.py ack",
             "echo x > eval/tools/spawn_session.sh; bash eval/tools/spawn_session.sh --handoff H.md",
             "bash eval/tools/other.sh",
             "source eval/tools/spawn_session.sh",
             "python3 -W ignore eval/tools/lineage.py ack",
             "python3 < eval/tools/lineage.py",
             "cat eval/tools/lineage.py | python3 -I ack",
             "bash -x eval/tools/spawn_session.sh --handoff H.md"):
    bash(f"отказ: {form!r}", form, True, cwd=ok)

dirty = tools_repo("session-tools-dirty-")
(dirty / "eval" / "tools" / "lineage.py").write_text(LINEAGE + "# правка\n")
bash("изменён lineage.py — не дерево ветки origin: отказ", "python3 -I eval/tools/lineage.py ack", True, cwd=dirty)

extra = tools_repo("session-tools-extra-")
(extra / "eval" / "tools" / "new.py").write_text("N = 1\n")
bash("лишний файл в eval/tools: отказ", "bash eval/tools/spawn_session.sh --handoff H.md", True, cwd=extra)

no_origin = tools_repo("session-tools-no-origin-", origin=False)
bash("нет origin/HEAD: отказ", "bash eval/tools/spawn_session.sh --handoff H.md", True, cwd=no_origin)

link_repo = tools_repo("session-tools-link-")
tools, copy = link_repo / "eval" / "tools", link_repo / "eval" / "copy"
tools.rename(copy)
tools.symlink_to(copy)
bash("eval/tools — ссылка: отказ", "python3 -I eval/tools/lineage.py ack", True, cwd=link_repo)

# Формы запуска без хука: reviewed_session_tool целиком.
rst = getattr(merge_guard_git, "reviewed_session_tool", None)
expect("есть merge_guard_git.reviewed_session_tool (OPS-143)", rst is not None)
if rst:
    t = os.path.realpath(ok / "eval" / "tools")
    spawn, lineage = t + "/spawn_session.sh", t + "/lineage.py"
    for a, path, want in (
            (["bash", "eval/tools/spawn_session.sh", "--handoff", "H.md"], spawn, True),
            (["sh", "eval/tools/spawn_session.sh"], spawn, True),
            (["spawn_session.sh", "--help"], spawn, True),
            (["python3", "-I", "eval/tools/lineage.py", "ack"], lineage, True),
            (["python3", "eval/tools/lineage.py", "retire", "--child", "L"], lineage, True),
            (["zsh", "eval/tools/spawn_session.sh"], spawn, False),
            (["source", "eval/tools/spawn_session.sh"], spawn, False),
            (["bash", "eval/tools/other.sh"], t + "/other.sh", False),
            (["python3", "-I", "eval/tools/lineage_retire.py"], t + "/lineage_retire.py", False),
            (["/usr/bin/python3", "eval/tools/lineage.py", "ack"], lineage, False),
            (["python3", "eval/tools/lineage.py", "ack"], spawn, False)):
        expect(f"reviewed_session_tool {a} → {want}", rst(path, a, str(ok)) is want)
    for written, want in (({"out.txt"}, True), ({"lineage.py"}, False), ({"/"}, False),
                          ({"eval"}, False), ({"x.py"}, False)):
        expect(f"reviewed_session_tool: запись {written} → {want}",
               rst(lineage, ["python3", "-I", "eval/tools/lineage.py", "ack"], str(ok), written) is want)

finish(" — инструменты линии, OPS-143")
