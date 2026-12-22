"""Check a leaf diff away from the tree worktree: export base_sha, apply the diff, compare files, run the gate in docker.

Spec: docs/specs/local-leaves.md (§Поток п. 6, §Безопасность и данные). The gate runs code that the model wrote and
Claude has not read yet, so it runs only in a container: no network, read-only mount of the export, no host env,
limits of memory, CPU and time. Time: `timeout -k 5` inside the container, and `docker rm -f <name>` if the docker
client itself waits too long (a killed client does not stop its container). The image is python:3.12-slim with git
(tests of eval/nerve call git); `ensure_image()` builds it once. The exit code 125 of `docker run` is a failure of
docker, not of the leaf: SandboxError. The tree worktree does not change here; `take()` copies a leaf into it.
"""
import os
import shutil
import subprocess
import uuid

import probe_rules

DEFAULT_IMAGE = "taibe-leaf-gate:py3.12"
IMAGE = os.environ.get("LOCAL_LEAVES_GATE_IMAGE", DEFAULT_IMAGE)
DOCKERFILE = ("FROM python:3.12-slim\nRUN apt-get update && apt-get install -y --no-install-recommends git "
              "&& rm -rf /var/lib/apt/lists/*\n")
GIT_ID = ["-c", "user.email=dispatcher@local", "-c", "user.name=local-leaves"]
KILL_GRACE_S = 5


class SandboxError(RuntimeError):
    """The sandbox itself does not work (git, tar or docker). This is not a fault of the leaf."""


def _run(args, cwd=None, inp=None, timeout=300, text=True):
    return subprocess.run(args, cwd=cwd, input=inp, capture_output=True, text=text, timeout=timeout)


def docker_ok() -> bool:
    try:
        return _run(["docker", "info", "--format", "{{.ServerVersion}}"], timeout=30).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def ensure_image() -> None:
    """Build the default gate image if docker does not have it (one time, needs network). Other images: no-op."""
    if IMAGE != DEFAULT_IMAGE or _run(["docker", "image", "inspect", IMAGE], timeout=60).returncode == 0:
        return
    r = _run(["docker", "build", "-q", "-t", IMAGE, "-"], inp=DOCKERFILE, timeout=900)
    if r.returncode != 0:
        raise SandboxError(f"docker build {IMAGE}: {r.stderr[-300:]}")


