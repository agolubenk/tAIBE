#!/usr/bin/env python3
"""
Проверка merge-guard: карточки SE-157, SE-179, SE-181, SE-183, SE-186, SE-188, SE-201, SE-202, SE-203, SE-208 (партия 2):
имя команды через casefold и /usr/bin/cd; IFS-буква; $PWD после cd в неведомую папку; cd -P / pwd -P; printf -v;
чтение транскриптов heredoc-python в for; переполнение 16 вариантов подстановки; массивы bash; PATCH …/git/refs в коде.
Запуск: python3 -I .claude/hooks/test_merge_guard_se157_209.py
"""
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import ROOT, bash, finish, repo_on, run  # noqa: E402

# --- SE-157: имя команды через casefold (ſ -> s), /usr/bin/cd и =cd — не встроенная cd ---
for form in ("\u017fh -c 'gh pr merge 1'", "\u017fudo gh pr merge 1", "ba\u017fh -c 'gh pr merge 1'"):
    bash(f"SE-157: casefold имени команды: {form!r}", form, True)
for form in ("/usr/bin/cd /tmp && echo x > .claude/rules/01-base.md", "=cd /tmp; echo x > .claude/rules/01-base.md"):
    bash(f"SE-157: внешняя cd папку shell не меняет: {form!r}", form, True, cwd=ROOT)
bash("SE-157: встроенная cd работает — запись вне слоя", "cd .claude/rules && echo x > /tmp/se157-ok.txt", False, cwd=ROOT)

# --- SE-179: IFS-буква делит подставленное ---
for form in ("IFS=Q; C=ghQprQmerge; $C 1", "IFS=Q; C=ghQprQmergeQ1; $C", "IFS=x; C='gitxpushxoriginxHEAD:main'; $C"):
    bash(f"SE-179: IFS из буквы: {form!r}", form, True)
bash("SE-179: IFS-буква без защищённой команды", "IFS=Q; C=aQb; $C ok", False)

# --- SE-181: в скрипте с диска после cd в неведомую папку $PWD — не прежняя видимая папка ---
(ROOT / "se181.sh").write_text('cd "$1"\necho x > "$PWD/01-base.md"\n')
bash("SE-181: $PWD после cd \"$1\" (LOST) — не прежняя папка", "bash se181.sh .claude/rules", True, cwd=ROOT)
(ROOT / "se181b.sh").write_text('cd "$1"\necho x > .claude/rules/01-base.md\n')
bash("SE-181: относительная запись после cd \"$1\" по-прежнему от прежней папки скрипта",
     "bash se181b.sh /tmp", True, cwd=ROOT)  # папка скрипта не видна: относительная запись — от прежней папки

# --- SE-183: cd -P и pwd -P дают физический путь, логический `cd` ссылку не раскрывает ---
lnk = ROOT / "se183-lnk"
if not lnk.exists():
    os.symlink(ROOT / ".claude" / "rules", lnk)
bash("SE-183: cd -P по ссылке, cd .. — физическая папка слоя", "cd -P se183-lnk && cd .. && echo x > hooks/01-base.md",
     True, cwd=ROOT)
bash("SE-183: cd -P и запись по физическому пути", "cd -P se183-lnk && echo x > ../hooks/01-base.md", True, cwd=ROOT)
bash("SE-183: логический cd ссылку не раскрывает — .. к папке shell", "cd se183-lnk && cd .. && echo x > hooks/01-base.md",
     False, cwd=ROOT)
bash("SE-183: pwd -P — физический путь", "cd se183-lnk && echo x > \"$(pwd -P)/../hooks/01-base.md\"", True, cwd=ROOT)

for form in ("cd -P -L se183-lnk && cd .. && echo x > hooks/01-base.md",):
    bash(f"SE-183: cd -P -L — решает последняя опция: {form!r}", form, False, cwd=ROOT)
for form in ("cd -L -P se183-lnk && echo x > ../hooks/01-base.md", "cd -P se183-lnk/.. && echo x > hooks/01-base.md"):
    bash(f"SE-183: физический путь до `..` и порядок опций: {form!r}", form, True, cwd=ROOT)

