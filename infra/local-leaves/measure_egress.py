#!/usr/bin/env python3
"""Замер egress-фильтра до enforce (IDEA-69): оверхед на типовом пакете и цена ложных срабатываний.

Запуск: python3 -I infra/local-leaves/measure_egress.py [--runs N] [--json]

Оверхед — время `egress.scan` на тексте типового пакета листа (спека §Сеть: 26 тыс. токенов ≈ 100 КБ), медиана N
прогонов. Типовой пакет собирается из тех же файлов, что деревья кладут в контекст листа (`context[].path` в
`trees/*.json`).

Ложные срабатывания — `egress.scan` по тексту репозитория (код, документы, данные; файлы до 200 КБ). Файл с находкой
не уходит в локальную модель: пакет листа не отправляется, лист делает Claude. Вид находки — как в `egress.scan`.
"""
import argparse
import collections
import glob
import json
import os
import statistics
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
import egress  # noqa: E402

TEXT_EXT = (".py", ".ts", ".tsx", ".md", ".json", ".sh", ".mjs")
SKIP_DIRS = {".git", "node_modules", "worktrees", "claude-plugins-official"}
MAX_FILE_BYTES = 200_000


def context_paths(root=ROOT):
    """Пути, которые деревья кладут в контекст листьев: из них состоит типовой пакет."""
    paths = []
    for f in sorted(glob.glob(os.path.join(root, "infra", "local-leaves", "trees", "*.json"))):
        try:
            with open(f, encoding="utf-8") as fh:
                tree = json.load(fh)
        except (OSError, ValueError):
            continue
        for leaf in tree.get("leaves", []):
            for item in leaf.get("context", []):
                p = item.get("path")
                if p and p not in paths:
                    paths.append(p)
    return paths


def packet_text(root=ROOT):
    """Текст типового пакета: контекстные файлы деревьев, склеенные через перевод строки."""
    parts = []
    for p in context_paths(root):
        try:
            with open(os.path.join(root, p), encoding="utf-8", errors="replace") as fh:
                parts.append(fh.read())
        except OSError:
            continue
    return "\n".join(parts)


def overhead(text, runs=20):
    """Время egress.scan на тексте: медиана и максимум за runs прогонов, мс."""
    times = []
    found = []
    for _ in range(max(1, runs)):
        started = time.perf_counter()
        found = egress.scan(text)
        times.append((time.perf_counter() - started) * 1000)
    return {"bytes": len(text.encode("utf-8")), "runs": len(times),
            "median_ms": round(statistics.median(times), 1), "max_ms": round(max(times), 1),
            "findings": len(found)}


def kind_of(finding):
    """Вид находки без номера строки: "line 3: secret openai-key" -> "secret openai-key"."""
    return finding.split(": ", 1)[-1]


def text_files(root=ROOT):
    for d, dirs, names in os.walk(root):
        dirs[:] = sorted(x for x in dirs if x not in SKIP_DIRS)
        for name in sorted(names):
            if name.endswith(TEXT_EXT):
                yield os.path.join(d, name)


def false_positives(root=ROOT):
    """egress.scan по тексту репозитория: сколько файлов он остановит и какого вида находки."""
    files = flagged_files = flagged_lines = 0
    kinds = collections.Counter()
    top = []
    for path in text_files(root):
        try:
            if os.path.getsize(path) > MAX_FILE_BYTES:
                continue
            with open(path, encoding="utf-8", errors="replace") as fh:
                text = fh.read()
        except OSError:
            continue
        files += 1
        found = egress.scan(text)
        if not found:
            continue
        flagged_files += 1
        flagged_lines += len(found)
        kinds.update(kind_of(x) for x in found)
        top.append((os.path.relpath(path, root), len(found)))
    top.sort(key=lambda x: (-x[1], x[0]))
    return {"files": files, "flagged_files": flagged_files, "flagged_lines": flagged_lines,
            "kinds": dict(kinds.most_common()), "top": top[:10]}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--runs", type=int, default=20, help="прогонов egress.scan на типовом пакете")
    ap.add_argument("--root", default=ROOT)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    packet = overhead(packet_text(args.root), args.runs)
    repo = false_positives(args.root)
    if args.json:
        print(json.dumps({"packet": packet, "repo": repo}, ensure_ascii=False))
        return 0
    share = repo["flagged_files"] / repo["files"] * 100 if repo["files"] else 0
    print(f"packet: {packet['bytes'] / 1024:.1f} KB, egress.scan median {packet['median_ms']} ms "
          f"(max {packet['max_ms']}, {packet['runs']} runs), findings {packet['findings']}")
    print(f"repo text: {repo['files']} files, {repo['flagged_files']} flagged ({share:.1f}%), "
          f"{repo['flagged_lines']} lines")
    print("kinds: " + ", ".join(f"{k} {v}" for k, v in repo["kinds"].items()))
    for path, count in repo["top"]:
        print(f"  {count:3d} {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
