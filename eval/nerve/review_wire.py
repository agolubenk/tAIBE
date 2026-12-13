# -*- coding: utf-8 -*-
"""TB-172 (S23-6): ИИ-ревью по кнопке — источник `review` прохода Нерва.

Доски ставят на PR метку `review-requested` через GitHub App (#630). Проход фильтрует открытые PR с меткой из списка
прохода GitHub (gh_source.pass_prs: своего gh pr list нет) и делает действия review_button.plan(): PR из форка — снять
метку, затем комментарий FORK_COMMENT (не снялась — без комментария, тихий повтор следующим проходом); новый PR —
запустить review_run.sh (review_batch.sh: цепочка линз GLM, вердикты — комментариями PR; в конце метка снимается, доски
по вебхуку пишут «ревью готово»); прогон дольше RUN_MAX_S — его группа процессов убита, событие координатору, второго
прогона нет.

Один прогон на продукт за раз: остальные PR ждут следующего прохода (их отметка не ставится). Отметки и pid прогона —
в state.json продукта (переживают рестарт демона). Выключить источник — `sources.review: false` в config.json.
"""
import os
import signal
import subprocess
import time

import gh_source
import review_button
import sources
from journal import NERVOUS

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER = os.path.join(HERE, "review_run.sh")
KILL_GRACE_S = 10    # сколько ждать после SIGTERM группы прогона до SIGKILL
_PROCS = {}                                     # pid → Popen этого процесса демона (poll() убирает зомби)


def _labeled(repo):
    """Открытые PR с меткой ревью — фильтр списка прохода GitHub (TB-172, линза «ресурсы»: −1 запрос gh за проход).
    Ревью — только у открытого PR, список открытых его покрывает; совпадение имени метки — то же, что решает
    review_button.has_label."""
    return [p for p in gh_source.pass_prs(repo) if review_button.has_label(p)]


def _alive(pid):
    proc = _PROCS.get(pid)
    if proc is not None:
        if proc.poll() is None:
            return True
        _PROCS.pop(pid, None)
        return False
    try:                                        # прогон прежнего процесса демона (после рестарта)
        os.kill(pid, 0)
    except (OSError, TypeError, ValueError):
        return False
    return True


def _drop_fork(repo, number):
    """Метку снять до комментария (TB-172, линза «ресурсы»): не снялась — raise без комментария, тихий повтор
    следующим проходом; комментарий раньше метки спамил бы PR раз в проход, пока снятие падает."""
    code, _, err = sources.run(["gh", "pr", "edit", str(number), "--repo", repo, "--remove-label",
                                review_button.LABEL])
    if code != 0:
        raise RuntimeError(f"gh pr edit {repo}#{number} --remove-label: {err.strip()[:200]}")
    sources.run(["gh", "pr", "comment", str(number), "--repo", repo, "--body", review_button.FORK_COMMENT])


def _stop_run(run):
    """Убить группу процессов зависшего прогона (start_new_session=True: группа — сам pid) и забыть его. Сигнал —
    только pid этого процесса демона: после рестарта сохранённый pid может быть чужим, возраст тут не причина
    убивать посторонний процесс. SIGTERM, KILL_GRACE_S на выход, затем SIGKILL."""
    pid = run.get("pid")
    proc = _PROCS.pop(pid, None)
    if proc is None:
        return
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        return                                  # группы уже нет
    end = time.monotonic() + KILL_GRACE_S
    while proc.poll() is None and time.monotonic() < end:
        time.sleep(0.1)
    if proc.poll() is None:
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass


def _busy(st, run, now):
    """Жив ли прогон. Возраст записи больше RUN_MAX_S — мёртв без проверки pid (перезапуск демона: сохранённый pid
    мог быть переиспользован, а поле «at» раньше не смотрели): прогон убит, слот свободен. Свежий прогон — жив,
    пока жив его pid. Мёртвый прогон стирается из state."""
    if not run.get("pid"):
        st.pop("run", None)
        return False
    if now - run.get("at", 0) > review_button.RUN_MAX_S:
        _stop_run(run)
        st.pop("run", None)
        return False
    if _alive(run["pid"]):
        return True
    st.pop("run", None)
    return False


def _start(ctx, repo, number):
    out = os.path.join(ctx.state_dir, "review", f"{number}-{int(ctx.now.timestamp())}")
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "run.log"), "ab") as log:
        proc = subprocess.Popen(["bash", RUNNER, ctx.cfg["repo_root"], repo, out, str(number)],
                                cwd=ctx.cfg["repo_root"], stdin=subprocess.DEVNULL, stdout=log,
                                stderr=subprocess.STDOUT, start_new_session=True)
    _PROCS[proc.pid] = proc
    return proc.pid, out


def poll_review(ctx):
    """Источник `review`: число запущенных прогонов и снятых меток форка за проход."""
    repo = ctx.cfg["github"]["repo"]
    st = ctx.state.setdefault("review_button", {})
    marks = st.get("marks") or {}
    prs = _labeled(repo)
    now = ctx.now.timestamp()
    plan = review_button.plan(prs, repo, marks, now)
    busy = _busy(st, st.get("run") or {}, now)
    done = 0
    for number in plan["start"]:
        if busy:                                # один прогон за раз: этот PR — в следующем проходе
            plan["marks"].pop(str(number), None)
            continue
        pid, out = _start(ctx, repo, number)
        st["run"] = {"pr": number, "pid": pid, "out": out, "at": int(now)}
        busy = True
        done += 1
    for number in plan["fork"]:
        _drop_fork(repo, number)
        done += 1
    for number in plan["stale"]:
        ctx.emit(f"review:stale:{repo}#{number}:{marks.get(str(number))}", "review.stale", NERVOUS, ["coord"],
                 f"ИИ-ревью по кнопке {repo}#{number}: метка {review_button.LABEL} стоит дольше "
                 f"{review_button.RUN_MAX_S // 3600} ч — прогон не завершился и убит; второго нет. Проверьте "
                 f"{ctx.state_dir}/review и снимите метку", "review")
    for index in plan["unknown"]:
        number = prs[index].get("number") if isinstance(prs[index], dict) else None
        ctx.emit(f"review:unknown:{repo}#{number}", "review.unknown", NERVOUS, ["coord"],
                 f"ИИ-ревью по кнопке {repo}#{number}: gh не дал номер или репозиторий головы PR — прогона нет, "
                 f"метка стоит", "review")
    st["marks"] = plan["marks"]
    return done