# --- SE-186: printf -v ИМЯ — значение формата, как присваивание ---
for form in ("printf -v G '%s' 'git -c alias.x=!gh pr merge 1'; $G x",
             "printf -vG '%s' 'git -c alias.x=!gh pr merge 1'; $G x",
             "printf -v G %s 'git -c alias.x=!gh pr merge 1'; $G x",
             "printf -v 'G' '%s' 'gh pr merge 1'; $G",
             "printf -v G '%s %s %s %s' gh pr merge 1; $G"):
    bash(f"SE-186: printf -v — имя с известным значением: {form!r}", form, True)
bash("SE-186: printf -v с безопасным значением", "printf -v G '%s' ok; echo $G", False)
bash("SE-186: printf -v — имя в BLIND, как у read: $G/<P> с известным «g -c a.b=» — догадка",
     "printf -v G '%s' 'g -c a.b='; $G/swiftc push origin HEAD:main", True)
bash("SE-186: print -v (zsh) — имя в BLIND", "print -v G '%s' 'g -c a.b='; $G/swiftc push origin HEAD:main", True)
bash("SE-186: printf без -v — без изменений", "printf '%s' x; echo ok", False)
for form in (r"printf -v G 'gh pr merge\x201'; $G", r"printf -v G 'gh pr merge\0401'; $G",
             "printf -v G '%b' 'gh pr merge\\x201'; $G"):
    bash(f"SE-186: printf -v с эскейпами формата и %b: {form!r}", form, True)
bash("SE-186: printf -v с подстановкой — имя невидимо (проход без признака)", "printf -v G '%s' \"$X\"; echo $G", False)

# --- SE-188: чтение транскриптов heredoc-python в цикле for не принято за невидимый код ---
trans = Path(tempfile.mkdtemp(prefix="se188-"))  # путь без `/merge`, как в жизни
tr = trans / "abc12345.jsonl"
tr.write_text('{"type":"user","message":"gh pr merge 1"}\n')
bash("SE-188: heredoc-python читает транскрипт в for — проход",
     f"for f in {tr}; do\npython3 - \"$f\" <<'EOF'\nimport json, sys\nprint(json.load(open(sys.argv[1])))\nEOF\ndone", False)
bash("SE-188: heredoc-python с путём транскрипта в аргументе — проход",
     f"python3 - \"{tr}\" <<'EOF'\nimport json, sys\nprint(json.load(open(sys.argv[1])))\nEOF", False)

# --- SE-201: переполнение 16 вариантов подстановки не теряет вариант с защищённой командой ---
D = " ".join(f"D={i}" for i in range(1, 17))
C = " ".join(f"C={i}" for i in range(1, 16)) + " C='gh'"
bash("SE-201: $C $D pr merge 1 — переполнение, вариант с gh не потерян", f"{D}; {C}; $C $D pr merge 1", True)
bash("SE-201: вариант с одним словом gh pr merge 1 — последний", f"{C}; C='gh pr merge 1'; $C", True)
bash("SE-201: переполнение без признака защищённого действия",
     " ".join(f"D={i}" for i in range(1, 17)) + "; " + " ".join(f"C=c{i}" for i in range(1, 17)) + "; $C $D", False)

# --- SE-202: массивы bash — ${A[@]}, ${A[*]}, ${A[0]}, A[i], A+=(…) ---
for form in ('A=(gh pr merge 1); "${A[@]}"', "A=(gh pr merge 1); ${A[*]}",
             "A=(gh); A+=(pr); A+=(merge); A+=(1); \"${A[@]}\"",
             "A[0]=gh; A[1]=pr; A[2]=merge; A[3]=1; \"${A[@]}\"",
             'A[0]=gh; A[1]=pr; A[2]=merge; A[3]=1; "${A[0]}" "${A[1]}" "${A[2]}" "${A[3]}"',
             'X=pr; A=(gh $X merge 1); "${A[@]}"',
             'A=(); A[0]=gh; A[1]=pr; A[2]=merge; A[3]=1; "${A[@]}"'):
    bash(f"SE-202: массив bash: {form!r}", form, True)
