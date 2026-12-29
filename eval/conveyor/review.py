"""Optional GLM reviewer of the conveyor: the repo's own GLM PR review on Z.AI (glm_pr_review.py --backend glm),
started only when the Mac has headroom and the GLM Coding Plan has credits for the diff.

The owui backend (ai.hrherm-v2.com) is not used and review_chain.sh is not called — that host is down and the
chain starts with owui. One GLM job at a time on the Mac: glm_quota.py run holds the shared job lock.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path


def pr_diff_chars(repo, pr, cwd=None):
    """Size of the PR diff in characters (gh pr diff); 0 when unknown."""
    try:
        out = subprocess.run(["gh", "pr", "diff", str(pr), "--repo", repo],
                             capture_output=True, text=True, timeout=90, cwd=cwd)
    except (OSError, subprocess.TimeoutExpired):
        return 0
    if out.returncode != 0:
        return 0
    return len(out.stdout or "")


def quota_can(root, chars, env=None):
    """(ok, reason): the GLM plan has credits for one PR review of this size (`glm_quota.py can`)."""
    script = Path(root) / ".claude" / "scripts" / "glm_quota.py"
    if not script.is_file():
        return False, "нет .claude/scripts/glm_quota.py"
    try:
        out = subprocess.run(
            [sys.executable, "-I", str(script), "can", "--kind", "pr", "--size", str(int(chars))],
            capture_output=True, text=True, timeout=40, cwd=str(root), env=env,
        )
    except (OSError, subprocess.TimeoutExpired) as err:
        return False, "квота GLM: %s" % err
    if out.returncode == 0:
        return True, "ok"
    reason = " ".join((out.stderr or out.stdout or "").strip().split())
    return False, (reason[:200] or "квота GLM: код %s" % out.returncode)


def start_review(cfg, root, pr, out_path, chars, log_path=None, env=None):
    """Start `glm_pr_review.py --backend glm` under the single-job GLM lock. Returns the Popen handle."""
    root = Path(root)
    env = dict(env or os.environ)
    env["TAIBE_HOST_ROOT"] = env.get("TAIBE_HOST_ROOT") or str(root)
    quota = root / ".claude" / "scripts" / "glm_quota.py"
    review = root / "infra" / "ai-council" / "glm_pr_review.py"
    cmd = [
        sys.executable, "-I", str(quota), "run", "--kind", "pr", "--size", str(int(chars)),
        "--label", "conveyor-pr-%s" % pr, "--",
        sys.executable, "-I", str(review), str(pr), str(out_path),
        "--repo", cfg.get("repo", "agolubenk/taibe"), "--backend", "glm",
    ]
    log = open(log_path, "ab") if log_path else None
    try:
        return subprocess.Popen(cmd, cwd=str(root), env=env,
                                stdout=log if log else subprocess.DEVNULL, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL, start_new_session=True)
    finally:
        if log:
            log.close()


def _brief(finding):
    severity = finding.get("severity") or "?"
    where = finding.get("where") or "?"
    scenario = str(finding.get("scenario") or "").strip().replace("\n", " ")[:280]
    fix = str(finding.get("fix") or "").strip().replace("\n", " ")[:200]
    text = "- [%s] %s — %s" % (severity, where, scenario)
    return text + (" → %s" % fix if fix else "")


def read_verdict(out_path):
    """Summarise a glm_pr_review report → (verdict, summary); verdict: accept|fail|incomplete|unknown."""
    try:
        data = json.loads(Path(out_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "unknown", "отчёта нет"
    if not isinstance(data, dict):
        return "unknown", "отчёт не объект"
    meta = data.get("_meta") or {}
    not_passed = meta.get("not_passed") or []
    verdicts, findings, lenses = [], [], 0
    for lens, rec in data.items():
        if lens == "_meta" or not isinstance(rec, dict):
            continue
        lenses += 1
        for part in rec.get("parts") or []:
            if part.get("ok") and part.get("verdict"):
                verdicts.append(part["verdict"])
        for f in rec.get("findings") or []:
            if isinstance(f, dict):
                findings.append(f)
    if any(v == "fail" for v in verdicts):
        verdict = "fail"
    elif not_passed:
        verdict = "incomplete"
    elif verdicts:
        verdict = "accept"
    else:
        verdict = "unknown"
    summary = "ревью GLM (backend %s): %s; линз %d, находок %d" % (meta.get("backend", "glm"), verdict, lenses, len(findings))
    if findings:
        summary += "\n" + "\n".join(_brief(f) for f in findings[:8])
    if not_passed:
        summary += "\nне прошли части: " + ", ".join(str(x) for x in not_passed[:5])
    return verdict, summary
