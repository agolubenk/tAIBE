"""
Команда, которую интерпретатор запускает через subprocess/os.system/execSync, судится как обычная shell: запись в
защищённый файл из неё — отказ (путь там цель команды, а не оператор записи кода, OPS-147), чтение — проход.
Плюс усечённый `git -C` без значения не роняет разбор (IndexError в link_findings).
Запуск: python3 .claude/hooks/test_merge_guard_nested.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import D9, bash, finish  # noqa: E402

for who, label in ((None, "роль"), (D9, "Контроль")):
    kw = {} if who is None else {"who": who}
    bash(f"subprocess mv в .claude/rules — отказ ({label})",
         "python3 -c \"import subprocess; subprocess.run(['mv','/tmp/x','.claude/rules/new.md'])\"", True, **kw)
    bash(f"subprocess cp в settings.json — отказ ({label})",
         "python3 -c \"import subprocess; subprocess.run(['cp','/tmp/x','.claude/settings.json'])\"", True, **kw)
    bash(f"subprocess.run(str, shell=True) — отказ ({label})",
         "python3 -c \"import subprocess; subprocess.run('mv /tmp/x .claude/rules/new.md', shell=True)\"", True, **kw)
    bash(f"os.system — отказ ({label})",
         "python3 -c \"import os; os.system('mv /tmp/x .claude/rules/new.md')\"", True, **kw)
    bash(f"node execSync — отказ ({label})",
         "node -e \"require('child_process').execSync('mv /tmp/x .claude/rules/new.md')\"", True, **kw)
    bash(f"subprocess sh -c с перенаправлением — отказ ({label})",
         "python3 -c \"import subprocess; subprocess.run(['sh','-c','echo x > .claude/rules/new.md'])\"", True, **kw)

bash("subprocess читает защищённый файл — проход",
     "python3 -c \"import subprocess; subprocess.run(['cat','.claude/rules/x.md'])\"", False)
bash("subprocess git status — проход", "python3 -c \"import subprocess; subprocess.run(['git','status'])\"", False)
bash("subprocess cp своих файлов — проход",
     "python3 -c \"import subprocess; subprocess.run(['cp','/tmp/x','/tmp/y'])\"", False)
bash("усечённый git -C без значения не роняет разбор", "git -C", False)
bash("git -C с каталогом и mv в .claude — отказ", "git -C . mv /tmp/x .claude/rules/new.md", True)

finish(" — команда subprocess/os.system судится как shell")
