#!/usr/bin/env python3
"""Линия сессий: предшественник уходит сам после проверенного приёма, закончившиеся сессии убираются по списку.

  lineage.py record --line L --terminal terminal|iterm|tmux|print [--window-id N] [--tty /dev/ttysNNN] [--role K]
                    [--pane %N --pane-pid PID --server PID:START]
      spawn_session.sh при открытии окна: id окна и tty вкладки (у tmux — и панели) → <каталог>/<L>.json
  lineage.py line
      своя линия: TAIBE_LINEAGE → «Линия:» в аргументах claude → первый промпт транскрипта (сессия после --resume)
  lineage.py ack
      наследник после приёма, перевзвода Monitor и кронов: квитанция <TAIBE_LINEAGE>.ack (pid и старт его claude)
  lineage.py retire --child L [--role K] [--timeout 5400] [--foreground]
      spawn_session.sh --handoff: отцепленный сторож ждёт квитанцию L, проверяет наследника и снимает предшественника
  lineage.py seat --product S --line L --succ-tty /dev/ttysNNN --guard DIR [--guard DIR]
      spawn_session.sh --launch после подъёма release: мёртвую запись Контроля продукта — новому release (SE-155,
      lineage_seat.py; только сторож команды или «ВКЛ», не агентская сессия)
  lineage.py reap [--idle-hours 24] [--include-waiting] [--prune-days 30] [--kill [--yes]]
      без флагов — список и чистка записей линий старше --prune-days; --kill — действие владельца, только по списку последнего показа (≤ 10 мин)
  lineage.py reap --auto [--apply] [--summary] [--ack-minutes 30] [--auto-idle-hours 8] [--window-minutes 10]
      безопасная автоуборка (решение владельца 06.11, lineage_auto.py): без --apply — список, в журнал — изменения
      плана; --apply — только launchd владельца; --summary — читаемая сводка журнала
  lineage.py exited --rc N [--keep] · lineage.py autoclose --tty /dev/ttysNNN --pid PID
      пусковой скрипт spawn_session.sh после выхода claude (lineage_close.py): код выхода в запись линии; при коде 0
      и без Enter в 10-секундном отсчёте окно Terminal своей линии закрывается само

Снимается сессия так: TERM группе claude и потомкам вне группы → 10 с → KILL выживших → окно Terminal (по id из
record, иначе по tty; окно с другими вкладками, iTerm и VS Code не трогаются) → HUP shell-остаткам на tty.
Группа — claude-лидер или пусковой bash spawn_session.sh, в группе которого claude (без exec, чтобы закрыть окно).
Каталог — TAIBE_LINEAGE_DIR (по умолчанию ~/.claude/lineage). Только stdlib, запуск python3 -I.
"""
import argparse
import hashlib
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import time
from collections import namedtuple
from pathlib import Path

Proc = namedtuple("Proc", "pid ppid pgid tty start command")
LINE_RE = re.compile(r"^r(\.[a-z0-9]+)*$")
# Линия в первом сообщении spawn_session.sh: « Линия: <линия> (поколение N) — метка session …». Якорь на хвост: цитата
# чужой линии («Линия: r.x» из handoff) без него не совпадает (TB-122, как HR #602).
LINE_ARG_RE = re.compile(r"Линия: (r(?:\.[a-z0-9]+)+) \(поколение \d+\) — метка session")
# Начало первого сообщения spawn_session.sh (first_message: роль с пусковым файлом, роль-наследник, наследник без
# роли). Из транскрипта линия читается только из первой строки первого промпта, которая так начинается: вставленный
# handoff с цитатой чужого первого сообщения начинается иначе.
SPAWN_HEAD_RE = re.compile(r"Сборка Т3, ключ реестра [a-z0-9_-]+, роль \d+[,.] |Наследник сессии\. Handoff: ")
PROMPT_MAX_BYTES = 1 << 20      # строка транскрипта длиннее — вывод инструмента или картинка, не первое сообщение
TRANSCRIPT_MAX_BYTES = 8 << 20  # потолок чтения транскрипта на вызов
LAUNCHER_RE = re.compile(r"/claude-spawn\.[A-Za-z0-9]+/[a-z]+(?:-[2-9])?\.sh(\s|$)")  # пусковой скрипт spawn_session.sh
SHELLS = {"login", "zsh", "bash", "sh", "fish", "tcsh", "csh"}
TERM_WAIT = 10          # с между TERM и KILL
TAP_WAIT = 180          # с на взвод Monitor наследника (nerve.py tap <роль>)
IDLE_WAIT = 300         # с, чтобы предшественник закончил текущий ход
LIST_TTL = 600          # с: --kill берёт только свежий показанный список
C_ENV = {**os.environ, "TZ": "UTC", "LC_ALL": "C"}  # lstart как procStart в ~/.claude/sessions/<pid>.json

