#!/usr/bin/env python3
"""AI Council — самопроверка цепочки ревью opencode → GLM → Claude (решение владельца 13.11). stdlib, сети нет.

Вызывается из selftest_pr_review.run: перенос прошедших частей (--resume) без повторного вызова, отметка рецензента,
классы отказов клиента opencode по stderr (не по тексту модели), пустой ответ, таймаут, memguard, нет бинарника.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from ollama import Completion


class _Proc:
    def __init__(self, code=0, out="", err="", hang=False):
        self.returncode, self.out, self.err, self.hang, self.pid = code, out, err, hang, 0

    def communicate(self, timeout=None):
        if self.hang:
            raise subprocess.TimeoutExpired("opencode", timeout or 0)
        return self.out, self.err


def _runner(proc, seen):
    def run(argv, **kw):
        prompt = Path(kw["cwd"], "review-prompt.md")
        seen.append((argv, kw.get("env", {}).get("OPENCODE_DISABLE_PROJECT_CONFIG"),
                     prompt.read_text() if prompt.exists() else None, sorted(kw.get("env", {}))))
        return proc
    return run


def _client(oc, tmp: Path, proc, seen):
    return oc.OpencodeClient(binary=sys.executable, timeout=5, lock_path=tmp / "oc.lock",
                             runner=_runner(proc, seen), killer=lambda _p: None)


def _opencode(check, gr, tmp: Path) -> None:
    import opencode_client as oc
    mg = tmp / "memguard.json"
    mg.write_text(json.dumps({"level": "ok"}))
    oc.MEMGUARD_STATE = mg
    msgs = [{"role": "system", "content": "s"}, {"role": "user", "content": "p"}]
    seen: list = []
    good = '\x1b[0m{"verdict": "accept", "findings": [], "checked": ["rate limit 429 в диффе"]}'
    res = _client(oc, tmp, _Proc(0, good), seen).chat("pr-1", "pr_review.x", "opencode-go/glm-5.3", msgs)
    check("opencode: ответ с ANSI и словами «limit 429» в тексте модели — ok, не квота",
          res.ok and res.text.startswith("{") and gr.parse_answer(res).get("verdict") == "accept"
          and seen and seen[0][1] == "1" and "--agent" in seen[0][0], res.error)
    check("opencode: промпт — файлом --file, не в argv; окружение без секретов",
          "--file" in seen[0][0] and not any("[user]\np" in a for a in seen[0][0]) and seen[0][2]
          and "[user]\np" in seen[0][2] and "GH_TOKEN" not in seen[0][3] and "HOME" in seen[0][3],
          str(seen[0][0])[:200])
    cases = [(_Proc(1, "", "Error: usage limit reached for this model"), "quota"),
             (_Proc(1, "", "Error: 429 Too Many Requests from upstream"), "provider"),
             (_Proc(1, "", "Error: insufficient memory"), "other"),
             (_Proc(1, "", "Error: not logged in. Run opencode auth login"), "config"),
             (_Proc(0, "", ""), "other"),
             (_Proc(0, "", "", hang=True), "provider"),
             (_Proc(2, "", "segfault"), "other")]
    kinds = [gr.classify_failure(_client(oc, tmp, p, []).chat("pr-1", "r", "m", msgs).error) for p, _k in cases]
    check("opencode: классы отказов по stderr — квота, 429 (временно), память ≠ квота, нет входа, пусто, таймаут, сбой",
          kinds == [k for _p, k in cases], str(kinds))
    mg.write_text(json.dumps({"level": "critical"}))
    seen = []
    res = _client(oc, tmp, _Proc(0, good), seen).chat("pr-1", "r", "m", msgs)
    check("opencode: memguard critical — не запускается, класс budget (стоп, код 3 → GLM)",
          not res.ok and not seen and gr.classify_failure(res.error) == "budget", res.error)
    mg.write_text(json.dumps({"level": "ok"}))
    res = oc.OpencodeClient(binary="opencode-нет-такого", lock_path=tmp / "oc.lock").chat("pr-1", "r", "m", msgs)
    check("opencode: не установлен — класс config (код 1, цепочка идёт к GLM)",
          gr.classify_failure(res.error) == "config", res.error)


class _Fake:
    def __init__(self, script):
        self.script, self.calls = list(script), 0

    def chat(self, *_a, **_kw):
        self.calls += 1
        return self.script.pop(0)


def _ok(verdict="accept") -> Completion:
    return Completion(True, '{"verdict": "%s", "findings": [{"severity": "minor", "where": "a.py:1", '
                            '"scenario": "s", "fix": "f"}], "checked": ["x"]}' % verdict, None, "m")


def _resume(check, gr) -> None:
    from selftest_pr_review import _sample_diff
    lenses = {"корр": {"focus": "f", "split": True}, "рес": "g", "прод": "h"}
    calls, _s, _w = gr.plan_calls(lenses, _sample_diff(), 3000)
    n_split = sum(c.lens == "корр" for c in calls)
    quota = Completion(False, "", None, "m", 0, 0, 0, "квота подписки opencode: usage limit reached")

    def run(client, prior=None, backend="glm"):
        return gr.run_review(client, calls, pr="1", model="m", prompt_of=lambda c: "p", max_tokens=100,
                             deadline_s=3600.0, log=lambda _m: None, prior=prior, backend=backend)

    first, code1 = run(_Fake([_ok()] * n_split + [quota]), backend="opencode")
    glm = _Fake([_ok("fail"), _ok()])
    second, code2 = run(glm, prior=first)
    check("цепочка: opencode упёрся в квоту (код 3), GLM доделал только непрошедшее (2 вызова), код 0",
          code1 == gr.EXIT_LIMIT and code2 == gr.EXIT_OK and glm.calls == 2 and not second["_meta"]["not_passed"]
          and second["корр"]["status"] == "ok" and len(second["корр"]["findings"]) == n_split,
          f"code1={code1} code2={code2} вызовов GLM {glm.calls}")
    check("цепочка: рецензент каждой линзы в _meta.reviewers, вердикт fail сохранён",
          second["_meta"]["reviewers"] == {"корр": ["opencode"], "рес": ["glm"], "прод": ["glm"]}
          and second["рес"]["verdict"] == "fail", str(second["_meta"]["reviewers"]))


def _lock_and_mismatch(check, gr, tmp: Path) -> None:
    import fcntl
    import opencode_client as oc
    lock = tmp / "busy.lock"
    with open(lock, "a+") as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        ticks = iter([0, 0, 10])
        client = oc.OpencodeClient(binary=sys.executable, timeout=5, lock_path=lock, clock=lambda: next(ticks),
                                   runner=_runner(_Proc(0, "{}"), []), killer=lambda _p: None)
        res = client.chat("pr-1", "r", "m", [{"role": "user", "content": "p"}])
    check("opencode: замок занят дольше таймаута — класс network (стоп звена, линзы к GLM), без повторов",
          gr.classify_failure(res.error) == "network", res.error)
    prior = {"_meta": {"pr": "7", "diff_sha": "abc"}}
    check("--resume: чужой PR, новый дифф, отчёт без diff_sha — не продолжается; тот же — продолжается",
          gr.resume_mismatch(prior, "8", "abc") and gr.resume_mismatch(prior, "7", "def")
          and gr.resume_mismatch({"_meta": {"pr": "7"}}, "7", "abc") and not gr.resume_mismatch(prior, "7", "abc"))


# Держатель замка в отдельном процессе: настоящий opencode не вызывается (OPS-61), runner-заглушка держит замок
# HOLD с и пишет имя процесса в журнал под замком — журнал и есть порядок захватов.
_CHAIN = """
import os, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import opencode_client as oc
lock, log, go, name, mg = Path(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5], Path(sys.argv[6])
oc.MEMGUARD_STATE, oc.LOCK_POLL = mg, 0.02
class Held:
    returncode, pid = 0, 0
    def communicate(self, timeout=None):
        time.sleep(0.15)
        return '{"verdict": "accept"}', ""
