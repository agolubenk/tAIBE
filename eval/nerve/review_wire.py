# -*- coding: utf-8 -*-
"""TB-172 (S23-6): ИИ-ревью по кнопке — источник `review` прохода Нерва.

Доски ставят на PR метку `review-requested` через GitHub App (#630). Проход фильтрует открытые PR с меткой из списка
прохода GitHub (gh_source.pass_prs: своего gh pr list нет) и делает действия review_button.plan(): PR из форка — снять
метку, затем комментарий FORK_COMMENT (не снялась — без комментария, тихий повтор следующим проходом); новый PR —
запустить review_run.sh (review_batch.sh: цепочка линз GLM, вердикты — комментариями PR; в конце метка снимается, доски
по вебхуку пишут «ревью готово»); прогон дольше RUN_MAX_S — его группа процессов убита; метка осталась без прогона —
событие координатору, метка снята, комментарий LOST_COMMENT: кнопку можно нажать снова.

Один прогон на продукт за раз: остальные PR ждут следующего прохода (их отметка не ставится). Отметки и pid прогона —
в state.json продукта (переживают рестарт демона). Выключить источник — `sources.review: false` в config.json.
"""
import os
import shutil
import signal
import subprocess
import time

import gh_source
import review_button
import sources
from journal import NERVOUS

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER = os.path.join(HERE, "review_run.sh")
KILL_GRACE_S = 10    # сколько ждать выхода группы прогона после каждого сигнала
END_GRACE_S = 300    # прогон закончился, а метка стоит: список прохода мог быть прочитан до её снятия
KEEP_RUNS = 20       # журналов прогонов на продукт
LOST_COMMENT = "ИИ-ревью по кнопке не завершилось. Метка снята — нажмите кнопку ещё раз."
_PROCS = {}                                     # pid → Popen этого процесса демона (poll() убирает зомби)


def _ours(run):
    """Прогон прежнего процесса демона: pid мог достаться чужому процессу, поэтому сверяется его команда — наш
    review_run.sh с папкой этого прогона."""
    if not isinstance(run.get("pid"), int) or not run.get("out"):
        return False
    code, out, _ = sources.run(["ps", "-ww", "-o", "command=", "-p", str(run["pid"])])
    return code == 0 and RUNNER in out and run["out"] in out


def _alive(run):
    proc = _PROCS.get(run["pid"])
    if proc is None:
        return _ours(run)
    if proc.poll() is None:
        return True
    _PROCS.pop(run["pid"], None)
    return False


def _drop_fork(repo, number):
    """Метку снять до комментария (TB-172, линза «ресурсы»): не снялась — raise без комментария, тихий повтор
    следующим проходом; комментарий раньше метки спамил бы PR раз в проход, пока снятие падает."""
    code, _, err = sources.run(["gh", "pr", "edit", str(number), "--repo", repo, "--remove-label",
                                review_button.LABEL])
    if code != 0:
        raise RuntimeError(f"gh pr edit {repo}#{number} --remove-label: {err.strip()[:200]}")
    sources.run(["gh", "pr", "comment", str(number), "--repo", repo, "--body", review_button.FORK_COMMENT])


def _stop_run(run):
    """Убить группу процессов зависшего прогона (start_new_session=True: группа — сам pid): SIGTERM, KILL_GRACE_S на
    выход, затем SIGKILL. Чужому процессу с тем же pid (после рестарта демона) сигнала нет."""
    if not _alive(run):
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(run["pid"], sig)
        except OSError:
            break                               # группы уже нет
        end = time.monotonic() + KILL_GRACE_S
        while _alive(run) and time.monotonic() < end:
            time.sleep(0.1)
        if not _alive(run):
            break
    _PROCS.pop(run["pid"], None)


def _busy(st, now):
    """Идёт ли прогон. Старше RUN_MAX_S — убит. Закончившийся стирается, время конца — в st["ended"]: метку снимает сам
    прогон, а если она осталась, её снимет _lost."""
    run = st.get("run")
    if not run:
        return False
    if now - run.get("at", 0) > review_button.RUN_MAX_S:
        _stop_run(run)
    elif _alive(run):
        return True
    st.pop("run")
    st.setdefault("ended", {})[str(run.get("pr"))] = int(now)
    return False


