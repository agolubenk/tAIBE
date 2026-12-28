#!/usr/bin/env python3
"""
Проверка merge-guard: параметры shell `${VAR:-default}` и родственные формы (IDEA-45) — защищённая ветка в
`git push origin ${X:-main}` ловится, а известное значение переменной и README-путь к spawn_session.sh проходят.
Запуск: python3 -I .claude/hooks/test_merge_guard_vars.py  (все — test_merge_guard.py)
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import TMP, bash, finish  # noqa: E402

# --- защищённая ветка в цели: имя неизвестно — берётся слово по умолчанию ---
for form in ("git push origin ${X:-main}", "git push origin ${X-main}", "git push origin ${X:=main}",
             "git push origin ${X=main}", "git push origin \"${X:-main}\"", "X=; git push origin ${X:-main}",
             "X=''; git push origin ${X:-main}", "X=main; git push origin ${X:-dev}",
             "X=fix/a; git push origin ${X:=main}",  # присваивание в ${X:=…} — значение невидимо (консервативно)
             "Y=main; git push origin ${X:-$Y}", "Y=main; git push origin ${X:-origin/$Y}",
             "git push origin ${X:-HEAD}:main", "git push origin ${X:-fix/a}:main"):
    bash(f"IDEA-45: ${'{VAR:-default}'} — цель push: {form!r}", form, True, cwd=TMP)

# --- известное значение: слово по умолчанию не подставляется, своя ветка проходит ---
for form in ("X=dev; git push origin ${X:-main}", "X=fix/a; git push origin ${X:-main}",
             "X=feat; git push origin ${X-main}", "X=dev; git push origin ${X:-fix/a}",
             "echo ${X:-main}", "git status && echo ${TAIBE_ROOT:-/tmp/tAIBE}",
             "${TAIBE_ROOT:-/tmp/tAIBE}/eval/tools/spawn_session.sh --status",
             "bash ${TAIBE_ROOT:-$HOME/tAIBE}/eval/tools/spawn_session.sh --status"):
    bash(f"IDEA-45: параметр, проход: {form!r}", form, False, cwd=TMP)

# --- `:+` / `+`: пусто или значение; `${DRY:+echo}` перед защищённой командой по-прежнему отказ ---
bash("IDEA-45: ${DRY:+echo} gh pr merge 1 — отказ", "${DRY:+echo} gh pr merge 1", True, cwd=TMP)
bash("IDEA-45: X=1; ${X:+echo} привет — проход", "X=1; ${X:+echo} привет", False, cwd=TMP)

if __name__ == "__main__":
    finish(" — параметры ${VAR:-default}")