def ldir():
    return Path(os.environ.get("TAIBE_LINEAGE_DIR") or Path.home() / ".claude" / "lineage")


def sessions_dir():
    return Path(os.environ.get("CLAUDE_SESSIONS_DIR") or Path.home() / ".claude" / "sessions")


def projects_dir():
    return Path(os.environ.get("CLAUDE_PROJECTS_DIR") or Path.home() / ".claude" / "projects")


# Харнесс-агностичность (владелец 16.12, eval/tools/harness.py): роль на GLM — тот же Claude Code с
# CLAUDE_CONFIG_DIR=~/.glm-code, её sessions/<pid>.json и транскрипты лежат там. Живые сессии, линии и сторожа
# смотрят все дома; переменные CLAUDE_SESSIONS_DIR / CLAUDE_PROJECTS_DIR (тесты, ручной разбор) — только свой.
def glm_home():
    """Конфиг-дом glm-code (CLAUDE_CONFIG_DIR его сессий): GLM_CODE_HOME или ~/.glm-code."""
    return Path(os.environ.get("GLM_CODE_HOME") or Path.home() / ".glm-code")


def homes():
    """Конфиг-дома харнессов: ~/.claude (claude) и дом glm-code. Первый — основной."""
    return [Path.home() / ".claude", glm_home()]


def sessions_dirs():
    return [sessions_dir()] if os.environ.get("CLAUDE_SESSIONS_DIR") else [h / "sessions" for h in homes()]


def projects_dirs():
    return [projects_dir()] if os.environ.get("CLAUDE_PROJECTS_DIR") else [h / "projects" for h in homes()]


def session_files():
    """Файлы sessions/*.json всех домов, по имени внутри дома."""
    return [f for d in sessions_dirs() if d.is_dir() for f in sorted(d.glob("*.json"))]


def session_json(pid):
    """sessions/<pid>.json сессии pid из любого дома. Файл есть в двух домах (старый pid в одном, живой в другом) —
    свежий по mtime: живая сессия пишет свой файл при каждой смене статуса."""
    found = []
    for d in sessions_dirs():
        f = d / f"{pid}.json"
        try:
            found.append((f.stat().st_mtime, f))
        except OSError:
            continue
    return read_json(max(found)[1]) if found else None


def norm(s):
    return " ".join(str(s or "").split())


def stamp():
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def argv0(p):
    return os.path.basename(p.command.split(" ", 1)[0]) if p and p.command else ""


def valid_line(line):
    return bool(line) and LINE_RE.match(line) is not None


# SE-57: имя файла — не больше 255 байт (APFS, ext4). Поколение добавляет к линии 5 символов, к основе имени —
# расширение до 14 (.autoclose.log) и .tmp при записи. Линия длиннее KEY_MAX живёт под коротким именем, см. line_key.
KEY_MAX = 200
EXTS = (".autoclose.log", ".retire.log", ".json", ".ack", ".log")  # длинные первыми: «x.retire.log» — не линия «x.retire»


def line_hash(line):
    return "h" + hashlib.sha256(line.encode("ascii")).hexdigest()[:12]


def line_key(line):
    """Основа имени файла линии в ldir(). Линия до KEY_MAX символов — сама линия: имена живых линий не меняются.
    Длиннее — «h<хэш родителя>.<последний сегмент>» (~20 символов): квитанции наследников линии P ищутся маской
    h<хэш P>.*.ack так же, как короткие — P.*.ack. Полная линия — в поле line записи. Основу «h…» LINE_RE не
    принимает — за линию её не примут."""
    if len(line) <= KEY_MAX:
        return line
    parent, _, last = line.rpartition(".")
    return f"{line_hash(parent)}.{last}"


def lfile(line, ext):
    """Файл линии: lfile(L, ".ack") — квитанция, ".json" — запись, ".retire.log" — журнал сторожа."""
    return ldir() / (line_key(line) + ext)


