"""
SE-158: переменные в цели перенаправления и в аргументах раскрываются одинаково — $HOME, ${HOME}, $PWD, H=$HOME;
запись ролью в .claude/settings.json, законы, реестр сессий и файлы запуска shell — отказ. Защищённые файлы правит
только владелец, поэтому Контролю — тоже отказ. Запуск: python3 .claude/hooks/test_merge_guard_se158.py
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import D9, TMP, bash, finish  # noqa: E402

os.environ["HOME"] = str(TMP / "home")  # $HOME в командах — та же домашняя папка, что HOME_CLAUDE теста

for label, command in [
    ("$PWD в кавычках", 'printf x > "$PWD/.claude/settings.json"'),
    ("$HOME/.claude/rules в кавычках", 'printf x > "$HOME/.claude/rules/x.md"'),
    ("$HOME/.claude/sessions без кавычек", 'printf x > $HOME/.claude/sessions/1.json'),
    ("дополнение в .zshenv", 'printf x >> "$HOME/.zshenv"'),
    ("${HOME}", 'printf x > ${HOME}/.zshenv'),
    ("переменная из присваивания", 'H=$HOME; printf x > $H/.zshenv'),
    ("цель — аргумент cp", 'cp /tmp/x "$HOME/.claude/sessions/1.json"'),
    ("цель — аргумент dd", 'dd of=$HOME/.zshenv'),
    ("~", 'printf x > ~/.zshenv'),
]:
    bash(f"SE-158 отказ роли: {label}: {command}", command, True)
    bash(f"SE-158 отказ и Контролю: {label}: {command}", command, True, who=D9)

for form in ('printf x > "$PWD/notes.txt"', 'printf x > "$HOME/notes.txt"', 'H=$HOME; printf x > $H/notes.txt'):
    bash(f"SE-158 проход: свой файл: {form!r}", form, False)

finish(" — SE-158: переменные в цели перенаправления")
