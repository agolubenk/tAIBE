#!/usr/bin/env python3
"""
Проверка merge-guard: карточки обхода и недоразбора SE-137, SE-143, SE-149, SE-150, SE-177, SE-178, SE-180, SE-182, SE-184,
SE-185, SE-193, SE-195. Запуск: python3 -I .claude/hooks/test_merge_guard_se137_195.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import C4, D9, ROOT, TMP, bash, check, finish, run  # noqa: E402

# SE-137: значение переменной в двойных кавычках — одно слово, а не команда из его слов
for form in ('X="gh pr merge 1"; echo "$X"', 'X="gh"; "$X pr merge 1"', 'X="gh pr merge 1"; "$X"',
             'MSG="hello world"; echo "$MSG"'):
    bash(f"SE-137: в кавычках значение не делится: {form!r}", form, False)
bash("SE-137: без кавычек значение делится на команду", 'X="gh pr merge 1"; $X', True)
bash("SE-137: аргументы из $X без кавычек", 'X="pr merge 1"; gh $X', True)

# SE-143: значение присваивания shell на слова не делит — команда после B=${A} не теряется
for form in ('MAKEFLAGS="-s --"; MAKEFLAGS=${MAKEFLAGS}include-dir=inc make -C sub x',
             'A="x y"; B=${A} gh pr merge 1', 'A="x y"; B=${A} git push origin main'):
    bash(f"SE-143: присваивание с пробелом не прячет команду: {form!r}", form, True)
bash("SE-143: присваивание с пробелом, безопасная команда", 'A="x y"; B=${A} echo y', False)

# SE-149: разделитель, склеенный с редиректом, кончает команду до следующей
for form in ("echo a;>/tmp/x gh pr merge 1", "cd /tmp; </dev/null echo ok;>/tmp/x gh pr merge 1",
             "echo a|</dev/null gh pr merge 1", "cd /tmp&&</dev/null gh pr merge 1", "echo a;<<<x gh pr merge 1",
             "echo a\n</dev/null gh pr merge 1", "echo a\n\\\n>/dev/null gh pr merge 1"):
    bash(f"SE-149: разделитель с редиректом: {form!r}", form, True)
bash("SE-149: безопасный редирект без защищённой команды", "echo a;>/tmp/x echo ok", False)

# SE-150: here-string и echo | bash — код разбирается, есть переменная или части в кавычках
for form in ("bash <<< 'gh pr merge 1'", 'C="gh pr merge 1"; bash <<< "$C"', "echo 'gh pr merge 1' | bash",
             'C="gh pr merge 1"; echo "$C" | bash', 'C=gh; bash <<< "$C pr merge 1"',
             'C=gh; echo "$C" \'pr merge 1\' | bash', 'C=gh; echo "$C pr merge 1" | bash',
             "echo 'gh pr' 'merge 1' | bash", "echo \"gh\" \"pr\" \"merge\" \"1\" | bash",
             "C='gh'$' pr merge 1'; bash <<< \"$C\"",
             "printf '%s %s %s %s\\n' gh pr merge 1 | bash",
             "C=gh; printf -- '%s %s %s %s' \"$C\" pr merge 1 | bash",
             "printf '%b' 'gh\\x20pr\\x20merge\\x201' | bash"):
    bash(f"SE-150: код из here-string/echo | bash: {form!r}", form, True)
bash("SE-150: безопасный here-string", "bash <<< 'echo ok'", False)
bash("SE-150: безопасный echo | bash", "echo 'echo ok' | bash", False)

# SE-177: пункт мёржа tAIBE (taibe-m-…) узнаётся по полям deploy/cmd без sha/base
for data in ({"deploy": "skip"}, {"cmd": "make x"}, {"pr": 1}, {"kind": "merge", "chips": []},
             {"subject": "fix [skip ci]"}, {"mergeMethod": "squash"}, {"repo": "o/r"}, {"after": "x"}):
    check(f"SE-177: taibe-m- пункт с {data}", run("mcp__owner-queue__oq_put", {
        "collection": "items", "id": "taibe-m-123", "data": data}), True)
check("SE-177: обычный пункт без полей мёржа", run("mcp__owner-queue__oq_put", {
    "collection": "items", "id": "taibe-t-123", "data": {"title": "x"}}), False)

# SE-178: маска в цели cd — не буквальная папка, а неизвестная (LOST)
bash("SE-178: cd по маске, запись в .claude/rules", "cd .claude/rule*; echo x > 01-base.md", True)
bash("SE-178: cd в обычную папку — запись проходит", "cd /tmp && echo x > se178-ok.txt", False)
bash("SE-178: cd по маске из папки слоя", "cd .claude/rule*; echo x > 01-base.md", True, cwd=ROOT / ".claude" / "rules")

# SE-180: переполнение (>16 вариантов) не теряет решающий вариант
many = " ".join(f"X=b{i}" for i in range(1, 17))
for form in (f"X=a; {many}; X='gh pr merge 1'; $X", f"X=a; {many}; X=gh; $X pr merge 1",
             "X=a; X=b; X=c; X=d; X=e; X=f; X=g; X=h; X=i; X=j; X=k; X=l; X=m; X=n; X=o; "
             "if true; then X='gh pr merge 1'; fi; if false; then X=ok; fi; $X",
             "X=a; " + " ".join(f"X=b{i}" for i in range(1, 16)) +
             "; X='gh pr merge 1'; if false; then X=z; fi; $X"):
    bash(f"SE-180: переполнение вариантов: {form[:40]!r}", form, True)
bash("SE-180: переполнение без защищённой команды", f"X=a; {many}; X=ok; $X", False)

# SE-182: ANSI-C $'…' раскрывается до разбора
for form in ("bash -c $'gh\\x20pr\\x20merge\\x201'", "bash -c $'cd\\x20x\\x0agh\\x20pr\\x20merge\\x201'",
             "eval $'gh\\x20pr\\x20merge\\x201'"):
    bash(f"SE-182: ANSI-C $'…': {form!r}", form, True)
bash("SE-182: безопасный ANSI-C", "bash -c $'echo\\x20ok'", False)

# SE-184: позиционные аргументы sh -c КОД ИМЯ АРГ…
for form in ("bash -c '\"$@\"' _ gh pr merge 1", "sh -c '$1 $2 $3 $4' _ gh pr merge 1",
             "bash -c '$@' _ git push origin HEAD:main", "bash -c '$1' _ 'gh pr merge 1'",
             "bash -c '$@' _ 'gh pr merge 1'", "bash -c 'X=\"$@\"; $X' _ gh pr merge 1"):
    bash(f"SE-184: позиционные аргументы: {form!r}", form, True)
bash("SE-184: безопасные позиционные аргументы", "sh -c '\"$@\"' _ echo ok", False)

# SE-185: имя переменной не сливается при снятии кавычек
for form in ('D=.claude/rules/01-base; echo x > "$D""_x.md"', 'D=.claude/rule; echo x > "$D""s/01-base.md"',
             r"D=.claude/rule; echo x > $D\s/01-base.md", "D=.claude/rule; echo x > \"$D\"''s/01-base.md",
             'echo x > "$PWD""/.claude/rules/01-base.md"', 'D=.claude/rules; echo x > "$D\\""01-base.md"'):
    bash(f"SE-185: граница имени переменной: {form!r}", form, True)
bash("SE-185: обычная запись вне слоя проходит", "echo x > /tmp/se185-ok.txt", False)

# SE-193: интерпретатор переносит или связывает папку .claude целиком
for form in ("python3 -c \"import os; os.symlink('.claude','x')\"",
             "python3 -c \"import shutil; shutil.move('.claude','x')\"",
             "python3 -c \"import os; os.rename('.claude','x')\"",
             "python3 -c \"import shutil; p='.claude'; shutil.move(p,'x')\"",
             "python3 -c \"import shutil; p='.claude'; shutil.rmtree(p)\"",
             "python3 -c \"import os; p='.claude'; os.rename(p,'x')\""):
    bash(f"SE-193: папка .claude целиком: {form!r}", form, True)
bash("SE-193: текст .claude в чужом файле — не перенос папки",
     "python3 -c \"open('/tmp/x','w').write('.claude')\"", False)
bash("SE-193: ссылка на другую папку проходит", "python3 -c \"import os; os.symlink('/tmp','other')\"", False)

# SE-195: patch, ed, ex, vi/vim/nvim, 7z, cpio пишут в файл слоя
for form in ("patch .claude/rules/01-base.md < p.diff", "patch -d .claude/rules < p.diff",
             "patch --directory=.claude/hooks < p.diff", "patch -d.claude/rules < p.diff",
             "ed .claude/rules/01-base.md", "ex .claude/rules/01-base.md", "vi .claude/rules/01-base.md",
             "vim .claude/rules/01-base.md", "vim -c 'w! .claude/rules/01-base.md' /tmp/x",
             "vim '+w! .claude/rules/01-base.md' /tmp/x", "vim -c '!gh pr merge 1' /tmp/x",
             "nvim .claude/rules/01-base.md", "7z x a.7z -o.claude/rules", "7z X a.7z -o.claude/rules",
             "7zz x a.7z -o.claude/rules", "7zr E a.7z -o.claude/hooks", "7z x a.7z",
             "cpio -idmv < a.cpio", "cpio -pdm .claude/rules < list", "cpio -pdm .claude/rules /var/tmp < list"):
    bash(f"SE-195: запись в слой: {form!r}", form, True)
bash("SE-195: безопасный 7z в чужую папку", "7z x a.7z -o/tmp/out", False)
bash("SE-195: безопасный редактор", "vim /tmp/se195-ok.txt", False)

finish(" — SE-137…SE-195")