def child_acks(line):
    """Квитанции прямых наследников линии: [(линия наследника, путь)]. Короткий наследник — по имени (L.x.ack),
    длинный — по маске h<хэш L>.x.ack и полю line квитанции, сверенному с её именем."""
    if not valid_line(line) or not ldir().is_dir():
        return []
    one = re.compile("^" + re.escape(line) + r"\.[a-z0-9]+$")
    out = [(f.name[:-len(".ack")], f) for f in sorted(ldir().glob(line + ".*.ack"))
           if one.match(f.name[:-len(".ack")]) and len(f.name) - len(".ack") <= KEY_MAX]
    for f in sorted(ldir().glob(line_hash(line) + ".*.ack")):
        child = (read_json(f) or {}).get("line")
        if isinstance(child, str) and one.match(child) and lfile(child, ".ack") == f:
            out.append((child, f))
    return out


def line_records():
    """Линии с записью в ldir(): [(линия, путь к .json)] — короткие по имени файла, длинные (h…) по полю line."""
    out = []
    for f in sorted(ldir().glob("*.json")) if ldir().is_dir() else []:
        line = f.stem if valid_line(f.stem) else (read_json(f) or {}).get("line") if f.name.startswith("h") else None
        if isinstance(line, str) and valid_line(line) and lfile(line, ".json") == f:
            out.append((line, f))
    return out


def migrate_names():
    """SE-57, один раз: файлы линий длиннее KEY_MAX со старым именем <линия><расширение> → lfile(). Повторный вызов
    ничего не делает; файл, у которого новое имя уже занято, остаётся до чистки по возрасту. Возвращает число."""
    n = 0
    for f in sorted(ldir().glob("r.*")) if ldir().is_dir() else []:
        ext = next((e for e in EXTS if f.name.endswith(e)), "")
        line = f.name[:-len(ext)] if ext else ""
        if len(line) <= KEY_MAX or not valid_line(line):
            continue
        new = lfile(line, ext)
        try:
            if not new.exists():
                os.rename(f, new)
                n += 1
        except OSError:
            continue  # файл убрал или переименовал другой процесс
    return n