def runner(argv, **kw):
    with open(log, "a") as f:
        f.write(name + "\\n")
    return Held()
client = oc.OpencodeClient(binary=sys.executable, timeout=30, lock_path=lock, runner=runner, killer=lambda _p: None)
while not os.path.exists(go):
    time.sleep(0.005)
for _ in range(4):
    assert client.chat("pr-" + name, "r", "m", [{"role": "user", "content": "p"}]).ok
"""


def _fair_queue(check, tmp: Path) -> None:
    import os
    import time
    import opencode_client as oc
    here, lock, log, go = Path(__file__).resolve().parent, tmp / "fair.lock", tmp / "fair.log", tmp / "fair.go"
    script, mg = tmp / "chain.py", tmp / "memguard.json"
    script.write_text(_CHAIN)
    mg.write_text(json.dumps({"level": "ok"}))
    procs = [subprocess.Popen([sys.executable, "-I", str(script), str(here), str(lock), str(log), str(go), name,
                               str(mg)]) for name in "AB"]
    time.sleep(0.3)
    go.touch()
    codes = [p.wait(timeout=60) for p in procs]
    order = log.read_text().split() if log.exists() else []
    repeats = sum(a == b for a, b in zip(order, order[1:]))
    check("opencode: две цепочки в отдельных процессах чередуются 1:1 по вызовам, без паузы в раннере (OPS-61)",
          codes == [0, 0] and sorted(order) == list("AAAABBBB") and repeats == 0, f"{codes} {''.join(order)}")
    check("opencode: после захватов очередь ждущих пуста", not any(lock.with_suffix(".waiters").iterdir()))

    queue = tmp / "dead.waiters"
    queue.mkdir()
    gone = subprocess.Popen([sys.executable, "-c", "pass"])
    gone.wait()
    dead = queue / f"{1:020d}-{gone.pid}"
    dead.touch()
    client = oc.OpencodeClient(binary=sys.executable, timeout=5, lock_path=tmp / "dead.lock",
                               runner=_runner(_Proc(0, "{}"), []), killer=lambda _p: None)
    began = time.monotonic()
    res = client.chat("pr-1", "r", "m", [{"role": "user", "content": "p"}])
    check("opencode: метка мёртвого процесса не держит замок и убирается",
          res.ok and time.monotonic() - began < oc.LOCK_POLL and not dead.exists(), res.error)

    queue = tmp / "stale.waiters"
    queue.mkdir()
    alive = queue / f"{1:020d}-{os.getpid()}"
    alive.touch()
    seen = []
    client = oc.OpencodeClient(binary=sys.executable, timeout=5, lock_path=tmp / "stale.lock",
                               runner=_runner(_Proc(0, "{}"), seen), killer=lambda _p: None)
    res = client.chat("pr-1", "r", "m", [{"role": "user", "content": "p"}])
    check("opencode: метка старше 2 × timeout с живым pid не держит очередь и убирается (OPS-66)",
          res.ok and len(seen) == 1 and not alive.exists(), res.error)

    queue = tmp / "fresh.waiters"
    queue.mkdir()
    fresh = queue / f"{time.monotonic_ns():020d}-{os.getpid()}"
    fresh.touch()
    poll, ymax = oc.LOCK_POLL, oc.YIELD_MAX
    oc.LOCK_POLL, oc.YIELD_MAX = 0.005, 0.05
    try:
        started = time.monotonic()
        client = oc.OpencodeClient(binary=sys.executable, timeout=30, lock_path=tmp / "fresh.lock",
                                   runner=_runner(_Proc(0, "{}"), []), killer=lambda _p: None)
        res = client.chat("pr-1", "r", "m", [{"role": "user", "content": "p"}])
        elapsed = time.monotonic() - started
    finally:
        oc.LOCK_POLL, oc.YIELD_MAX = poll, ymax
    check("opencode: свежая живая чужая метка задерживает не дольше YIELD_MAX (OPS-66)",
          res.ok and elapsed >= 0.04 and elapsed < 2.0, f"{elapsed:.2f} {res.error}")


_CHAIN_FIFO = """
import os, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import opencode_client as oc
lock, log, go, name, mg, delay = Path(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5], Path(sys.argv[6]), float(sys.argv[7])
oc.MEMGUARD_STATE, oc.LOCK_POLL, oc.YIELD_MAX = mg, 0.01, 0.05
class Held:
    returncode, pid = 0, 0
    def communicate(self, timeout=None):
        time.sleep(0.15)
        return '{"verdict": "accept"}', ""
