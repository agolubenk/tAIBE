"""Команда, которую интерпретатор запускает как argv или строку (`subprocess.run([...])`, `os.system('…')`, `execSync('…')`).

Путь защищённого файла в такой команде — её цель, а не оператор записи самого кода (OPS-147), поэтому `interp_found`
разбирает её тем же разбором shell, что и верхнеуровневую: `python3 -c "import subprocess; subprocess.run(['mv','x',
'.claude/rules/a.md'])"` — отказ, а чтение (`cat .claude/rules/x.md`) — проход. Только stdlib.
"""
import re

NESTED_CALL = re.compile(
    r"\b(?:subprocess\.\w+|os\.(?:system|popen|execl\w*|execv\w*|spawn\w*)|Popen|execSync|execFileSync|spawnSync|execFile|spawn)"
    r"\s*\(\s*(\[[^\]\n]*\]|[rbfu]{0,2}\"\"\"[\s\S]*?\"\"\"|[rbfu]{0,2}'''[\s\S]*?'''"
    r"|[rbfu]{0,2}\"[^\"\n]*\"|[rbfu]{0,2}'[^'\n]*')", re.I)
LITERAL = re.compile(r"""[rbfu]{0,2}(?:'([^'\n]*)'|"([^"\n]*)")""", re.I)


def nested_commands(text):
    """Тексты команд интерпретатора для subprocess/os.system/…: список argv склеен пробелами, строка — как есть."""
    cmds = []
    for m in NESTED_CALL.finditer(text):
        arg = m.group(1)
        lits = [a or b for a, b in LITERAL.findall(arg)]
        cmd = " ".join(lits) if arg.startswith("[") else (lits[0] if lits else "")
        if cmd.strip():
            cmds.append(cmd)
    return cmds