def write_json(path, data):
    """Атомарно и только для владельца (0600): записи линий и журнал называют окна, tty и папки."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        os.fchmod(f.fileno(), 0o600)
        f.write(json.dumps(data, ensure_ascii=False, indent=1))
    os.replace(tmp, path)


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


class Sys:
    """Всё, что трогает процессы и окна, — здесь: тесты подменяют этот класс."""

    def procs(self):
        out = subprocess.run(["ps", "-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,tty=,lstart=,command="],
                             capture_output=True, text=True, env=C_ENV, check=True).stdout
        res = {}
        for ln in out.splitlines():
            t = ln.split(None, 10)
            if len(t) < 10 or t[3].startswith("Z"):
                continue  # зомби — уже не процесс: его ждёт только родитель
            try:
                pid, ppid, pgid = int(t[0]), int(t[1]), int(t[2])
            except ValueError:
                continue
            res[pid] = Proc(pid, ppid, pgid, t[4], " ".join(t[5:10]), t[10] if len(t) > 10 else "")
        return res

    def alive(self, p):
        """Жив ли p (старт тот же — тот же процесс) без полного ps -A: ≈3 мс CPU вместо ≈355 мс (замер роли 6)."""
        r = subprocess.run(["ps", "-o", "stat=,lstart=", "-p", str(p.pid)], capture_output=True, text=True, env=C_ENV)
        t = r.stdout.split(None, 1)
        return len(t) == 2 and not t[0].startswith("Z") and norm(t[1]) == norm(p.start)

    def pid_alive(self, pid):
        """Есть ли процесс pid (сигнал 0): ожидание выхода своего родителя без ps."""
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True

    def env_line(self, pid):
        """TAIBE_LINEAGE из окружения процесса (ps -E: только свои процессы). Последнее вхождение — окружение
        печатается после аргументов, а в аргументах (первое сообщение) могло встретиться то же слово."""
        r = subprocess.run(["ps", "-E", "-ww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True,
                           env=C_ENV)
        vals = [tok.split("=", 1)[1] for tok in r.stdout.split() if tok.startswith("TAIBE_LINEAGE=")]
        return vals[-1] if vals else None

    def status(self, pid):
        d = session_json(pid)
        return d.get("status") if isinstance(d, dict) else None

    def kill(self, pid, sig):
        try:
            os.kill(pid, sig)
            return True
        except (ProcessLookupError, PermissionError):
            return False

    def killpg(self, pgid, sig):
        try:
            os.killpg(pgid, sig)
            return True
        except (ProcessLookupError, PermissionError):
            return False

    def osa(self, script, *args):
        r = subprocess.run([os.environ.get("LINEAGE_OSASCRIPT", "osascript"), "-", *args], input=script,
                           capture_output=True, text=True, timeout=30)
        return (r.stdout or r.stderr).strip()

    def unsaved(self, path):
        """Что в checkout папки path пропадёт со снятием сессии ('' — ничего): незакоммиченное (вкл.
        неотслеживаемое), коммиты, которых нет ни на одном remote, stash этой ветки (stash общий для worktree).
        Не git или сбой — причина: не знаем — не трогаем."""
        def git(*args):
            r = subprocess.run(["git", "-C", str(path), *args], capture_output=True, text=True, timeout=30)
            if r.returncode != 0:
                raise OSError(r.stderr.strip()[:80])
            return r.stdout
        try:
            if git("status", "--porcelain", "--untracked-files=normal").strip():
                return "незакоммиченное"
            if int(git("rev-list", "--count", "HEAD", "--not", "--remotes").strip() or 0):
                return "коммиты не на remote"
            branch = git("rev-parse", "--abbrev-ref", "HEAD").strip()
            tag = "(no branch)" if branch == "HEAD" else branch
            if any(re.match(r"(?:WIP on|On) " + re.escape(tag) + ":", ln)
                   for ln in git("stash", "list", "--format=%gs").splitlines()):
                return "stash этой ветки"
        except (OSError, subprocess.SubprocessError, ValueError):
            return "git не ответил"
        return ""

    def metrics(self):
        claude = sum(1 for p in self.procs().values() if argv0(p) == "claude")
        win = self.osa('if application "Terminal" is running then tell application "Terminal" to return count windows\n'
                       'return 0')
        swap = subprocess.run(["sysctl", "-n", "vm.swapusage"], capture_output=True, text=True).stdout.strip()
        return {"claude": claude, "terminal_windows": win, "swap": swap}

    def now(self):
        return time.time()

    def sleep(self, s):
        time.sleep(s)


def prompt_text(row):
    """Текст промпта пользователя из строки транскрипта; "" — служебная строка или только tool_result. Блоки — через
    перевод строки: склейка пробелом собирала бы якорь из хвоста одного блока и начала другого."""
    if not isinstance(row, dict) or row.get("type") != "user" or row.get("isMeta"):
        return ""
    msg = row.get("message")
    c = msg.get("content") if isinstance(msg, dict) else None
    if isinstance(c, str):
        return c
    return "\n".join(str(x.get("text", "")) for x in c or [] if isinstance(x, dict) and x.get("type") == "text")


def first_prompt_line(path, max_lines=400):
    """Линия из первой строки первого промпта с текстом, если строка — первое сообщение spawn_session.sh
    (SPAWN_HEAD_RE); иначе None. Две разные линии в ней — None: какая своя, не понять. Строка транскрипта длиннее
    PROMPT_MAX_BYTES до первого промпта — None: не прочитан, не угадывать."""
    seen = 0
    with open(path, "rb") as fh:
        for i, raw in enumerate(fh):
            seen += len(raw)
            if i >= max_lines or seen > TRANSCRIPT_MAX_BYTES:
                break
            if b'"user"' not in raw:
                continue
            if len(raw) > PROMPT_MAX_BYTES:
                return None
            try:
                text = prompt_text(json.loads(raw.decode("utf-8", errors="replace")))
            except ValueError:
                continue
            if not text.strip():
                continue
            first = text.lstrip().split("\n", 1)[0]  # только первый промпт: дальше линии чужих сессий в цитатах
            if not SPAWN_HEAD_RE.match(first):
                return None
            found = set(LINE_ARG_RE.findall(first))
            return found.pop() if len(found) == 1 else None
    return None


def transcript_line(session_id):
    """Линия из первого промпта транскрипта: у сессии, поднятой через --resume, нет ни TAIBE_LINEAGE, ни первого
    сообщения в аргументах (так 05.11 воскресили роли после лимита). Правило чтения — first_prompt_line (TB-122)."""
    if not re.fullmatch(r"[0-9a-f-]{36}", str(session_id or "")):
        return None
    for f in [f for d in projects_dirs() for f in sorted(d.glob(f"*/{session_id}.jsonl"))]:
        try:
            return first_prompt_line(f)
        except OSError:
            continue
    return None


def session_line(sx, p):
    """Линия сессии p: окружение → «Линия:» в аргументах → первый промпт транскрипта (sessions/<pid>.json того же
    старта, иначе pid уже у другого процесса)."""
    line = sx.env_line(p.pid)
    if valid_line(line or ""):
        return line
    m = LINE_ARG_RE.search(p.command)
    if m:
        return m.group(1)
    d = session_json(p.pid)
    if isinstance(d, dict) and norm(d.get("procStart")) == norm(p.start):
        return transcript_line(d.get("sessionId"))
    return None


def ancestor_claude(procs, pid):
    """Ближайший предок-claude (включая сам pid) — сессия, в чьём Bash-инструменте мы запущены."""
    seen = set()
    while pid in procs and pid not in seen and pid > 1:
        seen.add(pid)
        if argv0(procs[pid]) == "claude":
            return procs[pid]
        pid = procs[pid].ppid
    return None


def descendants(procs, root):
    kids = {}
    for p in procs.values():
        kids.setdefault(p.ppid, []).append(p.pid)
    out, todo = set(), [root]
    while todo:
        for c in kids.get(todo.pop(), []):
            if c not in out and c != root:
                out.add(c)
                todo.append(c)
    return out


def group_of(procs, p):
    """Группа сессии p, которую можно снимать целиком: p — её лидер (exec в пусковом скрипте), или лидер — родитель
    p, пусковой bash spawn_session.sh (claude без exec, чтобы потом закрыть окно). Иначе None — только дерево p."""
    if p.pgid == p.pid:
        return p.pgid
    parent = procs.get(p.ppid)
    if parent and parent.pid == p.pgid and argv0(parent) == "bash" and LAUNCHER_RE.search(parent.command):
        return p.pgid
    return None


def doomed(procs, p):
    """Что снимается вместе с сессией: она, её группа (group_of — MCP-серверы, пусковой bash) и потомки вне группы
    (Bash-инструмент живёт в своей группе). Отцепленные демоны (ppid 1) сюда не попадают."""
    s = descendants(procs, p.pid) | {p.pid}
    g = group_of(procs, p)
    if g is not None:
        s |= {q.pid for q in procs.values() if q.pgid == g}
    return s - {os.getpid()}


def host(procs, p):
    """Чьё окно у сессии — по цепочке предков (entrypoint в sessions/*.json ненадёжен: claude-vscode и в Terminal)."""
    pid, seen = p.ppid, set()
    while pid in procs and pid not in seen and pid > 1:
        seen.add(pid)
        c = procs[pid].command
        if os.path.basename(c.split(" ", 1)[0]) == "tmux":  # сервер tmux: панели — его дети, приложение терминала выше нет
            return "tmux"
        if "/Terminal.app/" in c:
            return "terminal"
        if "iTerm" in c:
            return "iterm"
        if "/Code.app/" in c or "Code Helper" in c or "Visual Studio Code" in c:
            return "vscode"
        pid = procs[pid].ppid
    return "other"


def same(procs, p):
    q = procs.get(p.pid)
    return q is not None and norm(q.start) == norm(p.start)






def make_log(stream):
    def log(msg):
        print(f"{stamp()} {msg}", file=stream, flush=True)
    return log


def cmd_record(sx, a):
    if not valid_line(a.line):
        return die(f"плохая линия: {a.line!r}")
    rec = {"line": a.line, "terminal": a.terminal, "window_id": a.window_id or None, "tty": a.tty or None,
           "role": a.role or None, "at": stamp()}
    if a.terminal == "tmux":  # панель закрывается, только если все три совпали (tmux_host.close_pane)
        rec.update(pane=a.pane or None, pane_pid=a.pane_pid or None, server=a.server or None)
    write_json(lfile(a.line, ".json"), rec)
    return 0


def cmd_line(sx, a):
    """Своя линия — для spawn_session.sh, когда TAIBE_LINEAGE в окружении нет (сессия поднята через --resume)."""
    me = ancestor_claude(sx.procs(), os.getpid())
    line = os.environ.get("TAIBE_LINEAGE", "") or (session_line(sx, me) if me else None) or ""
    if not valid_line(line):
        return 1
    print(line)
    return 0


def ack_sandbox(e, path):
    """OPS-148: в песочнице Bash (Claude Code) `ps` и запись в ~/.claude/lineage закрыты — вместо трейсбека одна
    строка с командой повтора вне песочницы; квитанции нет, сторож предшественника ждёт."""
    what = f"запись {path}" if path else "ps"
    return die(f"не удалось выполнить {what}: {e} — квитанция не записана; если это песочница Bash (Claude Code), "
               f"повтори вне песочницы: python3 -I {shlex.quote(os.path.realpath(__file__))} ack "
               f"(Bash с dangerouslyDisableSandbox)")


def cmd_ack(sx, a):
    try:
        me = ancestor_claude(sx.procs(), os.getpid())
    except (OSError, subprocess.SubprocessError) as e:
        return ack_sandbox(e, None)
    if me is None:
        return die("не под claude: квитанцию пишет сама сессия-наследник из своего Bash")
    line = os.environ.get("TAIBE_LINEAGE", "") or session_line(sx, me) or ""
    if not valid_line(line):
        return die("нет линии (TAIBE_LINEAGE, первый промпт) — сессию открыл не spawn_session.sh, квитанция не нужна")
    path = lfile(line, ".ack")
    try:
        write_json(path, {"line": line, "pid": me.pid, "start": me.start, "at": stamp()})
    except OSError as e:
        return ack_sandbox(e, path)
    print(f"ack: линия {line}, claude {me.pid} — предшественника снимет его сторож")
    return 0




def die(msg):
    print("lineage: " + msg, file=sys.stderr)
    return 2


def main(argv=None, sx=None):
    ap = argparse.ArgumentParser(prog="lineage.py", description=__doc__.split("\n", 1)[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("record")
    r.add_argument("--line", required=True)
    r.add_argument("--terminal", choices=["terminal", "iterm", "tmux", "print"], required=True)
    r.add_argument("--window-id", default="")
    r.add_argument("--tty", default="")
    r.add_argument("--role", default="")
    r.add_argument("--pane", default="", help="tmux: id панели (%%N)")
    r.add_argument("--pane-pid", default="", help="tmux: pid пусковой оболочки панели")
    r.add_argument("--server", default="", help="tmux: pid:start_time сервера")
    sub.add_parser("ack")
    sub.add_parser("line")
    sp = sub.add_parser("surplus")
    sp.add_argument("--handoff", default="")
    sp.add_argument("--role", default="")
    sp.add_argument("--product", default="", help="ключ генома: '' — продукт по умолчанию, иначе slug")
    sp.add_argument("--slug", default="", help="slug продукта (instances/): по нему метка сверяется с долей")
    sp.add_argument("--coord-done", action="store_true", help="координатор получил handoff (событие Нерва записано)")
    t = sub.add_parser("retire")
    t.add_argument("--child", required=True)
    t.add_argument("--role", default="")
    t.add_argument("--timeout", type=float, default=float(os.environ.get("SPAWN_RETIRE_TIMEOUT") or 5400))
    t.add_argument("--poll", type=float, default=5.0)
    t.add_argument("--foreground", action="store_true", help="без отцепления (тесты, отладка)")
    t.add_argument("--guard", action="append", default=[], metavar="DIR",
                   help="папка со списком Контроля: если предшественник — Контроль, он переходит наследнику (IS-233)")
    t.add_argument("--succ-tty", default="", metavar="TTY",
                   help="tty окна наследника от spawn_session.sh (/dev/ttysNNN); пусто — Контроль не передаётся")
    from lineage_reap import add_reap_args, cmd_reap, cmd_surplus  # noqa: E402 — уборка и сторож в своих модулях (лимит 500 строк)
    from lineage_retire import cmd_retire  # noqa: E402
    from lineage_close import add_autoclose_args, add_exited_args, cmd_autoclose, cmd_exited  # noqa: E402
    from lineage_seat import add_seat_args, cmd_seat  # noqa: E402 — Контроль новому release после «ВКЛ» (SE-155)
    add_reap_args(sub.add_parser("reap"))
    add_autoclose_args(sub.add_parser("autoclose"))
    add_exited_args(sub.add_parser("exited"))
    add_seat_args(sub.add_parser("seat"))
    a = ap.parse_args(argv)
    sx = sx or Sys()
    return {"record": cmd_record, "ack": cmd_ack, "line": cmd_line, "surplus": cmd_surplus, "retire": cmd_retire,
            "reap": cmd_reap, "autoclose": cmd_autoclose, "exited": cmd_exited, "seat": cmd_seat}[a.cmd](sx, a)


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    sys.exit(main())
