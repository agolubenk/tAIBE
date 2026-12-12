# -*- coding: utf-8 -*-
"""TB-172 (S23-6): ИИ-ревью по кнопке — источник `review` прохода Нерва.

Доски ставят на PR метку `review-requested` через GitHub App (#630). Проход читает открытые PR с меткой и делает
действия review_button.plan(): PR из форка — снять метку с комментарием FORK_COMMENT; новый PR — запустить
review_run.sh (review_batch.sh: цепочка линз GLM, вердикты — комментариями PR; в конце метка снимается, доски по
вебхуку пишут «ревью готово»); метка дольше RUN_MAX_S — событие координатору, второго прогона нет.

Один прогон на продукт за раз: остальные PR ждут следующего прохода (их отметка не ставится). Отметки и pid прогона —
в state.json продукта (переживают рестарт демона). Выключить источник — `sources.review: false` в config.json.
"""
import json
import os
import subprocess

import review_button
import sources
from journal import NERVOUS

FIELDS = "number,labels,isCrossRepository,headRepository,headRepositoryOwner"
LIST_LIMIT = 50
HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER = os.path.join(HERE, "review_run.sh")
_PROCS = {}                                     # pid → Popen этого процесса демона (poll() убирает зомби)


def _labeled(repo):
    code, out, err = sources.run(["gh", "pr", "list", "--repo", repo, "--state", "open", "--label",
                                  review_button.LABEL, "--limit", str(LIST_LIMIT), "--json", FIELDS])
    if code != 0:
        raise RuntimeError(f"gh pr list --label {review_button.LABEL} {repo}: {err.strip()[:200]}")
    return json.loads(out)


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
    sources.run(["gh", "pr", "comment", str(number), "--repo", repo, "--body", review_button.FORK_COMMENT])
    code, _, err = sources.run(["gh", "pr", "edit", str(number), "--repo", repo, "--remove-label",
                                review_button.LABEL])
    if code != 0:
        raise RuntimeError(f"gh pr edit {repo}#{number} --remove-label: {err.strip()[:200]}")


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
    run = st.get("run") or {}
    busy = bool(run.get("pid")) and _alive(run["pid"])
    if not busy:
        st.pop("run", None)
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
                 f"{review_button.RUN_MAX_S // 3600} ч — прогон не завершился; второго нет. Проверьте "
                 f"{ctx.state_dir}/review и снимите метку", "review")
    for index in plan["unknown"]:
        number = prs[index].get("number") if isinstance(prs[index], dict) else None
        ctx.emit(f"review:unknown:{repo}#{number}", "review.unknown", NERVOUS, ["coord"],
                 f"ИИ-ревью по кнопке {repo}#{number}: gh не дал номер или репозиторий головы PR — прогона нет, "
                 f"метка стоит", "review")
    st["marks"] = plan["marks"]
    return done
