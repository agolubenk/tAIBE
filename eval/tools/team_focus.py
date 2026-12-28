"""Фокус glm-code на продукт: места потолка GLM — только ролям продуктов фокуса (владелец 19.12: 4 места GLM — HR).

Файл Mac `glm-focus` в папке T.conf_dir() (не git) пишет `team_plan.py focus SLUG[,SLUG]|off`. Читают up, keep и plan
сторожа команды (team_plan.py). У Claude потолка ролей нет — фокус не действует.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import tmux_host as T  # noqa: E402


def plan(alloc, roles):
    """[(продукт, роль)] вперемешку по рангу: при потолке у каждого продукта остаются главные роли."""
    out = []
    for i in range(max(alloc.values() or [0])):
        out += [(s, roles[s][i]) for s in alloc if i < alloc[s]]
    return out


def path():
    return T.conf_dir() / "glm-focus"


def slugs():
    """Продукты фокуса (слаги через запятую или строки); нет файла, пусто или не UTF-8 — все продукты."""
    try:
        text = path().read_text(encoding="utf-8")
    except (OSError, ValueError):  # ValueError — не UTF-8: битый файл не должен останавливать сторожа
        return set()
    return {x.strip() for x in text.replace(",", "\n").splitlines() if x.strip()}


def capped(steps, hcap, roles):
    """Что держать открытым у исполнителя с потолком hcap (glm-code): первые hcap шагов плана. При фокусе — роли
    только продуктов фокуса по их рангу (coord, release, backend, frontend…), без учёта долей: иначе вперемешку 4 места
    GLM уходят координаторам и Контролю двух продуктов, и исполнителей нет (19.12). Слаг не из команды не в счёт."""
    if not hcap:
        return steps
    f = sorted(slugs() & set(roles))
    return (plan({s: len(roles[s]) for s in f}, roles) if f else steps)[:hcap]


def note(hcap, roles):
    """Строка фокуса для `team_plan.py plan`; фокус не действует — ничего."""
    f = sorted(slugs() & set(roles)) if hcap else []
    if f:
        print(f"фокус GLM Code: {', '.join(f)} — места потолка только их ролям (focus off — снять)")


def command(arg, known):
    """`team_plan.py focus ARG`; known() — слаги продуктов команды. Код выхода."""
    if arg == "off":
        path().unlink(missing_ok=True)
        print("фокус снят: места GLM Code — по доле, вперемешку по продуктам")
        return 0
    want, names = [x.strip() for x in arg.split(",") if x.strip()], set(known())
    if not want or set(want) - names:
        print(f"focus: продукты команды — {', '.join(sorted(names))}", file=sys.stderr)
        return 2
    T.write_private(path(), "\n".join(want) + "\n")
    print(f"фокус GLM Code: {', '.join(want)} — сторож откроет их роли в течение 10 мин; лишние роли "
          "доделывают сессию без наследника")
    return 0
