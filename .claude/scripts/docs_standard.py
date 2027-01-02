#!/usr/bin/env python3
"""Стандарт документа (docs/CLAUDE.md, docs/specs/CLAUDE.md): у спеки — баннер статуса с датой сверки.

`docs/specs/*.md` (кроме `CLAUDE.md`) несёт в первых строках `> **Статус (YYYY-MM-DD):** …` — дату сверки с кодом.
Баннера нет, дата не ISO-дата или файл не читается — код 1.

    python3 .claude/scripts/docs_standard.py
"""
import datetime
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPECS = ROOT / "docs/specs"
SKIP = {"CLAUDE.md"}
HEAD_LINES = 30
BANNER = re.compile(r"^> \*\*Статус \((\S+?)\):\*\* \S")


def banner_problem(lines):
    """Проблема с баннером статуса в первых строках документа или None."""
    for line in lines[:HEAD_LINES]:
        m = BANNER.match(line)
        if not m:
            continue
        try:
            datetime.date.fromisoformat(m.group(1))
        except ValueError:
            return f"дата баннера «{m.group(1)}» — не ISO-дата YYYY-MM-DD"
        return None
    return f"нет баннера «> **Статус (YYYY-MM-DD):** …» в первых {HEAD_LINES} строках"


def problems(specs_dir=SPECS, root=ROOT):
    out = []
    for path in sorted(Path(specs_dir).glob("*.md")):
        if path.name in SKIP:
            continue
        lines = path.read_text(encoding="utf-8").split("\n")
        problem = banner_problem(lines)
        if problem:
            out.append(f"{path.relative_to(root)}: {problem}")
    return out


def main():
    found = problems()
    for problem in found:
        print(problem)
    print(f"— спеки документации: без баннера статуса {len(found)}", file=sys.stderr)
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
