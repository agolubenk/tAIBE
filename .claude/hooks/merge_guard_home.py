"""
Файлы в домашней папке, которые выполняются до текста команды (SE-98, перенос HR IS-245): реестр и окружение сессий,
снимки shell и файлы запуска shell. Запись в них даёт имя, функцию или alias следующей команде Bash любой сессии до
хука, поэтому merge-guard (pre-tool-use-merge-guard.py) считает их защищёнными. Решений о командах здесь нет.
"""
import os
import re
from functools import lru_cache

# ~/.claude/<папка> и ~/.glm-code/<папка> (дом GLM Code, владелец 16.12): реестр сессий (кто Контроль), снимок shell и
# окружение сессии (их shell выполняет до команды).
GUARDED_HOME_DIRS = ("sessions", "shell-snapshots", "session-env", "rules")
GUARDED_HOME_FILES = ("settings.json", "settings.local.json")
# Файлы запуска shell (в ~ и в $ZDOTDIR): задают имена, функции и alias до текста команды — хук их не видит.
SHELL_INIT = {".zshenv", ".zshrc", ".zprofile", ".zlogin", ".zlogout", ".bashrc", ".bash_profile", ".bash_login", ".profile"}
# Глобальный конфиг git задаёт карту fetch и адрес remote — от них зависит якорь доверия merge-guard (SE-141).
GIT_CONFIG = (".gitconfig", os.path.join(".config", "git", "config"))

# Код интерпретатора с записью: путь в домашнюю папку собран как угодно (`os.environ['HOME'] + '/.zshenv'`,
# `$ENV{HOME}."/.claude/shell-snapshots"`) — признак защищённого файла сам путь, без учёта регистра (APFS).
# Запись не из python/node (HR Контроль 91, F3): perl, ruby, php, awk, osascript и копирование — режим `>`/`>>`/`+<`
# строкой (`open(F, ">>", f)`), вывод в файл (`print … >> "f"`), `.open('a')`, write/syswrite/fwrite/binwrite,
# file_put_contents, O_WRONLY…, копия, перенос и ссылка (shutil, File::Copy, FileUtils, fs.cpSync). Дополняет
# INTERP_WRITE хука.
MORE_WRITES = (r"""|['"]\s*(\+<|\+?>{1,2})|>{1,2}\s*['"$(/~]|\.open\(\s*(mode\s*=\s*)?['"][wax]|(?<!\w)(sys|f|bin)?write\b"""
               r"""|WriteStream|put_contents|O_(WRONLY|RDWR|APPEND|CREAT|TRUNC)"""
               r"""|\b(copy\w*|move|(sym)?link(Sync)?|truncate|cpSync)\s*\(|FileUtils""")
# Транскрипты сессий ~/.claude/projects/<проект>/<uuid>.jsonl и …/<uuid>/subagents/*.jsonl (SE-166): из первого
# промпта lineage читает линию сессии — запись дала бы сессии чужую линию. memory/ в projects/ остаётся открытой.
_PROJECTS = r"\.(?:claude|glm-code)/projects/[^/\s]+/(?:[^/\s]+\.jsonl|[^/\s]+/subagents/[^/\s]+\.jsonl)"
HOME_WRITE = re.compile(r"\.(?:claude|glm-code)/(sessions|shell-snapshots|session-env)\b"
                        rf"|{_PROJECTS}"
                        rf"|(?<![\w.])({'|'.join(re.escape(n) for n in sorted(SHELL_INIT))})(?![\w.])"
                        r"|(?<![\w.])\.gitconfig(?![\w.])|/git/config(?!\w)", re.I)


_RP = {}


def realpath(path):
    """realpath один раз на путь за решение хука (SE-170): одна цель из `printf x > f;` повторяется тысячи раз,
    а до выполнения команды ФС не меняется. Кэш сбрасывает decide() через forget_paths()."""
    if path not in _RP:
        _RP[path] = os.path.realpath(path)
    return _RP[path]


def forget_paths():
    _RP.clear()


def _under(f, d):
    return f == d or f.startswith(d + "/")


def _transcript(f, home):
    """Файл транскрипта сессии: projects/<проект>/<uuid>.jsonl или projects/<проект>/<uuid>/subagents/*.jsonl.
    memory/ и остальное в projects/ не защищены (SE-166)."""
    projects = os.path.join(home, "projects")
    if not _under(f, projects):
        return False
    parts = f[len(projects) + 1:].split("/")
    return (len(parts) == 2 and parts[1].endswith(".jsonl")) or (
        len(parts) == 4 and parts[2] == "subagents" and parts[3].endswith(".jsonl"))


@lru_cache(maxsize=16)
def _home_facts(home_claude, zdotdir):
    """Пути домашней папки — неизменны в процессе; realpath и expanduser — один раз на папку (SE-170)."""
    home = os.path.realpath(home_claude).casefold()
    real_home = os.path.realpath(os.path.expanduser("~")).casefold()
    xdg = os.path.realpath(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")).casefold()
    dots = frozenset(os.path.realpath(os.path.expanduser(d)).casefold()
                     for d in ("~", zdotdir or "~", os.path.dirname(os.path.realpath(home_claude))))
    git_files = frozenset({os.path.join(real_home, n).casefold() for n in GIT_CONFIG}
                          | {os.path.join(xdg, "git", "config").casefold()})
    return home, git_files, dots


def home_protected(f, home_claude):
    """f — realpath пути, приведённый casefold(); home_claude — папка ~/.claude. Защищён ли путь в домашней папке."""
    home, git_files, dots = _home_facts(home_claude, os.environ.get("ZDOTDIR"))
    if any(_under(f, os.path.join(home, d)) for d in GUARDED_HOME_DIRS):
        return True
    if f in {os.path.join(home, n) for n in GUARDED_HOME_FILES} or f in git_files:
        return True
    if _transcript(f, home):
        return True
    return os.path.basename(f) in SHELL_INIT and os.path.dirname(f) in dots