def _lost(st, plan, now):
    """PR, у которых метка стоит, а прогона уже нет: он закончился больше END_GRACE_S назад (крах, метка не снялась)
    или отметке больше RUN_MAX_S. Записи о конце прогона без метки забываются."""
    ended = {k: at for k, at in (st.get("ended") or {}).items() if k in st["marks"]}
    st["ended"] = ended
    return sorted(set(plan["stale"]) | {int(k) for k, at in ended.items() if now - at > END_GRACE_S})


def _release(ctx, repo, st, number):
    """Вернуть кнопку: событие координатору (одно на нажатие — ключ с отметкой), снять метку, сказать в PR. Метка не
    снялась — отметка остаётся, повтор следующим проходом без комментария."""
    key = str(number)
    ctx.emit(f"review:stale:{repo}#{number}:{st['marks'][key]}", "review.stale", NERVOUS, ["coord"],
             f"ИИ-ревью по кнопке {repo}#{number}: прогон не завершился. Нерв снимает метку {review_button.LABEL}, "
             f"второго прогона нет. Журнал — {ctx.state_dir}/review", "review")
    code, _, _ = sources.run(["gh", "pr", "edit", key, "--repo", repo, "--remove-label", review_button.LABEL])
    if code != 0:
        return 0
    st["marks"].pop(key)
    st["ended"].pop(key, None)
    sources.run(["gh", "pr", "comment", key, "--repo", repo, "--body", LOST_COMMENT])
    return 1


def _prune(root):
    """Журналы прогонов: остаются KEEP_RUNS последних (имя — «<PR>-<время>»)."""
    names = sorted((n for n in os.listdir(root) if n.rpartition("-")[2].isdigit()),
                   key=lambda n: int(n.rpartition("-")[2]))
    for name in names[:-KEEP_RUNS]:
        shutil.rmtree(os.path.join(root, name), ignore_errors=True)


def _start(ctx, repo, number):
    out = os.path.join(ctx.state_dir, "review", f"{number}-{int(ctx.now.timestamp())}")
    os.makedirs(out, exist_ok=True)
    _prune(os.path.dirname(out))
    with open(os.path.join(out, "run.log"), "ab") as log:
        proc = subprocess.Popen(["bash", RUNNER, ctx.cfg["repo_root"], repo, out, str(number)],
                                cwd=ctx.cfg["repo_root"], stdin=subprocess.DEVNULL, stdout=log,
                                stderr=subprocess.STDOUT, start_new_session=True)
    _PROCS[proc.pid] = proc
    return proc.pid, out


def poll_review(ctx):
    """Источник `review`: число запущенных прогонов и снятых меток за проход."""
    repo = ctx.cfg["github"]["repo"]
    st = ctx.state.setdefault("review_button", {})
    marks = st.get("marks") or {}
    listed = gh_source.pass_prs(repo)
    if listed is None:                          # GitHub не прочитан: отметки не трогать, иначе второй прогон
        return 0
    prs = [p for p in listed if review_button.has_label(p)]
    now = ctx.now.timestamp()
    plan = review_button.plan(prs, repo, marks, now)
    busy = _busy(st, now)
    st["marks"] = plan["marks"]                 # до вызовов gh: сбой одного PR не теряет отметки остальных
    lost = _lost(st, plan, now)
    done = 0
    for number in plan["start"]:
        if busy:                                # один прогон за раз: этот PR — в следующем проходе
            st["marks"].pop(str(number), None)
            continue
        pid, out = _start(ctx, repo, number)
        st["run"] = {"pr": number, "pid": pid, "out": out, "at": int(now)}
        busy = True
        done += 1
    for number in lost:
        done += _release(ctx, repo, st, number)
    for index in plan["unknown"]:
        number = prs[index].get("number")
        ctx.emit(f"review:unknown:{repo}#{number}", "review.unknown", NERVOUS, ["coord"],
                 f"ИИ-ревью по кнопке {repo}#{number}: gh не дал номер или репозиторий головы PR — прогона нет, "
                 f"метка стоит", "review")
    for number in plan["fork"]:
        _drop_fork(repo, number)
        done += 1
    return done
