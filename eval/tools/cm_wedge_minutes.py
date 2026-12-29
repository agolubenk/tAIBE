#!/usr/bin/env python3
# OPS-67 measure: minutes/day the claude-mem worker does not answer health.
# Reads ~/.claude-mem/logs/claude-mem-YYYY-MM-DD.log; wedge = WARN SYSTEM
# "Worker port is held by a listener that does not answer health"; recovery =
# "Worker available" / "Worker became ready". Strict prefixes only, so hook
# echoes of grep commands (which contain the phrase) are not counted.
import glob
import os
import re
from datetime import datetime

WEDGE = re.compile(r"^\[[^\]]+\] \[WARN \] \[SYSTEM\] Worker port is held by a listener that does not answer health")
READY = re.compile(r"^\[[^\]]+\] \[INFO \] \[SYSTEM\] Worker (?:available|became ready)")


def ts(line):
    return datetime.fromisoformat(line[1:line.index("]")])


rows = []
for path in sorted(glob.glob(os.path.expanduser("~/.claude-mem/logs/claude-mem-*.log"))):
    day = os.path.basename(path)[11:-4]
    events = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            if WEDGE.match(line):
                events.append((ts(line), "w"))
            elif READY.match(line):
                events.append((ts(line), "r"))
    episodes = []  # (start, end|None, n_wedges)
    cur = None
    for t, k in events:
        if k == "w":
            if cur is None:
                cur = [t, None, 1]
            else:
                cur[2] += 1
        elif k == "r" and cur is not None:
            cur[1] = t
            episodes.append(tuple(cur))
            cur = None
    if cur is not None:
        episodes.append(tuple(cur))
    if episodes:
        longest = max(
            (e[1] - e[0]).total_seconds() / 60 if e[1] else float("inf")
            for e in episodes
        )
        total = sum(
            (e[1] - e[0]).total_seconds() / 60
            for e in episodes
            if e[1] is not None
        )
        rows.append((day, len(episodes), round(total, 1), longest, sum(e[2] for e in episodes)))

print(f"{'day':12s} {'episodes':>8s} {'wedge_min':>9s} {'longest_min':>11s} {'wedge_lines':>11s}")
for day, n, total, longest, lines in rows:
    lg = "open" if longest == float("inf") else f"{longest:.1f}"
    print(f"{day:12s} {n:8d} {total:9.1f} {lg:>11s} {lines:11d}")
days = len(glob.glob(os.path.expanduser("~/.claude-mem/logs/claude-mem-*.log")))
clean = days - len(rows)
print(f"\nclean days (no wedge): {clean} of {days} in log window")