def runner(argv, **kw):
    with open(log, "a") as f:
        f.write(name + "\\n")
    return Held()
client = oc.OpencodeClient(binary=sys.executable, timeout=30, lock_path=lock, runner=runner, killer=lambda _p: None)
while not os.path.exists(go):
    time.sleep(0.005)
time.sleep(delay)
for _ in range(4):
    assert client.chat("pr-" + name, "r", "m", [{"role": "user", "content": "p"}]).ok
"""


def _fifo_three(check, tmp: Path) -> None:
    import os
    import time
    import opencode_client as oc
    here = Path(__file__).resolve().parent
    lock, log, go = tmp / "fifo.lock", tmp / "fifo.log", tmp / "fifo.go"
    script, mg = tmp / "fifo_chain.py", tmp / "fifo-memguard.json"
    script.write_text(_CHAIN_FIFO)
    mg.write_text(json.dumps({"level": "ok"}))
    procs = []
    for name, delay in (("A", "0"), ("B", "0.03"), ("C", "0.06")):
        procs.append(subprocess.Popen([sys.executable, "-I", str(script), str(here), str(lock), str(log), str(go),
                                       name, str(mg), delay]))
    time.sleep(0.2)
    go.touch()
    codes = [p.wait(timeout=60) for p in procs]
    order = log.read_text().split() if log.exists() else []
    check("OPS-66: три цепочки × 4 вызова при удержании дольше YIELD_MAX — строгий FIFO (ABCABCABCABC)",
          codes == [0, 0, 0] and "".join(order) == "ABCABCABCABC", f"{codes} {''.join(order)}")
    check("OPS-66: после захватов очередь ждущих пуста", not any(lock.with_suffix(".waiters").iterdir()))

    fresh = tmp / "fifo-now.waiters"
    fresh.mkdir()
    old = fresh / f"{time.monotonic_ns() - 11 * 10**9:020d}-{os.getpid()}"
    old.touch()
    mine = fresh / f"{time.monotonic_ns():020d}-{os.getpid()}"
    mine.touch()
    check("OPS-66: метка старше 2 × timeout не считается ждущей",
          not oc.OpencodeClient(timeout=5)._older_waiters(mine) and not old.exists())
    mine.unlink(missing_ok=True)


def _host(check, tmp: Path) -> None:
    """OPS-56: без TAIBE_HOST_ROOT review_chain.sh берёт хост из instances/, а не ищет базу в папке слоя."""
    import os
    import shutil
    root = tmp / "chain-host"
    (root / "infra/ai-council").mkdir(parents=True)
    (root / "eval/nerve").mkdir(parents=True)
    shutil.copy(Path(__file__).with_name("review_chain.sh"), root / "infra/ai-council")
    (root / "infra/ai-council/glm_pr_review.py").write_text(
        "import os\nprint('host=' + os.environ.get('TAIBE_HOST_ROOT', '-'))\n")
    products = root / "eval/nerve/products.py"

    def chain(host=None, products_rc=0):
        products.write_text(f"import sys\nprint('/instances/host')\nsys.exit({products_rc})\n")
        env = {k: v for k, v in os.environ.items() if k != "TAIBE_HOST_ROOT"}
        env["REVIEW_CHAIN_FORCE"] = "glm"
        if host is not None:
            env["TAIBE_HOST_ROOT"] = host
        p = subprocess.run(["bash", str(root / "infra/ai-council/review_chain.sh"), "1", str(tmp / "rc.json")],
                           capture_output=True, text=True, env=env, cwd="/", timeout=30)
        return p.returncode, p.stdout.strip()

    got = [chain(), chain(host=""), chain(host="/env/host"), chain(products_rc=1)]
    check("review_chain: без TAIBE_HOST_ROOT (и с пустой) — хост из instances/, заданный — как есть; "
          "instances/ сломан — код 1 до вызова GLM",
          got == [(0, "host=/instances/host"), (0, "host=/instances/host"), (0, "host=/env/host"), (1, "")],
          str(got))

    # OPS-115: кредиты GLM — до первого вызова модели; размер диффа — из плана (--dry-run), цена PR — в журнал.
    calls, gate = tmp / "chain-calls.txt", tmp / "glm_quota_stub.py"
    (root / "infra/ai-council/glm_pr_review.py").write_text(
        f"import sys\nopen({str(calls)!r}, 'a').write('review ' + ' '.join(sys.argv[1:]) + '\\n')\n"
        "print('план: 4 линз, 12 вызовов; дифф 41084 симв., файлов 11' if '--dry-run' in sys.argv else 'ok')\n")

    def gated(can_rc, extra=None):
        calls.write_text("")
        gate.write_text(f"import subprocess, sys\nopen({str(calls)!r}, 'a').write('quota ' + ' '.join(sys.argv[1:]) + '\\n')\n"
                        f"if {can_rc}:\n    sys.exit({can_rc})\n"
                        "a = sys.argv[1:]\n"
                        "rc = subprocess.call(a[a.index('--') + 1:]) if a[0] == 'run' else 0\n"
                        f"open({str(calls)!r}, 'a').write('quota end\\n')\n"
                        "sys.exit(rc)\n")
        env = {k: v for k, v in os.environ.items() if k != "TAIBE_HOST_ROOT"}
        env.update(REVIEW_CHAIN_FORCE="glm", GLM_QUOTA_PY=str(gate), TAIBE_HOST_ROOT="/env/host", **(extra or {}))
        p = subprocess.run(["bash", str(root / "infra/ai-council/review_chain.sh"), "1", str(tmp / "rc.json")],
                           capture_output=True, text=True, env=env, cwd="/", timeout=30)
        seen = calls.read_text().splitlines()
        return p.returncode, seen, [s for s in seen if s.startswith("review ") and "--dry-run" not in s]

    # Формат строки плана настоящего glm_pr_review.py — тот, что разбирает sed цепочки (размер диффа для цены PR).
    import re
    diff = tmp / "plan.diff"
    diff.write_text("diff --git a/x.py b/x.py\n--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-a\n+b\n")
    (tmp / "plan-body.txt").write_text("b")
    real_plan = subprocess.run([sys.executable, str(Path(__file__).with_name("glm_pr_review.py")), "1",
                                str(tmp / "plan.json"), "--dry-run", "--diff-file", str(diff),
                                "--body-file", str(tmp / "plan-body.txt")],
                               capture_output=True, text=True, timeout=60, env={**os.environ, "GH_REPO": "o/r"})
    sed = r"дифф \([0-9][0-9]*\) симв" in (root / "infra/ai-council/review_chain.sh").read_text() or None
    sizes = re.findall(r"дифф ([0-9]+) симв", real_plan.stdout)
    check("review_chain: размер диффа разбирается из плана настоящего glm_pr_review.py --dry-run",
          real_plan.returncode == 0 and sed is not None and len(sizes) == 1 and int(sizes[0]) > 0,
          f"rc={real_plan.returncode} {sizes} {real_plan.stdout[-200:]} {real_plan.stderr[-200:]}")

    code, seen, real = gated(3)
    check("review_chain: кредитов GLM не хватит или GLM занят (run → 3) — код 3, модель не вызвана, размер — из плана",
          code == 3 and not real and any(s.startswith("quota run --kind pr --peak-ok --label pr-") and
                                         "--size 41084 -- python3" in s for s in seen), f"{code} {seen}")
    code, seen, real = gated(0)
    runs = [s for s in seen if s.startswith("quota run")]
    check("review_chain: кредиты есть — ревью GLM идёт внутри run (под замком и журналом), один вызов",
          code == 0 and len(real) == 1 and "--backend glm" in real[0] and len(runs) == 1
          and seen.index(runs[0]) < seen.index(real[0]) < seen.index("quota end"), f"{code} {seen}")
    _code, seen, _real = gated(0, {"GLM_PEAK_OK": "0"})
    runs_batch = [s for s in seen if s.startswith("quota run")]
    check("review_chain: пакет (GLM_PEAK_OK=0) — run без --peak-ok, одиночное ревью — с ним",
          len(runs_batch) == 1 and "--peak-ok" not in runs_batch[0] and "--peak-ok" in runs[0], f"{runs_batch} {runs}")


def _opencode_model(check, tmp: Path) -> None:
    """OPS-171: снятая модель в OPENCODE_REVIEW_MODEL не останавливает цепочку — предупреждение и умолчание."""
    import os
    import shutil
    root = tmp / "chain-model"
    (root / "infra/ai-council").mkdir(parents=True)
    shutil.copy(Path(__file__).with_name("review_chain.sh"), root / "infra/ai-council")
    calls = tmp / "model-calls.txt"
    (root / "infra/ai-council/glm_pr_review.py").write_text(
        f"import sys\nopen({str(calls)!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n")
    bin_dir = tmp / "oc-bin"
    bin_dir.mkdir()
    oc = bin_dir / "opencode"
    oc.write_text('#!/usr/bin/env bash\nif [ "$1" = models ]; then\n'
                  '  [ -n "${OC_STUB_HANG:-}" ] && exec sleep 30\n'
                  '  printf "opencode-go/glm-5.3\\nopencode-go/other\\n"\nfi\nexit 0\n')
    oc.chmod(0o755)

    def chain(model, extra=None):
        calls.write_text("")
        env = {k: v for k, v in os.environ.items() if k != "TAIBE_HOST_ROOT"}
        env.update(REVIEW_CHAIN_FORCE="opencode", REVIEW_INKLING="0", TAIBE_HOST_ROOT="/env/host",
                   OPENCODE_REVIEW_MODEL=model, PATH=f"{bin_dir}:{env.get('PATH', '')}", **(extra or {}))
        p = subprocess.run(["bash", str(root / "infra/ai-council/review_chain.sh"), "1", str(tmp / "model.json")],
                           capture_output=True, text=True, env=env, cwd="/", timeout=30)
        return p.returncode, p.stderr, calls.read_text().split()

    code, err, argv = chain("opencode-go/beam-free")
    check("OPS-171: модели нет в opencode models — предупреждение с её именем и вызов с моделью по умолчанию",
          code == 0 and "opencode-go/beam-free" in err and "opencode-go/glm-5.3" in argv
          and "opencode-go/beam-free" not in argv, f"{code} {err} {argv}")
    code, err, argv = chain("opencode-go/other")
    check("OPS-171: доступная модель из окружения используется как раньше — без предупреждения",
          code == 0 and "opencode-go/other" in argv and "нет в opencode models" not in err,
          f"{code} {err} {argv}")
    import time
    began = time.monotonic()
    code, err, argv = chain("opencode-go/other", {"OPENCODE_MODELS_TIMEOUT": "1", "OC_STUB_HANG": "1"})
    elapsed = time.monotonic() - began
    check("OPS-171: opencode models повис — список не ждём дольше потолка, модель из окружения идёт как есть",
          code == 0 and elapsed < 10 and "opencode-go/other" in argv and "нет в opencode models" not in err,
          f"{code} {elapsed:.1f} {err} {argv}")


def _timeouts(check, gr) -> None:
    import opencode_client as oc
    t = {b: gr._parse_args(["1", "o.json", "--backend", b]).attempt_timeout for b in ("glm", "opencode")}
    check("OPS-53: таймаут попытки по рецензенту — GLM 330, opencode свой и дольше; клиент opencode — тот же",
          t == {"glm": 330, "opencode": oc.ATTEMPT_TIMEOUT} and oc.ATTEMPT_TIMEOUT > 330
          and oc.OpencodeClient().timeout == oc.ATTEMPT_TIMEOUT, t)
    explicit = {b: gr._parse_args(["1", "o.json", "--backend", b, "--attempt-timeout", "120"]).attempt_timeout
                for b in ("glm", "opencode")}
    check("OPS-53: --attempt-timeout задан — он у обоих рецензентов", explicit == {"glm": 120, "opencode": 120}, explicit)


def run(tmp: Path, check) -> None:
    import glm_pr_review as gr
    _opencode(check, gr, tmp)
    _resume(check, gr)
    _lock_and_mismatch(check, gr, tmp)
    _fair_queue(check, tmp)
    _fifo_three(check, tmp)
    _host(check, tmp)
    _opencode_model(check, tmp)
    _timeouts(check, gr)
