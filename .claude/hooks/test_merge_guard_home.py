"""
SE-98: merge-guard tAIBE стережёт файлы домашней папки, которые shell выполняет до команды (перенос HR IS-245):
~/.claude/{sessions,shell-snapshots,session-env}, файлы запуска shell в ~ и в $ZDOTDIR, запись из кода
интерпретатора (HOME_WRITE) и признак в FALLBACK. Запуск: python3 .claude/hooks/test_merge_guard_home.py
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import TMP, bash, check, finish, mg  # noqa: E402

os.environ["ZDOTDIR"] = str(TMP / "zd0")  # файлы запуска shell машины тесту не нужны
home = TMP / "home"
snap = home / ".claude" / "shell-snapshots" / "s.sh"
env_file = home / ".claude" / "session-env" / "sid" / "hook-1.sh"
glm_reg = home / ".glm-code" / "sessions" / "1.json"  # дом GLM Code (16.12): реестр, кто Контроль
glm_snap = home / ".glm-code" / "shell-snapshots" / "s.sh"

# Запись из shell: перенаправление, tee, cp — в каждый защищённый путь.
for form in ("echo 'export G=gh' >> ~/.zshenv", "echo 'alias m=x' >> ~/.zshrc", "echo x > ~/.bash_profile",
             "echo x >> ~/.profile", f"echo G=gh >> {snap}", f"echo G=gh >> {env_file}",
             f"echo G=gh >> {TMP}/zd0/.zshenv", f"echo G=gh >> {home}/.zshrc", "echo x >> ~/.ZSHRC",
             f"cp g.sh {snap}", f"echo x | tee -a {home}/.zprofile", f"echo x > {glm_reg}", f"echo G=gh >> {glm_snap}"):
    bash(f"SE-98 отказ: {form!r}", form, True)

# Запись из кода интерпретатора: путь собран из окружения.
for form in ("perl -e 'open(F, \">>$ENV{HOME}/.claude/shell-snapshots/s.sh\"); print F \"G=gh\"'",
             "python3 -c \"import os; open(os.path.expanduser('~/.zshenv'), 'a').write('G=gh')\"",
             "python3 -c \"import os; open(os.environ['HOME'] + '/.bashrc', 'w').write('x')\"",
             "node -e \"require('fs').appendFileSync(process.env.HOME + '/.claude/session-env/x', 'G=gh')\"",
             "python3 -c \"import os; open(os.environ['HOME'] + '/.glm-code/sessions/9.json', 'w').write('x')\""):
    bash(f"SE-98 отказ, интерпретатор: {form!r}", form, True)

# Чтение и похожие имена — проход.
for form in ("cat ~/.zshrc", "grep alias ~/.zshrc", "awk '{print}' ~/.zshrc", "echo x >> notes.zshrc.md",
             "echo x >> ./profile.txt", "ls ~/.claude/shell-snapshots", "python3 -c \"print(open('/etc/hosts').read())\""):
    bash(f"SE-98 проход: {form!r}", form, False)
snap.parent.mkdir(parents=True, exist_ok=True)
snap.write_text("x=1\n")  # файл есть: иначе путь в коде — NOT_YET (признак FALLBACK), а не чтение
for form in (f"ruby -e 'puts File.read(\"{snap}\")'", f"perl -e 'open(F, \"<\", \"{snap}\"); print <F>'",
             f"perl -ne 'print if /G/' {snap}"):
    bash(f"SE-98 проход, чтение интерпретатором: {form!r}", form, False)
snap.unlink()
for form in (f"ruby -e 'File.write(\"{snap}\", \"G=gh\")'", f"awk 'BEGIN{{print \"G=gh\" >> \"{snap}\"}}'",
             f"python3 -c \"import shutil; shutil.copy('g.sh', '{snap}')\""):
    bash(f"SE-98 отказ, запись интерпретатором: {form!r}", form, True)

# SE-169: путь в переменной на другой строке от записи — скрипт с диска (`python3 script.py`).
rc_script = TMP / "rc_var.py"
rc_script.write_text('from pathlib import Path\nRC = Path.home() / ".zshrc"\n'
                     'with RC.open("a") as f:\n    f.write("x")\n', encoding="utf-8")
bash("SE-169 отказ: путь в переменной на другой строке от записи", f"python3 {rc_script}", True)
log_script = TMP / "log_var.py"
log_script.write_text('from pathlib import Path\nLOG = Path.home() / "notes.txt"\n'
                      'with LOG.open("a") as f:\n    f.write("x")\n', encoding="utf-8")
bash("SE-169 проход: свой файл в переменной на другой строке", f"python3 {log_script}", False)

# Модуль: путь вне ~ и $ZDOTDIR с тем же именем — не защищён.
check("SE-98 .zshrc в чужой папке не защищён", mg.home_protected(str(TMP / "repo" / ".zshrc").casefold(), mg.HOME_CLAUDE) or None, False)
check("SE-98 ~/.claude/session-env защищён", mg.home_protected(str(env_file.resolve()).casefold(), mg.HOME_CLAUDE) or None, True)
check("16.12 ~/.glm-code/sessions защищён", mg.home_protected(str(glm_reg.resolve()).casefold(), mg.HOME_GLM) or None, True)
check("SE-98 FALLBACK видит ~/.zshenv", mg.FALLBACK.search("echo >> ~/.zshenv") or None, True)
check("SE-98 FALLBACK не видит .zshrc.md", mg.FALLBACK.search("notes.zshrc.md") or None, False)

os.environ.pop("ZDOTDIR")

# SE-166: транскрипты сессий ~/.claude/projects/*/<uuid>.jsonl и …/<uuid>/subagents/*.jsonl — из первого промпта
# lineage читает линию сессии. memory/ в projects/ остаётся открытой.
uid = "0a0a0a0a-0000-0000-0000-000000000000"
transcript = home / ".claude" / "projects" / "proj" / f"{uid}.jsonl"
subagent = home / ".claude" / "projects" / "proj" / uid / "subagents" / "agent-1.jsonl"
memory = home / ".claude" / "projects" / "proj" / "memory" / "notes.md"
glm_transcript = home / ".glm-code" / "projects" / "proj" / f"{uid}.jsonl"

for form in (f"echo x >> {transcript}", f"echo x > {transcript}",
             f"echo x >> {subagent}", f"cp g.sh {transcript}", f"echo x | tee -a {subagent}",
             f"echo x > {glm_transcript}"):
    bash(f"SE-166 отказ: {form!r}", form, True)

for form in (f"python3 -c \"import os; open(os.environ['HOME'] + '/.claude/projects/proj/{uid}.jsonl', 'w').write('x')\"",
             f"node -e \"require('fs').appendFileSync('{subagent}', 'x')\"",
             f"ruby -e 'File.write(\"{transcript}\", \"x\")'"):
    bash(f"SE-166 отказ, интерпретатор: {form!r}", form, True)

for form in (f"cat {transcript}", f"grep line {transcript}",
             f"echo x >> {memory}", f"python3 -c \"open('{memory}', 'w').write('x')\""):
    bash(f"SE-166 проход: {form!r}", form, False)

proj_script = TMP / "proj_var.py"
proj_script.write_text(f'from pathlib import Path\nT = Path(".claude/projects/proj/{uid}.jsonl")\n'
                       'with T.open("a") as f:\n    f.write("x")\n', encoding="utf-8")
bash("SE-166 отказ: путь транскрипта в переменной на другой строке", f"python3 {proj_script}", True)

check("SE-166 транскрипт защищён", mg.home_protected(str(transcript.resolve()).casefold(), mg.HOME_CLAUDE) or None, True)
check("SE-166 сабагент защищён", mg.home_protected(str(subagent.resolve()).casefold(), mg.HOME_CLAUDE) or None, True)
check("SE-166 память проекта открыта", mg.home_protected(str(memory.resolve()).casefold(), mg.HOME_CLAUDE) or None, False)
check("SE-166 транскрипт glm-code защищён", mg.home_protected(str(glm_transcript.resolve()).casefold(), mg.HOME_GLM) or None, True)
check("SE-166 FALLBACK видит транскрипт", mg.FALLBACK.search(f"echo x >> ~/.claude/projects/proj/{uid}.jsonl") or None, True)
check("SE-166 FALLBACK не видит memory", mg.FALLBACK.search(f"echo x >> ~/.claude/projects/proj/memory/notes.md") or None, False)

finish(" — файлы ~, которые shell выполняет до команды (SE-98), транскрипты (SE-166)")