def contained(args: list, cmd: list, timeout_s: int):
    """Run `cmd` in a new named container (`args` = docker run options + image) with a time limit.

    Return (exit code, stdout, stderr). Timeout: code 124 and a note in stderr; the container is removed. Code 125 of
    docker -> SandboxError.
    """
    name = f"ll-{uuid.uuid4().hex[:12]}"
    full = ["docker", "run", "--rm", "--name", name, *args, "timeout", "-k", str(KILL_GRACE_S), str(timeout_s), *cmd]
    try:
        r = _run(full, timeout=timeout_s + KILL_GRACE_S + 30)
    except subprocess.TimeoutExpired as e:
        try:
            _run(["docker", "rm", "-f", name], timeout=60)
        except (OSError, subprocess.TimeoutExpired):
            pass
        out = e.stdout.decode(errors="replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
        return 124, out, f"\n[timeout after {timeout_s} s]"
    if r.returncode == 125:
        raise SandboxError(f"docker run: {r.stderr.strip()[-300:]}")
    if r.returncode == 124:
        return 124, r.stdout, r.stderr + f"\n[timeout after {timeout_s} s]"
    if r.returncode == 137:
        return 137, r.stdout, r.stderr + f"\n[killed: timeout after {timeout_s} s or the memory limit]"
    return r.returncode, r.stdout, r.stderr


def export(repo: str, base: str, dest: str) -> None:
    """Make `dest` a fresh git repository with the files of `base` and one commit."""
    shutil.rmtree(dest, ignore_errors=True)
    os.makedirs(dest)
    arc = _run(["git", "-C", repo, "archive", base], text=False)
    if arc.returncode != 0:
        raise SandboxError(f"git archive {base}: {arc.stderr.decode(errors='replace')[:300]}")
    tar = _run(["tar", "-x", "-C", dest], inp=arc.stdout, text=False)
    if tar.returncode != 0:
        raise SandboxError(f"tar: {tar.stderr.decode(errors='replace')[:300]}")
    for cmd in (["git", "init", "-q", "."], ["git", "add", "-A"], ["git", *GIT_ID, "commit", "-qm", f"base {base}"]):
        r = _run(cmd, cwd=dest)
        if r.returncode != 0:
            raise SandboxError(f"{' '.join(cmd)}: {r.stderr[:300]}")


def apply(dest: str, diff_path: str):
    """Apply the diff: strict first, then with --recount (a model often miscounts hunk lines).

    Return ("strict" | "recount", "") or (None, the error text of git apply).
    """
    for flags in ([], ["--recount"]):
        if _run(["git", "apply", "--check", *flags, diff_path], cwd=dest).returncode == 0:
            r = _run(["git", "apply", *flags, diff_path], cwd=dest)
            if r.returncode == 0:
                return ("strict" if not flags else "recount"), ""
    return None, _run(["git", "apply", "--check", "--recount", diff_path], cwd=dest).stderr.strip()


def changed(dest: str) -> list:
    """Sorted paths that differ from the base commit, untracked files included (both sides of a rename)."""
    st = _run(["git", "status", "--porcelain", "--untracked-files=all"], cwd=dest).stdout
    out = set()
    for line in st.splitlines():
        for p in line[3:].split(" -> "):
            out.add(p.strip().strip('"'))
    return sorted(out)


def gate(dest: str, cmd: str, timeout_s: int = 600):
    """Run `cmd` in the container over `dest`. Return (exit code, log). A timeout gives code 124."""
    args = ["--network", "none", "--memory", "1g", "--cpus", "1", "--pids-limit", "256",
            "--read-only", "--tmpfs", "/tmp", "--user", "65534:65534", "--security-opt", "no-new-privileges",
            "-e", "PYTHONDONTWRITEBYTECODE=1", "-e", "HOME=/tmp", "-v", f"{os.path.abspath(dest)}:/w:ro", "-w", "/w",
            IMAGE]
    rc, out, err = contained(args, ["sh", "-c", cmd], timeout_s)
    return rc, out + err


def check_files(repo: str, base: str, files: dict, allowed: list, gate_cmd: str, workdir: str,
                timeout_s: int = 600) -> dict:
    """One attempt with whole files from the model: export, write, compare files, diff, gate.

    Return {"step": "extra_file" (+ "extra") | "gate_fail" | "gate_ok", "diff", "files", "gate_rc", "log"}. The
    diff is `git diff` of the export against base (new files included): the lenses review it and a retry shows it.
    """
    extra = sorted(p for p in files if p not in allowed)
    if extra:
        return {"step": "extra_file", "extra": extra}
    dest = os.path.join(workdir, "export")
    export(repo, base, dest)
    root = os.path.realpath(dest)
    for rel, text in files.items():
        path = os.path.realpath(os.path.join(root, rel))
        if not path.startswith(root + os.sep):
            return {"step": "extra_file", "extra": [rel]}
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
    changed_now = changed(dest)
    _run(["git", "add", "-A"], cwd=dest)
    diff = _run(["git", "diff", "--cached", "HEAD"], cwd=dest).stdout
    _run(["git", "reset", "-q"], cwd=dest)
    with open(os.path.join(workdir, "leaf.diff"), "w", encoding="utf-8") as fh:
        fh.write(diff)
    rc, log = gate(dest, gate_cmd, timeout_s)
    with open(os.path.join(workdir, "gate.log"), "w", encoding="utf-8") as fh:
        fh.write(log)
    return {"step": "gate_ok" if rc == 0 else "gate_fail", "diff": diff, "files": changed_now, "gate_rc": rc,
            "log": log}


def check(repo: str, base: str, diff_text: str, allowed: list, gate_cmd: str, workdir: str,
          timeout_s: int = 600) -> dict:
    """One attempt: export, apply, compare files, gate. Return a dict with "step":

    "bad_diff" (+ "reason"), "extra_file" (+ "extra"), "gate_fail" or "gate_ok" (+ "gate_rc", "log").
    The export stays in `workdir/export` for the review by Claude.
    """
    dest = os.path.join(workdir, "export")
    diff_path = os.path.join(workdir, "leaf.diff")
    with open(diff_path, "w", encoding="utf-8") as fh:
        fh.write(diff_text)
    export(repo, base, dest)
    mode, err = apply(dest, diff_path)
    if not mode:
        return {"step": "bad_diff", "reason": "the diff does not apply: " + err[:600]}
    files = changed(dest)
    extra = [p for p in files if p not in allowed]
    if extra:
        return {"step": "extra_file", "apply": mode, "extra": extra}
    rc, log = gate(dest, gate_cmd, timeout_s)
    with open(os.path.join(workdir, "gate.log"), "w", encoding="utf-8") as fh:
        fh.write(log)
    return {"step": "gate_ok" if rc == 0 else "gate_fail", "apply": mode, "files": files, "gate_rc": rc, "log": log}


def probe(dest: str, code: str, module_dir: str, name: str, timeout_s: int = 120):
    """Run a lens probe in the container over the export. Return (confirmed, output tail).

    The probe file goes to `<dest>/.probes/<name>.py` (host side, before the read-only mount). Confirmed means the
    last line of stdout is exactly DEFECT; a crash of the probe itself is not a confirmation. A probe that turns its
    own crash into DEFECT (`probe_rules.probe_refusal`, OPS-114) does not run. The module folder and the repository
    root are on sys.path: `import a` and `import pkg.a` both work.
    """
    why = probe_rules.probe_refusal(code)
    if why:
        return False, f"[probe refused: {why}]"
    pdir = os.path.join(dest, ".probes")
    os.makedirs(pdir, exist_ok=True)
    header = f"import sys\nsys.path[:0] = [{('/w/' + module_dir).rstrip('/')!r}, '/w']\n"
    with open(os.path.join(pdir, f"{name}.py"), "w", encoding="utf-8") as fh:
        fh.write(header + code + "\n")
    args = ["--network", "none", "--memory", "512m", "--cpus", "1", "--pids-limit", "64",
            "--read-only", "--tmpfs", "/tmp", "--user", "65534:65534", "--security-opt", "no-new-privileges",
            "-e", "PYTHONDONTWRITEBYTECODE=1", "-e", "HOME=/tmp", "-v", f"{os.path.abspath(dest)}:/w:ro", "-w", "/w",
            IMAGE]
    rc, out, err = contained(args, ["python3", "-I", f".probes/{name}.py"], timeout_s)
    tail = "\n".join((out + err).splitlines()[-5:])
    if rc in (124, 137):
        return False, "[probe not run: killed] " + tail
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    return bool(lines) and lines[-1] == "DEFECT", tail


def take(export_dir: str, files: list, worktree: str) -> list:
    """Copy the leaf files from the export into the tree worktree. Return the copied paths.

    Only paths from `files`; a path outside the worktree -> SandboxError. A file that the diff deleted is deleted.
    """
    root = os.path.realpath(worktree)
    done = []
    for rel in files:
        dst = os.path.realpath(os.path.join(root, rel))
        if not dst.startswith(root + os.sep):
            raise SandboxError(f"path outside the worktree: {rel}")
        src = os.path.join(export_dir, rel)
        if os.path.exists(src):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copyfile(src, dst)
        elif os.path.exists(dst):
            os.remove(dst)
        done.append(rel)
    return done
