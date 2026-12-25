#!/usr/bin/env python3
"""
OPS-143: роль открывает своего наследника одной точной командой (решение владельца taibe-d-spawn-heir-2312 = A), любая
другая форма получает прежний отказ. Каждому пределу решения — своя проверка. Скрипт здесь не запускается: проверяется
только решение хука, код слоя — копия файлов этого checkout во временном репозитории.
Запуск: python3 -I .claude/hooks/test_merge_guard_heir.py
"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import CONTROL, TMP, check, finish, mg  # noqa: E402
import merge_guard_heir as heir  # noqa: E402
import merge_guard_identity as identity  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
HOME = Path(os.path.realpath(TMP)) / "home"
SID, OTHER = "0b3c2d1e-0000-4000-8000-000000000001", "0b3c2d1e-0000-4000-8000-000000000002"
LINE = "r.62u1.4rn2"
SESSIONS = [{"sessionId": SID, "name": "taibe-backend-4rn2"}, {"sessionId": OTHER, "name": "taibe-plan-zz99"}]
for k in [k for k in os.environ if k.startswith("SPAWN_") or k in heir.ENV_DENY]:
    del os.environ[k]  # окружение машины и CI тесту не нужно
os.environ.update(HOME=str(HOME), TAIBE_PRODUCT="taibe", TAIBE_LINEAGE=LINE, CLAUDE_BIN="")
heir.HOME_CLAUDE = HOME / ".claude"


def git(d, *args):
    subprocess.run(["git", "-C", str(d), "-c", "user.email=t@t", "-c", "user.name=t", *args], check=True,
                   capture_output=True)


def layer():
    """Основная папка: файлы TRUST этого checkout, закоммичены и равны основной ветке origin."""
    d = Path(os.path.realpath(TMP)) / "main"
    names = subprocess.run(["git", "-C", str(REPO), "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
                            *heir.TRUST], capture_output=True, text=True, check=True).stdout
    for name in filter(None, names.split("\0")):
        (d / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(REPO / name, d / name)
    git(d.parent, "init", "-q", "-b", "main", str(d))
    git(d, "add", "-A")
    git(d, "commit", "-q", "-m", "layer")
    git(d, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    return d


ROOT = layer()
identity.MAIN_ROOT = ROOT
SLUG = heir.re.sub(r"[^A-Za-z0-9]", "-", str(ROOT))
HANDOFFS = HOME / ".claude" / "projects" / SLUG / "handoff"
HANDOFFS.mkdir(parents=True)
FILE = HANDOFFS / "HANDOFF-1.md"
FILE.write_text("снимок\n")
LINES = HOME / ".claude" / "lineage"
LINES.mkdir()
for sid, role, num, line in ((SID, "backend", 4, LINE), (OTHER, "plan", 2, "r.zz99")):
    row = {"type": "user", "message": {"content": f"Сборка Т3, ключ реестра {role}, роль {num}. Пусковой файл: /x. Линия: "
                                                  f"{line} (поколение 1) — метка session на карточках и в очереди."}}
    (HOME / ".claude" / "projects" / SLUG / f"{sid}.jsonl").write_text(json.dumps(row, ensure_ascii=False) + "\n")
SPAWN = f"{ROOT}/eval/tools/spawn_session.sh"
CALL = f"bash {SPAWN} --handoff {FILE} --role backend"


def verdict(cmd=CALL, tool="Bash", sid=SID, cwd=ROOT, sessions=SESSIONS, control=CONTROL, **extra):
    data = {"tool_name": tool, "tool_input": {"command": cmd}, "session_id": sid, "cwd": str(cwd), **extra}
    return mg.decide(data, lambda: sessions, lambda: control, roots=[str(ROOT)])


def denied(label, hint="", **kw):
    got = verdict(**kw)
    check(label, got, True)
    if hint and hint not in str(got):
        check(f"{label}: причина в отказе — {hint!r}", got, False)


def with_env(label, hint, **env):
    old = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    denied(label, hint)
    for k, v in old.items():
        os.environ.pop(k) if v is None else os.environ.update({k: v})


check("свой наследник, точная форма", verdict(), False)

# Предел 1: только свой наследник, никакой другой роли.
denied("чужая роль", "только свой ключ", cmd=CALL.replace("--role backend", "--role plan"))
denied("вторая сессия своей роли", "только свой ключ", cmd=CALL.replace("--role backend", "--role backend-2"))
denied("без роли", "одна команда целиком", cmd=CALL.replace(" --role backend", ""))
denied("чужая сессия с этой ролью", "не линия этой сессии", sid=OTHER)
denied("сессии нет в реестре", "только свой ключ", sessions=SESSIONS[1:])
denied("имя не от своей линии", "только свой ключ", sessions=[{"sessionId": SID, "name": "taibe-backend-ab12"}])
denied("сессия без транскрипта", "нет линии", sid="0b3c2d1e-0000-4000-8000-000000000003")
denied("субагент", "не субагент", agent_id="a1")
denied("открыть роль", cmd=f"bash {SPAWN} --launch --role backend")
denied("открыть все роли", cmd=f"bash {SPAWN} --launch --roles all")
with_env("чужой продукт", "только свой ключ", TAIBE_PRODUCT="hr-helper")
with_env("чужая линия в окружении", "не линия этой сессии", TAIBE_LINEAGE="r.zz99")

# Предел 2: один наследник на сессию — метка и запись открытого окна.
HEIRS = HOME / ".claude" / "sessions" / "heirs"
HEIRS.mkdir(parents=True)
mark = HEIRS / f"{LINE}.heir"
mark.write_text("{}")
denied("метка наследника есть", "уже есть")
mark.unlink()
mark.symlink_to("/nonexistent")
denied("метка — битая ссылка", "уже есть")
mark.unlink()
child = LINES / f"{LINE}.ab12.json"
child.write_text(json.dumps({"line": f"{LINE}.ab12", "role": "backend"}))
denied("запись окна наследника есть", "уже есть")
child.write_text(json.dumps({"line": f"{LINE}.ab12", "role": "plan"}))
check("открытая этой сессией другая роль — не наследник", verdict(), False)
child.unlink()
# Метку не снять ни одной формой из линзы release (#680 B1): по имени, маской, из папки, поиском, вместе с папкой.
mark.write_text("{}")
SESS = HEIRS.parent
for form in (f"rm {mark}", f"rm -f {HEIRS}/*.heir", f"rm -f {HEIRS}/{LINE}.*", f"rm -f {HEIRS}/{LINE}.h*",
             f"cd {HEIRS} && rm -f {LINE}.*", f"cd {SESS} && rm -rf heirs", f"find {HEIRS} -name '{LINE}*' -delete",
             f"find {SESS} -name '*.heir' -delete", f"find {SESS} -name '*.heir' -exec rm {{}} +", f"rm -rf {HEIRS}",
             f"rm -rf {SESS}", f"mv {HEIRS} /tmp/x", f"mv {mark} /tmp/x", f": > {mark}",
             f"python3 -c \"import os; os.unlink('{mark}')\"",
             f"python3 -c \"import shutil; shutil.rmtree('{HEIRS}')\""):
    denied(f"метку командой не снять: {form[:70]!r}", cmd=form)
for form in (f"find {SESS} -name '*.json'", f"find {SESS} -name '*.heir' -exec cat {{}} +", f"find {ROOT} -name '*.pyc' -delete",
             f"find {LINES} -name '*.log' -delete"):
    check(f"find без стирания реестра: {form[:60]!r}", verdict(form), False)
denied("find -delete от папки над реестром", cmd=f"find {HOME} -name '{LINE}*' -delete")
denied("find -delete из папки реестра", cmd=f"cd {HEIRS} && find . -delete")
shutil.rmtree(LINES)
denied("папки линий нет — метка держит предел", "уже есть")
LINES.mkdir()
mark.unlink()

# Наследника Контроля открывает владелец: с ним ушло бы право мёржа (#680, линза coord B1).
for label, control in (("id", [SID]), ("начало id", [SID[:8]]), ("имя", ["taibe-backend-4rn2"])):
    denied(f"Контроль, в списке {label}", "право мёржа", control=(control, None))
denied("список Контроля испорчен", "не прочесть", control=([], "файл испорчен"))
check("в списке другая сессия", verdict(control=([OTHER], None)), False)

# Предел 3: пропуск из окружения роли не выключается, скрипт не перенастраивается.
with_env("SPAWN_GATE=off в окружении", "SPAWN_GATE", SPAWN_GATE="off")
with_env("свой каталог линий", "TAIBE_LINEAGE_DIR", TAIBE_LINEAGE_DIR="/tmp/x")
with_env("свой claude", "CLAUDE_BIN", CLAUDE_BIN="/tmp/x/my-claude")
with_env("BASH_ENV", "BASH_ENV", BASH_ENV="/tmp/x.sh")
denied("SPAWN_GATE=off перед командой", "одна команда целиком", cmd=f"SPAWN_GATE=off {CALL}")
denied("env перед командой", "одна команда целиком", cmd=f"env SPAWN_GATE=off {CALL}")
denied("export и запуск", "одна команда целиком", cmd=f"export SPAWN_GATE=off; {CALL}")

# Прочие формы: прежний отказ.
for tail in (" --no-retire", " --terminal print", " --dry-run", " --force", " --cwd /tmp", " --prompt-dir /tmp",
             " --product taibe", " --keep-window", " 2>&1", " | tail -3", " &", "; echo x", " && echo x", "\n", "\necho x",
             " --role backend", " $(id)", " > /tmp/x"):
    denied(f"добавка {tail!r}", "одна команда целиком", cmd=CALL + tail)
for form in (CALL.replace("bash ", "sh ", 1), CALL.replace("bash ", "zsh ", 1), CALL.replace("bash ", "bash -x ", 1),
             CALL.replace("bash ", "", 1), " " + CALL, CALL.replace(" --handoff", "  --handoff"),
             CALL.replace(SPAWN, "eval/tools/spawn_session.sh"), CALL.replace(str(FILE), f"'{FILE}'"),
             CALL.replace(SPAWN, f"{ROOT}/eval/tools/../tools/spawn_session.sh"), f"cd {ROOT} && {CALL}"):
    denied(f"форма {form[:60]!r}", "одна команда целиком", cmd=form)
denied("Monitor", "одна команда целиком", tool="Monitor")
denied("текущая папка — не основная", f"cd {ROOT}", cwd=TMP)

# Предел 4: окна ролей закрыты, как прежде.
for form in ("tmux -L agents new-window -t '=taibe:' 'claude'", "tmux -L agents send-keys -t %1 y Enter",
             "tmux -L agents capture-pane -p -t %1", "tmux -L agents kill-pane -t %3"):
    denied(form, cmd=form)

# Файл handoff: только обычный файл в папке handoff проекта.
outside = HOME / "note.md"
outside.write_text("x\n")
link = HANDOFFS / "link.md"
link.symlink_to(outside)
empty = HANDOFFS / "empty.md"
empty.write_text("")
for label, path in (("вне папки handoff", outside), ("ссылка", link), ("пустой", empty), ("нет файла", HANDOFFS / "no.md"),
                    ("выход через ..", f"{HANDOFFS}/../../../../note.md")):
    denied(f"handoff: {label}", "handoff" if label != "нет файла" else "проверка не прошла", cmd=CALL.replace(str(FILE), str(path)))

# Доверие — к содержимому, не к имени файла.

def changed(label, rel, text=None, hint="не с основной ветки"):
    p = ROOT / rel
    before = p.read_bytes() if p.exists() else None
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes((before or b"") + b"\n# x\n" if text is None else text.encode())
    denied(label, hint)
    p.write_bytes(before) if before is not None else p.unlink()


changed("скрипт правлен", "eval/tools/spawn_session.sh", hint="")  # отказ даёт разбор текста, до подсказки
changed("сосед правлен", "eval/tools/lineage.py")
changed("heir.py правлен", "eval/tools/heir.py")
changed("геном правлен", "eval/pipeline/genome/taibe/backend.json")
changed("продукты правлены", "instances/_shared.json")
changed("лишний модуль рядом", "eval/tools/json.py", "x = 1\n")
changed("лишний модуль в eval/nerve", "eval/nerve/json.py", "x = 1\n")
(ROOT / "eval/nerve/state").mkdir(exist_ok=True)
(ROOT / "eval/nerve/state/journal.jsonl").write_text("{}\n")
check("рантайм-данные без кода — не помеха", verdict(), False)
git(ROOT, "commit", "-q", "--allow-empty", "-m", "свой коммит")
denied("HEAD не влит в основную ветку", "не влит")
git(ROOT, "update-ref", "refs/remotes/origin/main", "HEAD")
git(ROOT, "reset", "-q", "--soft", "HEAD~1")
check("основная папка отстала от origin — её HEAD прошёл ревью", verdict(), False)
git(ROOT, "update-ref", "-d", "refs/remotes/origin/main")
denied("основной ветки origin нет", "не влит")

if __name__ == "__main__":
    finish(" — свой наследник")