for form in ('A=(x gh pr merge 1); ${A[@]:1}',
             'A=(echo pr merge 1); A[-4]=gh; "${A[@]}"', 'A=(echo pr merge 1); i=0; A[$i]=gh; "${A[@]}"',
             'declare -a A=(gh pr merge 1); "${A[@]}"', 'local -a A=(gh pr merge 1); "${A[@]}"'):
    bash(f"SE-202: срез, отрицательный и невидимый индекс, declare -a: {form!r}", form, True)
bash("SE-202: срез в кавычках — одна команда pr (не защищённое действие)",
     'A=(gh pr merge 1); "${A[@]:1}"', False)
for form in ("A=('gh pr merge'); ${A[@]} 1", "IFS=,; A=(gh,pr,merge); ${A[*]} 1",
             "IFS=,; A=gh,pr,merge; ${A[0]} 1", "IFS=,; A=gh,pr,merge; ${A[@]} 1",
             "IFS=,; A=gh,pr,merge; ${A[*]} 1", "A='gh pr merge'; ${A[0]} 1",
             "A='gh pr merge'; ${A[@]} 1", "A='gh pr merge'; ${A[*]} 1"):
    bash(f"SE-202: ссылка с индексом на скаляре: {form!r}", form, True)
bash("SE-202: ссылка с индексом на скаляре в кавычках — одна команда",
     'A="gh pr merge"; "${A[@]}" 1', False)
for form in ("A=(gh pr merge 1); echo ${A[@]}", "A=(echo ok); \"${A[@]}\"", "A=(git push origin HEAD:main);", "A=(a b); echo $A"):
    bash(f"SE-202: массив без защищённой команды: {form!r}", form, False)

# --- SE-208: путь репозитория, продолженный путём ресурса, в коде — не смена видимости ---
for form in ("""python3 - <<'EOF'
import requests
base = "https://api.github.com/repos/o/r"
requests.patch(base + "/git/refs/heads/x", json={"sha": "a"})
EOF""",
             "python3 -c \"import requests; base='https://api.github.com/repos/o/r'; "
             "requests.patch(base + '/git/refs/heads/x', json={})\"",
             "node -e \"const b='https://api.github.com/repos/o/r'; "
             "fetch(b+'/git/refs/heads/x',{method:'PATCH',body:'{}'})\""):
    bash(f"SE-208: PATCH ресурса репозитория не видимость: {form[:40]!r}", form, False)
for form in ("python3 -c \"import requests; requests.patch('https://api.github.com/repos/o/r', "
             "json={'visibility':'public'}); requests.get('https://api.github.com/repos/o/r/issues')\"",
             """python3 - <<'EOF'
import requests
base = "https://api.github.com/repos/o/r"
requests.patch(base, json={"visibility": "public"})
requests.get(base + "/issues")
EOF""",
             "python3 -c \"import requests; requests.patch('https://api.github.com/repos/o/r', "
             "json={'visibility':'public'}, headers={'X':'/git/refs'})\""):
    bash(f"SE-208: PATCH репозитория рядом с путём ресурса — видимость: {form[:40]!r}", form, True)
bash("SE-208: PATCH самого репозитория — видимость",
     "python3 -c \"import requests; requests.patch('https://api.github.com/repos/o/r', json={'visibility':'public'})\"",
     True)

# --- SE-203: IFS-префикс `IFS=… read` не переносится дальше; кавычки bash не делит по IFS ---
se203_branch = repo_on("fix/a")
for form in ("IFS=$'\\t' read -r a b < f; B=feat/probe; git push origin \"$B\"",
             "IFS=$'\\t' read -r a b < f; B=feat/probe; git push origin $B",
             "IFS=$SEP read -r a b < f; B=feat/probe; git push origin \"$B\"",
             "IFS=$SEP read -r a b < f; B=feat/probe; git push origin $B",
             "IFS=$SEP; B=feat/probe; git push origin \"$B\""):
    bash(f"SE-203: IFS-префикс read и ссылка в кавычках: {form!r}", form, False, cwd=se203_branch)
bash("SE-203: IFS=$SEP без кавычек — догадка делит, цель неизвестна",
     "IFS=$SEP; B=feat/probe; git push origin $B", True, cwd=se203_branch)

finish(" — SE-157, 179, 181, 183, 186, 188, 201, 202, 203, 208")
