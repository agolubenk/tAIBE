#!/usr/bin/env python3
"""TB-120: линия сессии для merge-guard читается в защищённой папке хуков, код линии в основной папке защищён.

Хук не исполняет eval/tools/lineage.py основной папки (свой ридер merge_guard_line), паритет с lineage проверяется
на фикстурах, правка eval/tools/lineage*.py в основном корне отклоняется, копия в worktree — проходит, а top-level
импорты lineage.py не выходят из защищённого шаблона. Run: python3 .claude/hooks/test_merge_guard_line.py
"""
import ast
import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from merge_guard_testkit import ROOT, bash, check, checked, failures, finish, run  # noqa: E402
import merge_guard_line as GL  # noqa: E402
from merge_guard_mcp import own_line  # noqa: E402

REPO = HERE.parents[1]
SID = "0b3c2d1e-0000-4000-8000-000000000001"
MINE, OTHER = "r.a1.b2", "r.zz9"
TAG = " Линия: {} (поколение {}) — метка session на карточках и в очереди."
ROLE = "Сборка Т3, ключ реестра boards, роль 6. Пусковой файл: /p/6-boards.md — прочитай его первым." + TAG
HEIR = "Сборка Т3, ключ реестра backend, роль 4, наследник. Handoff: /h/H.md — прочитай его первым." + TAG
BARE = "Наследник сессии. Handoff: /h/H.md — прочитай его первым." + TAG


def user(content, meta=False):
    row = {"type": "user", "message": {"role": "user", "content": content}}
    if meta:
        row["isMeta"] = True
    return row


def same(label, cond):
    checked[0] += 1
    if not cond:
        failures.append(f"{label}: не выполнено")


def load_lineage():
    spec = importlib.util.spec_from_file_location("lineage_under_test", REPO / "eval" / "tools" / "lineage.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def project_with(tmp, rows, raw=b""):
    proj = Path(tmp) / "-x"
    proj.mkdir(parents=True, exist_ok=True)
    text = "\n".join(json.dumps(r, ensure_ascii=False) for r in rows)
    path = proj / f"{SID}.jsonl"
    path.write_bytes(raw + text.encode("utf-8"))
    return path


with tempfile.TemporaryDirectory() as tmp:
    L = load_lineage()
    for attr in ("SPAWN_HEAD_RE", "LINE_ARG_RE"):
        same(f"паритет шаблона {attr}", getattr(GL, attr).pattern == getattr(L, attr).pattern)
    same("паритет потолка PROMPT_MAX_BYTES", GL.PROMPT_MAX_BYTES == L.PROMPT_MAX_BYTES)
    same("паритет потолка TRANSCRIPT_MAX_BYTES", GL.TRANSCRIPT_MAX_BYTES == L.TRANSCRIPT_MAX_BYTES)

    cases = {
        "роль": [user(ROLE.format(MINE, 2))],
        "наследник": [user(HEIR.format(MINE, 2))],
        "голый наследник": [user(BARE.format(MINE, 2))],
        "поколение 3": [user(ROLE.format(MINE, 3))],
        "цитата чужой линии": [user("Продолжай по handoff.\n> " + ROLE.format(OTHER, 7))],
        "заголовок spawn не в первой строке": [user("Привет\n" + HEIR.format(OTHER, 3))],
        "isMeta пропущен": [user(ROLE.format(OTHER, 1), meta=True), user(ROLE.format(MINE, 4))],
        "две линии в первом промпте": [user(ROLE.format(MINE, 2) + " " + ROLE.format(OTHER, 3))],
        "первый промпт без заголовка spawn": [user("x" * 3), user(ROLE.format(MINE, 5))],
        "строка не по-русски": [user("Привет, начнём работу")],
        "пустой файл": [],
    }
    for label, rows in cases.items():
        path = project_with(tmp, rows)
        got, want = GL.first_prompt_line(path), L.first_prompt_line(path)
        same(f"паритет first_prompt_line: {label} ({got!r} == {want!r})", got == want)

    big = json.dumps(user(ROLE.format(MINE, 2) + " " + "x" * (GL.PROMPT_MAX_BYTES + 10)), ensure_ascii=False).encode()
    path = project_with(tmp, [], raw=big + b"\n")
    same("строка больше потолка — None", GL.first_prompt_line(path) is None and L.first_prompt_line(path) is None)

    with tempfile.TemporaryDirectory() as tmp2:
        proj = Path(tmp2) / "-y"
        proj.mkdir()
        path = proj / f"{SID}.jsonl"
        path.write_text(json.dumps(user(ROLE.format(MINE, 2)), ensure_ascii=False), "utf-8")
        os.environ["CLAUDE_PROJECTS_DIR"] = tmp2
        empty = Path(tmp2) / "empty"
        empty.mkdir()
        import merge_guard_identity as ident
        old_root = ident.MAIN_ROOT
        ident.MAIN_ROOT = empty
        try:
            same("ридер самодостаточен: own_line без eval/tools читает линию", own_line(SID) == MINE)
            same("не-id даёт None", own_line("не-id") is None)
        finally:
            ident.MAIN_ROOT = old_root
            os.environ.pop("CLAUDE_PROJECTS_DIR", None)
        oversize_other = json.dumps({"type": "assistant", "message": "y" * (GL.PROMPT_MAX_BYTES + 10)}).encode()
        path.write_bytes(oversize_other + b"\n" + json.dumps(user(ROLE.format(MINE, 2)), ensure_ascii=False).encode() + b"\n")
        same("длинная не-user строка больше потолка — None", GL.first_prompt_line(path) is None)

    for rel, want in (("eval/tools/lineage.py", True), ("eval/tools/lineage_prompt.py", True),
                      ("eval/tools/lineage_auto.py", True), ("eval/tools/other.py", False),
                      ("eval/tools/lineage.txt", False), ("eval/tools/sub/lineage.py", False)):
        check(f"Edit {rel}", run("Edit", {"file_path": str(ROOT / rel)}), want)
    bash("Write lineage.py основной папки", "echo x > eval/tools/lineage.py", True)
    bash("запись lineage_*.py основной папки", "echo x > eval/tools/lineage_prompt.py", True)
    bash("python пишет lineage.py", "python3 -c \"open('eval/tools/lineage.py','w').write('x')\"", True)
    bash("python склеивает путь lineage.py", "python3 -c \"open('eval/tools/'+'lineage.py','w').write('x')\"", True)
    bash("os.path.join lineage.py", "python3 -c \"import os; open(os.path.join('eval','tools','lineage.py'),'w').write('x')\"", True)
    bash("правка lineage.py в worktree проходит", "echo x > worktrees/fix/y/eval/tools/lineage.py", False)
    bash("запись соседнего файла eval/tools проходит", "echo x > eval/tools/other.py", False)
    bash("чтение lineage.py проходит", "cat eval/tools/lineage.py", False)

    tools = REPO / "eval" / "tools"
    tree = ast.parse((tools / "lineage.py").read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names = [a.name.split(".")[0] for a in node.names]
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names = [node.module.split(".")[0]]
        else:
            continue
        for name in names:
            mod = tools / f"{name}.py"
            if mod.exists() and not name.startswith("test_"):
                same(f"замыкание: top-level импорт lineage.py {name} защищён",
                     GL.lineage_path("/main", f"/main/eval/tools/{mod.name}"))

finish(" (TB-120)")
