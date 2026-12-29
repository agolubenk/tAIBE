"""Machine headroom gates for the conveyor (stdlib only).

memory_pressure (macOS) gives the system-wide free memory percentage; load average per core is
os.getloadavg() / cpu_count. Gates are advisory in the same way the repo's team tools use them.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess

MEM_RE = re.compile(r"System-wide memory free percentage:\s*(\d+)%")


def mem_free_pct():
    """Free memory % from `memory_pressure`; None when the tool or the number is unavailable."""
    mp = shutil.which("memory_pressure")
    if not mp:
        return None
    try:
        out = subprocess.run([mp], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    match = MEM_RE.search(out.stdout or "")
    return int(match.group(1)) if match else None


def load_per_core():
    try:
        load = os.getloadavg()[0]
    except OSError:
        return None
    cores = os.cpu_count() or 1
    return load / float(cores)


def local_ok(cfg):
    """Is the Mac healthy enough to start one more local thread? Memory and load must both be in range."""
    gate = cfg.get("gates") or {}
    threshold = gate.get("local_min_mem_free_pct")
    mem = mem_free_pct()
    if mem is not None and threshold is not None and mem < int(threshold):
        return False
    load_max = gate.get("local_max_load_per_core")
    load = load_per_core()
    if load is not None and load_max is not None and load > float(load_max):
        return False
    return True


def glm_ok(cfg):
    """(ok, why): does the Mac have enough headroom for a GLM review job right now?"""
    gate = cfg.get("gates") or {}
    mem = mem_free_pct()
    mem_min = gate.get("glm_min_mem_free_pct")
    if mem is not None and mem_min is not None and mem < int(mem_min):
        return False, "память свободна %d%% < %d%%" % (mem, int(mem_min))
    load = load_per_core()
    load_max = gate.get("glm_max_load_per_core")
    if load is not None and load_max is not None and load > float(load_max):
        return False, "нагрузка %.2f/ядро > %.2f" % (load, float(load_max))
    return True, "ok"
