"""
SE-236: опции shell из прошлых вызовов Bash (один shell на сессию харнесса) — консервативный отказ записи по маске,
пока `shopt -u` / `setopt no…` / `unsetopt` их не сняли. Запуск: python3 .claude/hooks/test_merge_guard_shellopts.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import ROOT, bash, check, finish, mg  # noqa: E402

C, SET = "." + "claude", "settings" + ".json"

A = {"sessionId": "se236-aaaa-0000-0000-000000000001", "name": "se236-a", "pid": 1}
B = {"sessionId": "se236-bbbb-0000-0000-000000000002", "name": "se236-b", "pid": 2}
MASK = f"echo x > zz*/{SET}"  # маска в папку, которой нет: без опции — проход


def step(cmd, want, who=A, keep=True):
    bash(cmd, cmd, want, who=who, keep_state=keep)


step("shopt -s nocaseglob", False)
bash(f"SE-236 deny: маска после shopt -s nocaseglob из прошлого вызова: {MASK}", MASK, True, who=A, keep_state=True)
bash("SE-236 allow: в другой сессии опция не включена", MASK, False, who=B, keep_state=False)
step("shopt -u nocaseglob", False)
bash("SE-236 allow: опцию сняли — маска снова как обычно", MASK, False, who=A, keep_state=True)
step("setopt extendedglob", False)
bash("SE-236 deny: zsh extendedglob из прошлого вызова", MASK, True, who=A, keep_state=True)
step("unsetopt extendedglob", False)
bash("SE-236 allow: unsetopt снял опцию", MASK, False, who=A, keep_state=True)
step("setopt nocaseglob", False)
step("setopt nonocaseglob", False)
bash("SE-236 allow: setopt no… снял опцию", MASK, False, who=A, keep_state=True)

mg.shellopts.drop(A["sessionId"])
mg.shellopts.begin(A["sessionId"], mg.HOME_CLAUDE)
check("SE-236: после drop снимок сессии пуст", mg.shellopts.active() or None, False)
mg.shellopts.drop(B["sessionId"])
finish(" — опции shell из прошлых вызовов (SE-236)")
